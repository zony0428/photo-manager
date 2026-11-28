"""
データベース統計・メンテナンスモジュール
ファイルサイズ統計の取得、VACUUM によるDB最適化、およびオンラインバックアップ・世代管理を提供する。
"""

import ctypes
import logging
import os
import re
import shutil
import sqlite3
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import connection as _db_conn
from .connection import CACHE_DIR, close_all_connections, get_connection

logger = logging.getLogger(__name__)

BACKUP_DIR = CACHE_DIR / "backups"
WEEKLY_BACKUP_REMINDER_DAYS = 7
_backup_lock = threading.Lock()
_BACKUP_FILENAME_RE = re.compile(r"^library_backup_(\d{8})_(\d{6})(?:_\d+)?\.db$")
_BACKUP_PREFIX_RE = re.compile(r"^[A-Za-z0-9_]+$")
_WIN_1GB_LOCK_SAFE_LIMIT = 0x3F000000  # Windows SQLite 1GB ロック領域 (0x40000000) 手前の上限


def _resolve_backup_timestamp(path: Path, st_mtime: float, now_ts: Optional[float] = None) -> float:
    """
    バックアップファイルの作成エポック時刻を返す。
    CopyFileExW / shutil.copy2 で元DBの古い st_mtime が複写された既存ファイルでも
    正確な経過日数を算出するため、ファイル名 (library_backup_YYYYMMDD_HHMMSS.db) の日時を優先する。
    """
    m = _BACKUP_FILENAME_RE.match(path.name)
    if m:
        try:
            dt_fn = datetime.strptime(f"{m.group(1)}_{m.group(2)}", "%Y%m%d_%H%M%S")
            fn_ts = dt_fn.timestamp()
            ref_now = time.time() if now_ts is None else float(now_ts)
            if fn_ts <= ref_now + 300.0:
                return fn_ts
        except Exception as e:
            logger.debug(f"バックアップファイル名の日時解析スキップ ({path.name}): {e}")
    return float(st_mtime)


def _active_db_path() -> Path:
    """現在アクティブなDBファイルパスを動的に取得する"""
    return _db_conn.DB_PATH


def _active_backup_dir() -> Path:
    """現在アクティブなDBに対応するバックアップ保存先ディレクトリを取得する"""
    db_p = _db_conn.DB_PATH
    if db_p.parent == CACHE_DIR:
        return BACKUP_DIR
    return db_p.parent / "backups"

# Win32 CopyFileExW セットアップ（Windows 環境でのみ有効化）
_win32_copy_file_ex = None
if os.name == "nt":
    try:
        _k32 = ctypes.windll.kernel32
        _fn = _k32.CopyFileExW
        _fn.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_wchar_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
        ]
        _fn.restype = ctypes.c_int
        _win32_copy_file_ex = _fn
    except Exception as _win_err:
        logger.debug(f"Win32 CopyFileExW 初期化スキップ: {_win_err}")


def _fast_copy_db_file(src: Path, dst: Path) -> bool:
    """
    Win32 API CopyFileExW（OSキャッシュ経由・事前サイズ確保）を用いてDBファイルを高速コピーする。
    ※ SQLite が直前に書き込んだOSページキャッシュと100%整合するよう flags=0（バッファード転送）を使用する。
    """
    src_str = os.path.abspath(str(src))
    dst_str = os.path.abspath(str(dst))
    copied = False
    if _win32_copy_file_ex is not None:
        res = _win32_copy_file_ex(src_str, dst_str, None, None, None, 0)
        copied = bool(res != 0 and dst.exists() and dst.stat().st_size > 0)
    if not copied:
        shutil.copy2(src_str, dst_str)
        copied = bool(dst.exists() and dst.stat().st_size > 0)
    if copied:
        # 元DBの古い mtime 引き継ぎを防ぐためバックアップ作成時刻へ更新する
        try:
            os.utime(dst_str, None)
        except OSError as utime_err:
            logger.debug(f"バックアップ mtime 更新スキップ ({dst_str}): {utime_err}")
    return copied


def format_bytes(size_bytes: int) -> str:
    """バイト数を人間が読みやすい文字列（KB, MB, GB）に変換する"""
    if size_bytes < 1024:
        return f"{size_bytes} B"
    elif size_bytes < 1024 * 1024:
        return f"{size_bytes / 1024:.1f} KB"
    elif size_bytes < 1024 * 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f} MB"
    else:
        return f"{size_bytes / (1024 * 1024 * 1024):.2f} GB"


def get_backup_info() -> Dict[str, Any]:
    """
    既存のバックアップ一覧および最新バックアップのサマリーを取得する。
    """
    b_dir = _active_backup_dir()
    db_p = _active_db_path()
    backup_dir_str = str(b_dir.resolve())
    db_file_str = str(db_p.resolve())
    if not b_dir.exists():
        return {
            "count": 0,
            "latest": None,
            "backups": [],
            "backup_dir_path": backup_dir_str,
            "db_file_path": db_file_str,
            "days_since_last_backup": None,
        }

    backups: List[Dict[str, Any]] = []
    now_ts = time.time()
    try:
        files = sorted(
            b_dir.glob("library_backup_*.db"),
            key=lambda x: _resolve_backup_timestamp(x, float(x.stat().st_mtime), now_ts),
            reverse=True,
        )
        for p in files:
            st = p.stat()
            eff_ts = _resolve_backup_timestamp(p, float(st.st_mtime), now_ts)
            mtime_dt = datetime.fromtimestamp(eff_ts)
            age_sec = max(0.0, now_ts - eff_ts)
            age_days = int(age_sec // 86400)
            backups.append({
                "filename": p.name,
                "file_path": str(p.resolve()),
                "size": st.st_size,
                "size_formatted": format_bytes(st.st_size),
                "created_at": mtime_dt.strftime("%Y-%m-%d %H:%M:%S"),
                "created_at_short": mtime_dt.strftime("%m/%d %H:%M"),
                "mtime_epoch": round(eff_ts, 2),
                "age_days": age_days,
            })
    except Exception as e:
        logger.warning(f"バックアップ情報取得エラー: {e}")

    latest_item = backups[0] if backups else None
    return {
        "count": len(backups),
        "latest": latest_item,
        "backups": backups,
        "backup_dir_path": backup_dir_str,
        "db_file_path": db_file_str,
        "days_since_last_backup": latest_item["age_days"] if latest_item else None,
    }


def get_database_stats() -> Dict[str, Any]:
    """
    データベースファイル（library.db + WALログ）のサイズと内部の空き領域（フリーリスト）の統計を取得する。
    """
    db_p = _active_db_path()
    # 本体およびWALログファイルを合算して実際のディスク消費量を算出
    file_size = 0
    if db_p.exists():
        file_size += db_p.stat().st_size
    wal_path = db_p.with_name(f"{db_p.name}-wal")
    if wal_path.exists():
        file_size += wal_path.stat().st_size

    freelist_bytes = 0
    photo_count = 0
    thumbnail_count = 0
    oldest_photo_created_at: Optional[str] = None

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("PRAGMA page_size")
        page_size = cursor.fetchone()[0]
        cursor.execute("PRAGMA freelist_count")
        freelist_count = cursor.fetchone()[0]
        freelist_bytes = freelist_count * page_size

        cursor.execute("SELECT count(*), min(created_at) FROM photos")
        row_p = cursor.fetchone()
        photo_count = int(row_p[0] or 0) if row_p else 0
        oldest_photo_created_at = str(row_p[1]) if (row_p and row_p[1]) else None

        cursor.execute("SELECT count(*) FROM thumbnails")
        thumbnail_count = cursor.fetchone()[0]

    reclaimable_ratio = (freelist_bytes / file_size) if file_size > 0 else 0.0
    b_info = get_backup_info()

    # ライブラリの運用経過日数および1週間（7日）バックアップ未実施の判定
    library_age_days = 0
    if photo_count > 0:
        if oldest_photo_created_at:
            try:
                dt_oldest = datetime.strptime(oldest_photo_created_at[:19], "%Y-%m-%d %H:%M:%S")
                library_age_days = max(0, int((datetime.now() - dt_oldest).total_seconds() // 86400))
            except Exception:
                library_age_days = 0
        if library_age_days == 0 and db_p.exists():
            try:
                st_db = db_p.stat()
                oldest_ts = min(float(st_db.st_ctime), float(st_db.st_mtime))
                library_age_days = max(0, int((time.time() - oldest_ts) // 86400))
            except Exception:
                library_age_days = 0

    days_since_bck = b_info.get("days_since_last_backup")
    is_overdue = False
    if photo_count > 0:
        if days_since_bck is not None:
            is_overdue = days_since_bck >= WEEKLY_BACKUP_REMINDER_DAYS
        else:
            is_overdue = library_age_days >= WEEKLY_BACKUP_REMINDER_DAYS

    b_info["library_age_days"] = library_age_days
    b_info["reminder_threshold_days"] = WEEKLY_BACKUP_REMINDER_DAYS
    b_info["is_overdue"] = is_overdue

    return {
        "file_size": file_size,
        "file_size_formatted": format_bytes(file_size),
        "freelist_size": freelist_bytes,
        "freelist_size_formatted": format_bytes(freelist_bytes),
        "reclaimable_ratio": round(reclaimable_ratio, 2),
        "reclaimable_percent": int(reclaimable_ratio * 100),
        "photo_count": photo_count,
        "thumbnail_count": thumbnail_count,
        "backup_info": b_info,
    }


def vacuum_database() -> Dict[str, Any]:
    """
    データベースの空き領域を回収し、ファイルを最適化・圧縮する（VACUUM実行）。
    WALログのチェックポイントおよび全スレッドのキャッシュ接続解放を行う。
    """
    # 実行前の総ディスク使用量
    before_stats = get_database_stats()
    before_size = before_stats["file_size"]

    # 全スレッドの既存接続を安全に解放（別スレッドのアイドル接続によるSQLITE_BUSYを防止）
    close_all_connections()

    # VACUUM はアクティブなトランザクション外で実行する必要があるため、独立接続＆自動コミットで実行
    db_p = _active_db_path()
    conn = sqlite3.connect(str(db_p), timeout=60, isolation_level=None)
    conn.create_function("tetheract_v170_guard", 0, lambda: 1, deterministic=True)
    try:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("VACUUM")
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        conn.close()

    # 実行後の総ディスク使用量
    after_stats = get_database_stats()
    after_size = after_stats["file_size"]
    reclaimed_bytes = max(0, before_size - after_size)

    return {
        "before_size": before_size,
        "after_size": after_size,
        "before_size_formatted": format_bytes(before_size),
        "after_size_formatted": format_bytes(after_size),
        "reclaimed_size": reclaimed_bytes,
        "reclaimed_size_formatted": format_bytes(reclaimed_bytes),
    }


def _extract_backup_timestamp(path: Path, st_mtime: float, now_ts: Optional[float] = None) -> float:
    """任意プレフィックスのバックアップファイル名 (YYYYMMDD_HHMMSS[_N].db) から作成エポック時刻を推定する"""
    m = re.search(r"_(\d{8})_(\d{6})(?:_\d+)?\.db$", path.name)
    if m:
        try:
            dt_fn = datetime.strptime(f"{m.group(1)}_{m.group(2)}", "%Y%m%d_%H%M%S")
            fn_ts = dt_fn.timestamp()
            ref_now = time.time() if now_ts is None else float(now_ts)
            if fn_ts <= ref_now + 300.0:
                return fn_ts
        except Exception as e:
            logger.debug(f"バックアップ日時解析スキップ ({path.name}): {e}")
    return float(st_mtime)


def backup_database(max_backups: int = 5, prefix: str = "library_backup") -> Dict[str, Any]:
    """
    稼働中のDBを他スレッドの接続を破壊せずに整合性100%でオンラインバックアップする。
    prefix を指定することで手動バックアップ（library_backup）と修復前自動バックアップを世代管理ごと分離できる。
    """
    clean_prefix = str(prefix or "library_backup").strip()
    if not _BACKUP_PREFIX_RE.match(clean_prefix):
        raise ValueError(f"不正なバックアッププレフィックスです: {prefix}")

    b_dir = _active_backup_dir()
    db_p = _active_db_path()
    b_dir.mkdir(parents=True, exist_ok=True)
    if not db_p.exists():
        raise FileNotFoundError(f"バックアップ対象のデータベースが見つかりません: {db_p}")

    with _backup_lock:
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_path = b_dir / f"{clean_prefix}_{timestamp}.db"
        suffix_idx = 1
        while backup_path.exists():
            backup_path = b_dir / f"{clean_prefix}_{timestamp}_{suffix_idx}.db"
            suffix_idx += 1

        with _db_conn._all_connections_lock:
            other_conns_open = len(_db_conn._all_connections) > 0

        copied_fast = False
        conn = sqlite3.connect(str(db_p), timeout=60, isolation_level=None)
        conn.create_function("tetheract_v170_guard", 0, lambda: 1, deterministic=True)
        conn.create_function("solar_altitude", 3, _db_conn.calc_solar_altitude)
        try:
            try:
                # 1. WALログの本体書き戻しを試行し、他接続なし・1GB未満のときのみカーネル高速コピーを使う
                chk_row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                busy = int(chk_row[0]) if chk_row else 1
                db_bytes = db_p.stat().st_size if db_p.exists() else 0
                if not other_conns_open and busy == 0 and 0 < db_bytes < _WIN_1GB_LOCK_SAFE_LIMIT:
                    conn.execute("BEGIN IMMEDIATE")
                    try:
                        copied_fast = _fast_copy_db_file(db_p, backup_path)
                    finally:
                        conn.execute("COMMIT")
            except Exception as fast_err:
                logger.warning(f"高速DBコピーからOnline Backup APIへフォールバックします: {fast_err}")
                copied_fast = False

            # 2. 他スレッド稼働中や1GB以上の場合は SQLite Online Backup API で安全にオンラインコピーする
            if not copied_fast:
                if backup_path.exists():
                    try:
                        backup_path.unlink()
                    except Exception:
                        pass
                dest_conn = sqlite3.connect(str(backup_path), timeout=60)
                try:
                    dest_conn.execute("PRAGMA journal_mode = DELETE")
                    dest_conn.execute("PRAGMA synchronous = OFF")
                    conn.backup(dest_conn, pages=4000, sleep=0.002)
                finally:
                    dest_conn.close()
        finally:
            conn.close()

        # 3. バックアップを単体完結化（WALヘッダ解除・副作用ファイル抑止）およびオープン検証する
        try:
            ver_conn = sqlite3.connect(str(backup_path), timeout=60, isolation_level=None)
            ver_conn.create_function("tetheract_v170_guard", 0, lambda: 1, deterministic=True)
            ver_conn.create_function("solar_altitude", 3, _db_conn.calc_solar_altitude)
            try:
                ver_conn.execute("PRAGMA journal_mode = DELETE")
                ver_conn.execute("SELECT COUNT(*) FROM sqlite_master").fetchone()
            finally:
                ver_conn.close()
        except Exception as ver_err:
            if backup_path.exists():
                try:
                    backup_path.unlink()
                except Exception:
                    pass
            raise RuntimeError(f"生成したバックアップファイルの整合性検証に失敗しました: {ver_err}") from ver_err

        for sidecar_ext in ("-wal", "-shm", "-journal"):
            sc = Path(str(backup_path) + sidecar_ext)
            if sc.exists():
                try:
                    sc.unlink()
                except Exception:
                    pass

        if backup_path.exists():
            try:
                os.utime(backup_path, None)
            except OSError as utime_err:
                logger.debug(f"バックアップ mtime 更新スキップ ({backup_path.name}): {utime_err}")

        backup_size = backup_path.stat().st_size if backup_path.exists() else 0
        if backup_size <= 0:
            raise RuntimeError("バックアップファイルが空（0バイト）のまま作成されました")

        # 世代管理: 同一 prefix のファイルを最新 max_backups 件残して古いものを削除
        deleted_count = 0
        now_ts_prune = time.time()
        try:
            existing_files = sorted(
                b_dir.glob(f"{clean_prefix}_*.db"),
                key=lambda x: _extract_backup_timestamp(x, float(x.stat().st_mtime), now_ts_prune),
                reverse=True,
            )
            if len(existing_files) > max_backups:
                for old_file in existing_files[max_backups:]:
                    try:
                        old_file.unlink()
                        deleted_count += 1
                    except Exception as e:
                        logger.warning(f"古いバックアップの削除失敗 ({old_file.name}): {e}")
        except Exception as e:
            logger.warning(f"バックアップ世代管理クリーンアップエラー: {e}")

    info = get_backup_info()

    # バックアップ時に復旧キー (recovery_key.txt) もバックアップフォルダへ同期出力する
    try:
        from ..security import get_security_status, save_recovery_key_file
        sec = get_security_status()
        if sec.get("recovery_code") and sec.get("owner_id_full"):
            save_recovery_key_file(sec["recovery_code"], sec["owner_id_full"], target_dir=b_dir)
    except Exception as rec_err:
        logger.debug(f"バックアップ時の復旧キー保存スキップ: {rec_err}")

    return {
        "status": "success",
        "filename": backup_path.name,
        "prefix": clean_prefix,
        "size": backup_size,
        "size_formatted": format_bytes(backup_size),
        "total_backups": info["count"],
        "max_backups": max_backups,
        "deleted_count": deleted_count,
        "backup_info": info,
    }


def open_backup_directory() -> bool:
    """バックアップ保存先ディレクトリをOS標準のファイルマネージャ（Explorer）で開く"""
    b_dir = _active_backup_dir()
    b_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.startfile(str(b_dir.resolve()))
        return True
    except Exception as e:
        logger.error(f"バックアップフォルダ起動失敗: {e}")
        return False


