"""
写真 CRUD 管理モジュール
写真メタデータの登録・検索・更新・削除、GPS操作、同期・クリーンアップを提供する。
"""

import bisect
from datetime import datetime, timedelta
import logging
import os
import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .connection import calc_solar_altitude, get_connection
from .lab_analytics import (
    _SHUTTER_SECONDS_SQL,
    _get_jp_prefecture_aliases,
    _normalize_jp_prefecture,
    get_lab_karte_data,
    get_location_heatmap_data,
    get_random_unrated_folder,
)

logger = logging.getLogger(__name__)


def _strip_vsn_prefix_raw(path_str: Optional[str]) -> str:
    """DB内部のVSN退避プレフィックス (vsn://<SERIAL>/<PATH>) を除去して元のWindowsパスを返す"""
    if path_str and path_str.startswith("vsn://"):
        parts = path_str.split("/", 3)
        if len(parts) == 4:
            return parts[3]
    return path_str or ""


def _drive_relative_tail(path_str: Optional[str]) -> str:
    """ドライブレターを除いたドライブ内相対パス（例: \DCIM\100MSDCF\DSC00001.JPG）を返す"""
    clean = _strip_vsn_prefix_raw(path_str).replace("/", "\\")
    if len(clean) >= 2 and clean[1] == ":":
        return clean[2:]
    return ""


_CAMERA_FRAME_STEM_RE = re.compile(r"^([A-Za-z_]{1,8}?)(\d{3,8})$")


def _strip_ckey_hash_suffix(ckey: Optional[str]) -> str:
    """content_key から誤統合分離用の '|h:<hash>' サフィックスを除去したベース部分を返す"""
    s = str(ckey or "").strip()
    idx = s.find("|h:")
    return s[:idx] if idx >= 0 else s


def _extract_ckey_hash_suffix(ckey: Optional[str]) -> Optional[str]:
    """content_key に含まれるサンプルハッシュ（'hash:<h>|...' または '...|h:<h>'）を取り出す"""
    s = str(ckey or "").strip()
    if s.startswith("hash:"):
        return s.split("|", 1)[0][5:] or None
    idx = s.find("|h:")
    if idx >= 0:
        rest = s[idx + 3:]
        return rest.split("|", 1)[0] or None
    return None


def _has_distinct_camera_frame_numbers(name_a: Optional[str], name_b: Optional[str]) -> bool:
    """拡張子を除いたファイル名が同じカメラ連番プレフィックスかつ異なるコマ番号であるか判定する"""
    if not name_a or not name_b:
        return False
    stem_a = os.path.splitext(str(name_a).strip())[0]
    stem_b = os.path.splitext(str(name_b).strip())[0]
    if stem_a.lower() == stem_b.lower():
        return False
    m_a = _CAMERA_FRAME_STEM_RE.match(stem_a)
    m_b = _CAMERA_FRAME_STEM_RE.match(stem_b)
    if not m_a or not m_b:
        return False
    return m_a.group(1).lower() == m_b.group(1).lower() and m_a.group(2) != m_b.group(2)


def _resolve_candidate_online_hash(cursor: Any, cand_row: Any) -> Optional[str]:
    """候補写真レコード（およびその photo_links）から最初に実在オンライン確認できたファイルのサンプルハッシュを返す"""
    from ..scanner import compute_file_sample_hash, resolve_portable_path

    tried = set()
    cand_paths: List[Tuple[str, Optional[str]]] = []
    rep_fp = cand_row["file_path"] if "file_path" in cand_row.keys() else None
    rep_vsn = cand_row["volume_serial"] if "volume_serial" in cand_row.keys() else None
    if rep_fp:
        cand_paths.append((rep_fp, rep_vsn or None))

    cand_pid = int(cand_row["id"])
    cursor.execute(
        "SELECT file_path, volume_serial FROM photo_links WHERE photo_id = ? ORDER BY is_primary DESC, id ASC",
        (cand_pid,),
    )
    for lk in cursor.fetchall():
        lk_fp = lk["file_path"]
        lk_vsn = lk["volume_serial"] or None
        if lk_fp:
            cand_paths.append((lk_fp, lk_vsn))

    for fp_raw, vsn_val in cand_paths:
        clean_cand = _strip_vsn_prefix_raw(fp_raw)
        if not clean_cand or clean_cand.startswith("vsn://"):
            continue
        key = (clean_cand.lower(), (vsn_val or "").upper())
        if key in tried:
            continue
        tried.add(key)
        res_p, is_on = resolve_portable_path(clean_cand, expected_serial=vsn_val)
        if is_on and res_p and os.path.isfile(str(res_p)):
            h_val = compute_file_sample_hash(res_p)
            if h_val:
                return h_val
    return None


def _is_same_photo_metadata(a: Any, b: Any) -> bool:
    """2つの写真メタデータが同一秒・同一サイズの別コマ（連写・ブラケット）ではなく同一画像であるか判定する"""
    sub_a = str(a["subsec_time"] if "subsec_time" in a.keys() and a["subsec_time"] is not None else "").strip()
    sub_b = str(b.get("subsec_time") or "").strip() if isinstance(b, dict) else str(b["subsec_time"] or "").strip()
    if sub_a and sub_b and sub_a != sub_b:
        return False
    bs_a = a["burst_seq"] if "burst_seq" in a.keys() else None
    bs_b = b.get("burst_seq") if isinstance(b, dict) else (b["burst_seq"] if "burst_seq" in b.keys() else None)
    if bs_a is not None and bs_b is not None:
        try:
            if int(bs_a) > 0 and int(bs_b) > 0 and int(bs_a) != int(bs_b):
                return False
        except (ValueError, TypeError):
            pass
    ss_a = str(a["shutter_speed"] if "shutter_speed" in a.keys() and a["shutter_speed"] is not None else "").strip()
    ss_b = str(b.get("shutter_speed") or "").strip() if isinstance(b, dict) else str(b["shutter_speed"] or "").strip()
    if ss_a and ss_b and ss_a != ss_b:
        return False
    ev_a = a["exposure_bias"] if "exposure_bias" in a.keys() else None
    ev_b = b.get("exposure_bias") if isinstance(b, dict) else (b["exposure_bias"] if "exposure_bias" in b.keys() else None)
    if ev_a is not None and ev_b is not None:
        try:
            if abs(float(ev_a) - float(ev_b)) > 0.05:
                return False
        except (ValueError, TypeError):
            pass
    return True


def _compute_content_key(meta: Dict[str, Any]) -> Optional[str]:
    """写真メタデータから不変の同一画像識別キー (content_key) を生成する"""
    fsize = int(meta.get("file_size") or 0)
    if fsize <= 0:
        return None
    existing_ck = str(meta.get("content_key") or "").strip()
    if existing_ck.startswith("hash:") or "|h:" in existing_ck:
        return existing_ck
    is_raw_flag = 1 if int(meta.get("is_raw") or 0) == 1 else 0
    chash = str(meta.get("content_hash") or "").strip()
    if chash:
        w = int(meta.get("width") or 0)
        h = int(meta.get("height") or 0)
        return f"hash:{chash}|sz:{fsize}|wh:{w}x{h}|raw:{is_raw_flag}"
    dt_raw = str(meta.get("original_date_taken") or meta.get("date_taken") or "").strip()
    if dt_raw:
        dt_norm = (dt_raw[:10].replace(":", "-") + dt_raw[10:])[:19]
        extra_parts = []
        subsec = str(meta.get("subsec_time") or "").strip()
        if subsec:
            extra_parts.append(f"ss:{subsec}")
        else:
            bseq = meta.get("burst_seq")
            if bseq is not None:
                try:
                    if int(bseq) > 0:
                        extra_parts.append(f"seq:{int(bseq)}")
                except (ValueError, TypeError):
                    pass
        shutter = str(meta.get("shutter_speed") or "").strip()
        if shutter:
            extra_parts.append(f"tv:{shutter}")
        fnum = meta.get("f_number")
        if fnum is not None and str(fnum).strip() != "":
            try:
                extra_parts.append(f"av:{float(fnum):.2f}")
            except (ValueError, TypeError):
                extra_parts.append(f"av:{fnum}")
        iso_val = meta.get("iso")
        if iso_val is not None and str(iso_val).strip() != "":
            extra_parts.append(f"iso:{iso_val}")
        ev_val = meta.get("exposure_bias")
        if ev_val is not None and str(ev_val).strip() != "":
            try:
                ev_f = round(float(ev_val), 2)
                if abs(ev_f) > 1e-4:
                    extra_parts.append(f"ev:{ev_f:+.2f}")
            except (ValueError, TypeError):
                pass
        suffix = ("|" + "|".join(extra_parts)) if extra_parts else ""
        return f"dt:{dt_norm}|sz:{fsize}|raw:{is_raw_flag}{suffix}"
    fname = str(meta.get("file_name") or "").strip().lower()
    if fname:
        w = int(meta.get("width") or 0)
        h = int(meta.get("height") or 0)
        return f"fn:{fname}|sz:{fsize}|wh:{w}x{h}|raw:{is_raw_flag}"
    return None


def _split_link_path(
    file_path: Optional[str],
    directory_path: Optional[str] = None,
    volume_serial: Optional[str] = None,
) -> Tuple[str, str, str, str, str]:
    """
    ファイルパス・ディレクトリパス・VSNから photo_links テーブル用の
    (vsn_norm, rel_path, rel_dir, clean_fp, clean_dir) を算出する。
    """
    clean_fp = _strip_vsn_prefix_raw(file_path).replace("/", "\\")
    raw_dir = directory_path if directory_path is not None else os.path.dirname(clean_fp)
    clean_dir = _strip_vsn_prefix_raw(raw_dir).rstrip("\\/").replace("/", "\\")
    vsn_norm = (volume_serial or "").strip().upper()
    if vsn_norm and len(clean_fp) >= 2 and clean_fp[1] == ":":
        rel_path = clean_fp[2:]
        rel_dir = clean_dir[2:] if (len(clean_dir) >= 2 and clean_dir[1] == ":") else clean_dir
    else:
        rel_path = clean_fp
        rel_dir = clean_dir
    return vsn_norm, rel_path, rel_dir, clean_fp, clean_dir


def _sync_photo_links_state(
    cursor: Any,
    photo_id: int,
    preferred_link_id: Optional[int] = None,
) -> int:
    """
    指定 photo_id に紐づく photo_links を集計し、photos テーブルの代表パス・link_count・is_unlinked を同期する。
    残りリンクが0本になった場合は最後のパス情報を維持したまま link_count=0, is_unlinked=1 に移行する。
    """
    cursor.execute(
        "SELECT * FROM photo_links WHERE photo_id = ? ORDER BY is_primary DESC, id ASC",
        (photo_id,),
    )
    links = cursor.fetchall()
    if not links:
        cursor.execute(
            """
            UPDATE photos
            SET link_count = 0,
                is_unlinked = 1,
                volume_serial = NULL,
                stack_id = NULL,
                is_stack_primary = 1,
                stack_type = NULL,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (photo_id,),
        )
        return 0

    link_count = len(links)
    rep = None
    if preferred_link_id is not None:
        for lk in links:
            if lk["id"] == preferred_link_id:
                rep = lk
                break
    if rep is None:
        rep = links[0]

    rep_id = rep["id"]
    cursor.execute(
        "UPDATE photo_links SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE photo_id = ?",
        (rep_id, photo_id),
    )

    rep_vsn = rep["volume_serial"] or None
    rep_paired = rep["paired_raw_path"]
    cursor.execute(
        """
        UPDATE photos
        SET file_path = ?,
            directory_path = ?,
            file_name = ?,
            volume_serial = ?,
            file_mtime = COALESCE(?, file_mtime),
            paired_raw_path = ?,
            link_count = ?,
            is_unlinked = 0,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        """,
        (
            rep["file_path"],
            rep["directory_path"],
            rep["file_name"],
            rep_vsn,
            rep["file_mtime"],
            rep_paired,
            link_count,
            photo_id,
        ),
    )
    return link_count


def _directory_filter_sql(folder: str, recursive: bool = True, column_name: str = "directory_path") -> Tuple[str, List[Any]]:
    """
    指定ディレクトリ（および配下サブディレクトリ）の絞り込みSQLフラグメントとパラメータを生成する。
    LIKE による大文字小文字インデックス不適用およびワイルドカード（_）誤一致を防止するため、
    COLLATE NOCASE と文字コード範囲比較（'\\' の次は ']'、'/' の次は '0'）を使用する。
    """
    norm = folder.rstrip("\\/")
    norm_win = norm.replace("/", "\\")
    norm_posix = norm.replace("\\", "/")

    if not recursive:
        sql = (
            f"({column_name} = ? COLLATE NOCASE OR {column_name} = ? COLLATE NOCASE"
            f" OR {column_name} = ? COLLATE NOCASE)"
        )
        return sql, [norm_win, norm_posix, norm_win + "\\"]

    sql = (
        f"({column_name} = ? COLLATE NOCASE"
        f" OR {column_name} = ? COLLATE NOCASE"
        f" OR ({column_name} >= ? COLLATE NOCASE AND {column_name} < ? COLLATE NOCASE)"
        f" OR ({column_name} >= ? COLLATE NOCASE AND {column_name} < ? COLLATE NOCASE))"
    )
    params = [
        norm_win,
        norm_posix,
        norm_win + "\\",
        norm_win + "]",
        norm_posix + "/",
        norm_posix + "0",
    ]
    return sql, params


def _vsn_in_sql(vsn_column: str, volume_serial: str) -> Tuple[str, List[str]]:
    """インデックスを効かせつつ VSN の大文字・小文字表記揺れを吸収する IN 句を生成する"""
    vs = (volume_serial or "").strip()
    variants = list(dict.fromkeys([vs, vs.upper(), vs.lower()]))
    if len(variants) == 1:
        return f"{vsn_column} = ?", variants
    ph = ",".join(["?"] * len(variants))
    return f"{vsn_column} IN ({ph})", variants


def _directory_filter_sql_with_vsn(
    folder: str,
    volume_serial: Optional[str],
    recursive: bool = True,
    column_name: str = "directory_path",
    vsn_column: str = "volume_serial",
    rel_dir_column: Optional[str] = None,
) -> Tuple[str, List[Any]]:
    """
    ディレクトリ絞り込みSQLを生成する。
    volume_serial が指定されドライブ文字パス（例: F:\DCIM）である場合、
    前回別ドライブ文字（例: E:\DCIM）でスキャンされた同一VSNの写真もドライブ相対パス一致でヒットさせる。
    """
    base_sql, base_params = _directory_filter_sql(folder, recursive=recursive, column_name=column_name)
    vs = (volume_serial or "").strip()
    norm = folder.rstrip("\\/").replace("/", "\\")
    if not vs or len(norm) < 2 or norm[1] != ":":
        return base_sql, base_params

    tail_win = norm[2:]
    tail_posix = tail_win.replace("\\", "/")
    vsn_sql, vsn_params = _vsn_in_sql(vsn_column, vs)

    if not tail_win:
        sql = f"({base_sql} OR ({vsn_sql} AND {column_name} LIKE '_:%'))"
        return sql, base_params + vsn_params

    sub_col = rel_dir_column if rel_dir_column else f"SUBSTR({column_name}, 3)"
    if not recursive:
        rel_sql = f"({sub_col} = ? COLLATE NOCASE OR {sub_col} = ? COLLATE NOCASE OR {sub_col} = ? COLLATE NOCASE)"
        rel_params = [tail_win, tail_posix, tail_win + "\\"]
    else:
        rel_sql = (
            f"({sub_col} = ? COLLATE NOCASE"
            f" OR {sub_col} = ? COLLATE NOCASE"
            f" OR ({sub_col} >= ? COLLATE NOCASE AND {sub_col} < ? COLLATE NOCASE)"
            f" OR ({sub_col} >= ? COLLATE NOCASE AND {sub_col} < ? COLLATE NOCASE))"
        )
        rel_params = [
            tail_win,
            tail_posix,
            tail_win + "\\",
            tail_win + "]",
            tail_posix + "/",
            tail_posix + "0",
        ]

    if rel_dir_column:
        sql = f"({base_sql} OR ({vsn_sql} AND {rel_sql} AND {column_name} LIKE '_:%'))"
    else:
        sql = f"({base_sql} OR ({vsn_sql} AND {column_name} LIKE '_:%' AND {rel_sql}))"
    return sql, base_params + vsn_params + rel_params


def _build_photo_links_union_branches(
    folder: Optional[str],
    volume_serial: Optional[str],
    s_mode: str = "",
    recursive: bool = True,
    alias: str = "pl",
) -> List[Tuple[str, List[Any]]]:
    """
    photo_links テーブル検索用に idx_photo_links_dir_nocase と idx_photo_links_vsn_reldir を
    それぞれ直接ヒットさせる UNION 枝（(where_sql, params) のリスト）を生成する。
    """
    branches: List[Tuple[str, List[Any]]] = []
    vsn_clause = ""
    vsn_params: List[Any] = []
    vs_clean = (volume_serial or "").strip()

    if vs_clean:
        v_sql, v_p = _vsn_in_sql(f"{alias}.volume_serial", vs_clean)
        if s_mode == "match_or_null":
            vsn_clause = f"({v_sql} OR {alias}.volume_serial = '')"
            vsn_params = v_p
        else:
            vsn_clause = v_sql
            vsn_params = v_p
    elif s_mode == "null":
        vsn_clause = f"{alias}.volume_serial = ''"

    if not folder:
        if vsn_clause:
            if s_mode == "match_or_null" and vs_clean:
                v_sql, v_p = _vsn_in_sql(f"{alias}.volume_serial", vs_clean)
                branches.append((v_sql, list(v_p)))
                branches.append((f"{alias}.volume_serial = ''", []))
            else:
                branches.append((vsn_clause, list(vsn_params)))
        else:
            branches.append(("1=1", []))
        return branches

    norm = folder.rstrip("\\/")
    norm_win = norm.replace("/", "\\")
    norm_posix = norm.replace("\\", "/")

    def _add_range_branches(col: str, target_val: str, extra_sql: str, extra_params: List[Any]) -> None:
        if not recursive:
            for cand in dict.fromkeys([target_val, target_val + "\\"]):
                w = f"{col} = ? COLLATE NOCASE"
                p: List[Any] = [cand]
                if extra_sql:
                    w = f"{w} AND {extra_sql}"
                    p.extend(extra_params)
                branches.append((w, p))
        else:
            w_eq = f"{col} = ? COLLATE NOCASE"
            p_eq: List[Any] = [target_val]
            if extra_sql:
                w_eq = f"{w_eq} AND {extra_sql}"
                p_eq.extend(extra_params)
            branches.append((w_eq, p_eq))

            sep = "/" if ("/" in target_val and "\\" not in target_val) else "\\"
            hi = "0" if sep == "/" else "]"
            w_rng = f"({col} >= ? COLLATE NOCASE AND {col} < ? COLLATE NOCASE)"
            p_rng: List[Any] = [target_val + sep, target_val + hi]
            if extra_sql:
                w_rng = f"{w_rng} AND {extra_sql}"
                p_rng.extend(extra_params)
            branches.append((w_rng, p_rng))

    for d_cand in dict.fromkeys([norm_win, norm_posix]):
        _add_range_branches(f"{alias}.directory_path", d_cand, vsn_clause, vsn_params)

    if vs_clean and len(norm_win) >= 2 and norm_win[1] == ":":
        tail_win = norm_win[2:]
        tail_posix = tail_win.replace("\\", "/")
        v_sql, v_p = _vsn_in_sql(f"{alias}.volume_serial", vs_clean)
        if not tail_win:
            branches.append((f"{v_sql} AND {alias}.directory_path LIKE '_:%'", list(v_p)))
        else:
            for r_cand in dict.fromkeys([tail_win, tail_posix]):
                _add_range_branches(
                    f"{alias}.rel_dir",
                    r_cand,
                    f"{v_sql} AND {alias}.directory_path LIKE '_:%'",
                    v_p,
                )

    return branches


def _build_folder_missing_filter(
    directory_path: str,
    recursive: bool = False,
    volume_serial: Optional[str] = None,
    column_name: str = "directory_path",
    vsn_column: str = "volume_serial",
) -> Tuple[str, List[Any]]:
    """ドライブレター変動時にも同一VSN・相対パスのレコードを抽出できるフォルダ絞り込みSQLを返す"""
    eff_serial = (volume_serial or "").strip()
    if not eff_serial:
        try:
            from ..volume_info import get_volume_info
            vi = get_volume_info(directory_path)
            if vi and vi.get("serial"):
                eff_serial = str(vi["serial"]).strip()
        except Exception:
            eff_serial = ""
    return _directory_filter_sql_with_vsn(
        directory_path,
        eff_serial or None,
        recursive=recursive,
        column_name=column_name,
        vsn_column=vsn_column,
    )


def _sanitize_photo_data(photo_data: Dict[str, Any]) -> Dict[str, Any]:
    """写真メタデータのデフォルト値補完とサニタイズ（NUL文字除去等）を行う共通関数"""
    clean_data = dict(photo_data)
    clean_data.setdefault("file_size", 0)
    clean_data.setdefault("file_mtime", None)
    clean_data.setdefault("width", None)
    clean_data.setdefault("height", None)
    clean_data.setdefault("date_taken", None)
    if "year_month" not in clean_data or clean_data["year_month"] is None:
        dt = clean_data.get("date_taken")
        if dt and len(str(dt)) >= 7:
            clean_data["year_month"] = str(dt)[:7].replace(":", "-")
        else:
            clean_data["year_month"] = None
    clean_data.setdefault("exposure_bias", 0.0)
    clean_data.setdefault("shutter_speed", None)
    clean_data.setdefault("f_number", None)
    clean_data.setdefault("iso", None)
    clean_data.setdefault("focal_length", None)
    clean_data.setdefault("lens_model", None)
    clean_data.setdefault("subsec_time", None)
    if clean_data.get("burst_seq") is not None:
        try:
            clean_data["burst_seq"] = int(clean_data["burst_seq"])
        except (ValueError, TypeError):
            clean_data["burst_seq"] = None
    else:
        clean_data["burst_seq"] = None
    clean_data.setdefault("is_raw", 0)
    clean_data.setdefault("raw_format", None)
    clean_data.setdefault("paired_raw_path", None)
    clean_data.setdefault("volume_serial", None)
    clean_data.setdefault("latitude", None)
    clean_data.setdefault("longitude", None)
    clean_data.setdefault("gps_source", None)
    clean_data.setdefault("country", None)
    clean_data.setdefault("state", None)
    clean_data.setdefault("city", None)
    clean_data.setdefault("rotation", 0)
    clean_data.setdefault("fine_angle", 0.0)
    clean_data.setdefault("crop_x", None)
    clean_data.setdefault("crop_y", None)
    clean_data.setdefault("crop_w", None)
    clean_data.setdefault("crop_h", None)
    clean_data.setdefault("crop_aspect", None)
    clean_data.setdefault("brightness", 0)
    clean_data.setdefault("contrast", 0)
    clean_data.setdefault("saturation", 0)
    clean_data.setdefault("original_date_taken", None)
    clean_data.setdefault("rating", 0)
    if "has_xmp" in clean_data and clean_data["has_xmp"] is not None:
        clean_data["has_xmp"] = 1 if bool(clean_data["has_xmp"]) else 0
    else:
        clean_data["has_xmp"] = None

    cam = clean_data.get("camera_model")
    if cam:
        cleaned_cam = str(cam).replace("\x00", "").strip()
        clean_data["camera_model"] = cleaned_cam if cleaned_cam else "不明"
    else:
        clean_data["camera_model"] = "不明"

    lens = clean_data.get("lens_model")
    if lens is None:
        clean_data["lens_model"] = None
    else:
        from ..raw_loader import is_valid_lens_name
        cleaned_lens = str(lens).replace("\x00", "").strip()
        clean_data["lens_model"] = cleaned_lens if is_valid_lens_name(cleaned_lens) else ""

    return clean_data


def _upsert_single_photo_in_tx(
    cursor: Any,
    clean_data: Dict[str, Any],
    pending_signals_map: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    registered_tags_cache: Optional[set] = None,
) -> int:
    """
    1トランザクション内で写真エンティティ (photos) と所在リンク (photo_links) を挿入・更新する。
    - 同一リンク (volume_serial, rel_path) が既にあれば更新
    - 同一画像 (content_key 一致) の既存 photos があればその photo_id に新規リンクを追加（リンク消失状態からの自動復活・評価や調整値の100%共有）
    - いずれも無ければ新規 photos と photo_links を作成
    """
    vsn_norm, rel_path, rel_dir, clean_fp, clean_dir = _split_link_path(
        clean_data.get("file_path"),
        clean_data.get("directory_path"),
        clean_data.get("volume_serial"),
    )
    fname = clean_data.get("file_name") or os.path.basename(clean_fp)
    clean_data["file_path"] = clean_fp
    clean_data["directory_path"] = clean_dir
    clean_data["file_name"] = fname
    clean_data["volume_serial"] = vsn_norm or None
    ckey = _compute_content_key(clean_data)
    clean_data["content_key"] = ckey

    # 1. 既存リンク (photo_links) の探索
    cursor.execute(
        "SELECT * FROM photo_links WHERE volume_serial = ? AND rel_path = ? COLLATE NOCASE",
        (vsn_norm, rel_path),
    )
    link_row = cursor.fetchone()
    if not link_row and vsn_norm != "":
        cursor.execute(
            "SELECT * FROM photo_links WHERE volume_serial = '' AND file_path = ? COLLATE NOCASE",
            (clean_fp,),
        )
        link_row = cursor.fetchone()
    elif not link_row and vsn_norm == "":
        cursor.execute(
            """
            SELECT pl.*, p.content_key AS p_ckey
            FROM photo_links pl
            INNER JOIN photos p ON pl.photo_id = p.id
            WHERE pl.file_path = ? COLLATE NOCASE
            ORDER BY pl.is_primary DESC, pl.id ASC
            """,
            (clean_fp,),
        )
        for cand in cursor.fetchall():
            if not ckey or not cand["p_ckey"] or _strip_ckey_hash_suffix(cand["p_ckey"]) == _strip_ckey_hash_suffix(ckey):
                link_row = cand
                break

    if link_row:
        pid = int(link_row["photo_id"])
        cursor.execute("SELECT * FROM photos WHERE id = ?", (pid,))
        p_row = cursor.fetchone()
        if p_row:
            old_ckey = p_row["content_key"]
            if old_ckey and ckey and _strip_ckey_hash_suffix(old_ckey) != _strip_ckey_hash_suffix(ckey) and int(p_row["link_count"] or 1) > 1:
                # 他メディアに別リンクが残っている状態で、このパスだけ別画像に書き換わった場合は旧リンクを切り離す
                cursor.execute("DELETE FROM photo_links WHERE id = ?", (link_row["id"],))
                _sync_photo_links_state(cursor, pid)
                link_row = None
            else:
                eff_vsn = vsn_norm or (link_row["volume_serial"] or "")
                eff_vsn, eff_rel_path, eff_rel_dir, _, _ = _split_link_path(clean_fp, clean_dir, eff_vsn)
                eff_paired = (
                    clean_data.get("paired_raw_path")
                    if clean_data.get("paired_raw_path") is not None
                    else link_row["paired_raw_path"]
                )
                if eff_paired and len(clean_fp) >= 2 and clean_fp[1] == ":":
                    p_tail = _drive_relative_tail(eff_paired)
                    if p_tail:
                        eff_paired = clean_fp[:2] + p_tail

                cursor.execute(
                    """
                    UPDATE photo_links
                    SET volume_serial = ?,
                        rel_path = ?,
                        rel_dir = ?,
                        file_path = ?,
                        directory_path = ?,
                        file_name = ?,
                        file_mtime = COALESCE(?, file_mtime),
                        paired_raw_path = ?,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (
                        eff_vsn,
                        eff_rel_path,
                        eff_rel_dir,
                        clean_fp,
                        clean_dir,
                        fname,
                        clean_data.get("file_mtime"),
                        eff_paired,
                        link_row["id"],
                    ),
                )
                cursor.execute(
                    """
                    UPDATE photos
                    SET file_size = :file_size,
                        file_mtime = COALESCE(:file_mtime, photos.file_mtime),
                        width = CASE WHEN COALESCE(:width, 0) > 0 THEN :width ELSE photos.width END,
                        height = CASE WHEN COALESCE(:height, 0) > 0 THEN :height ELSE photos.height END,
                        date_taken = CASE WHEN photos.original_date_taken IS NOT NULL AND photos.original_date_taken != '' THEN photos.date_taken ELSE COALESCE(:date_taken, photos.date_taken) END,
                        year_month = CASE WHEN photos.original_date_taken IS NOT NULL AND photos.original_date_taken != '' THEN photos.year_month ELSE COALESCE(:year_month, photos.year_month) END,
                        camera_model = CASE WHEN :camera_model NOT IN ('', '不明', 'RAW写真') THEN :camera_model ELSE COALESCE(photos.camera_model, '不明') END,
                        exposure_bias = COALESCE(:exposure_bias, photos.exposure_bias),
                        shutter_speed = COALESCE(:shutter_speed, photos.shutter_speed),
                        f_number = COALESCE(:f_number, photos.f_number),
                        iso = COALESCE(:iso, photos.iso),
                        focal_length = COALESCE(:focal_length, photos.focal_length),
                        lens_model = CASE
                            WHEN :lens_model IS NOT NULL AND :lens_model != '' THEN :lens_model
                            WHEN photos.lens_model IS NOT NULL AND photos.lens_model != '' THEN photos.lens_model
                            ELSE COALESCE(:lens_model, photos.lens_model)
                        END,
                        subsec_time = COALESCE(:subsec_time, photos.subsec_time),
                        burst_seq = COALESCE(:burst_seq, photos.burst_seq),
                        is_raw = COALESCE(:is_raw, photos.is_raw),
                        raw_format = COALESCE(:raw_format, photos.raw_format),
                        has_xmp = COALESCE(:has_xmp, photos.has_xmp, 0),
                        latitude = CASE WHEN photos.gps_source IN ('copied', 'manual', 'inferred', 'fieldlog') THEN photos.latitude ELSE COALESCE(:latitude, photos.latitude) END,
                        longitude = CASE WHEN photos.gps_source IN ('copied', 'manual', 'inferred', 'fieldlog') THEN photos.longitude ELSE COALESCE(:longitude, photos.longitude) END,
                        gps_source = CASE WHEN photos.gps_source IN ('copied', 'manual', 'inferred', 'fieldlog') THEN photos.gps_source ELSE COALESCE(:gps_source, photos.gps_source) END,
                        country = CASE WHEN photos.gps_source IN ('copied', 'manual', 'inferred', 'fieldlog') THEN photos.country ELSE COALESCE(:country, photos.country) END,
                        state = CASE WHEN photos.gps_source IN ('copied', 'manual', 'inferred', 'fieldlog') THEN photos.state ELSE COALESCE(:state, photos.state) END,
                        city = CASE WHEN photos.gps_source IN ('copied', 'manual', 'inferred', 'fieldlog') THEN photos.city ELSE COALESCE(:city, photos.city) END,
                        content_key = CASE
                            WHEN :content_key LIKE 'hash:%' OR :content_key LIKE '%|h:%' THEN :content_key
                            WHEN photos.content_key LIKE 'hash:%' OR photos.content_key LIKE '%|h:%' THEN photos.content_key
                            ELSE COALESCE(photos.content_key, :content_key)
                        END,
                        is_unlinked = 0,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = :target_id
                    """,
                    {**clean_data, "target_id": pid},
                )
                _sync_photo_links_state(cursor, pid, preferred_link_id=link_row["id"])
                return pid
        else:
            cursor.execute("DELETE FROM photo_links WHERE id = ?", (link_row["id"],))
            link_row = None

    # 2. 同一画像 (content_key 一致) の既存 photos エンティティを探索
    #    同一秒・同一32KBサイズ境界パディング等で衝突した場合はオンデマンドでバイナリサンプルハッシュを照合し誤統合を防ぐ
    target_photo = None
    collision_detected = False
    new_file_online = False
    new_file_hash: Optional[str] = None
    new_hash_probed = False

    def _get_new_file_sample_hash() -> Tuple[bool, Optional[str]]:
        nonlocal new_file_online, new_file_hash, new_hash_probed
        if new_hash_probed:
            return new_file_online, new_file_hash
        new_hash_probed = True
        if clean_fp and not clean_fp.startswith("vsn://"):
            try:
                from ..scanner import compute_file_sample_hash, resolve_portable_path
                res_p, is_on = resolve_portable_path(clean_fp, expected_serial=(vsn_norm or None))
                if is_on and res_p and os.path.isfile(str(res_p)):
                    new_file_online = True
                    new_file_hash = compute_file_sample_hash(res_p)
            except Exception as h_err:
                logger.debug(f"新規写真サンプルハッシュ確認スキップ ({clean_fp}): {h_err}")
        return new_file_online, new_file_hash

    if ckey and ckey.startswith("hash:"):
        cursor.execute(
            """
            SELECT * FROM photos
            WHERE content_key = ?
            ORDER BY COALESCE(is_unlinked, 0) ASC,
                     (CASE WHEN rating != 0 OR is_favorite != 0 THEN 1 ELSE 0 END) DESC,
                     id ASC
            LIMIT 1
            """,
            (ckey,),
        )
        target_photo = cursor.fetchone()

    if not target_photo and ckey and ckey.startswith("hash:") and int(clean_data.get("file_size") or 0) > 0:
        fsize = int(clean_data["file_size"])
        is_raw_val = 1 if int(clean_data.get("is_raw") or 0) == 1 else 0
        w_val = int(clean_data.get("width") or 0)
        h_val = int(clean_data.get("height") or 0)
        cursor.execute(
            """
            SELECT * FROM photos
            WHERE file_size = ? AND COALESCE(is_raw, 0) = ?
              AND COALESCE(width, 0) = ? AND COALESCE(height, 0) = ?
              AND (content_key IS NULL OR content_key NOT LIKE 'hash:%')
              AND COALESCE(camera_model, '不明') IN ('不明', '', 'RAW写真')
              AND shutter_speed IS NULL AND f_number IS NULL AND iso IS NULL
            ORDER BY COALESCE(is_unlinked, 0) ASC,
                     (CASE WHEN rating != 0 OR is_favorite != 0 THEN 1 ELSE 0 END) DESC,
                     id ASC
            """,
            (fsize, is_raw_val, w_val, h_val),
        )
        candidates = cursor.fetchall()
        if candidates:
            from ..scanner import resolve_portable_path, compute_file_sample_hash, has_exif_datetime
            expected_hash = ckey.split("|", 1)[0][5:]
            for cand in candidates:
                cand_fp = cand["file_path"]
                cand_vsn = cand["volume_serial"] or None
                if cand_fp:
                    try:
                        res_p, is_on = resolve_portable_path(cand_fp, expected_serial=cand_vsn)
                        if is_on and res_p and os.path.isfile(str(res_p)):
                            if not has_exif_datetime(res_p):
                                cand_hash = compute_file_sample_hash(res_p)
                                if cand_hash and cand_hash == expected_hash:
                                    target_photo = cand
                                    break
                            continue
                    except Exception:
                        pass
                if (cand["file_name"] or "").lower() == (fname or "").lower():
                    target_photo = cand
                    break

    if not target_photo and not (ckey and ckey.startswith("hash:")):
        cand_rows: List[Any] = []
        seen_cand_ids = set()
        if ckey:
            base_ckey = _strip_ckey_hash_suffix(ckey)
            cursor.execute(
                """
                SELECT * FROM photos
                WHERE content_key = ? OR content_key LIKE ?
                ORDER BY COALESCE(is_unlinked, 0) ASC,
                         (CASE WHEN rating != 0 OR is_favorite != 0 THEN 1 ELSE 0 END) DESC,
                         id ASC
                """,
                (base_ckey, base_ckey + "|h:%"),
            )
            for r in cursor.fetchall():
                rid = int(r["id"])
                if rid not in seen_cand_ids:
                    seen_cand_ids.add(rid)
                    cand_rows.append(r)

        if clean_data.get("date_taken") and int(clean_data.get("file_size") or 0) > 0:
            dt_val = clean_data["date_taken"]
            fsize = int(clean_data["file_size"])
            is_raw_val = 1 if int(clean_data.get("is_raw") or 0) == 1 else 0
            cursor.execute(
                """
                SELECT * FROM photos
                WHERE file_size = ? AND COALESCE(is_raw, 0) = ?
                  AND (date_taken = ? OR original_date_taken = ?)
                ORDER BY COALESCE(is_unlinked, 0) ASC,
                         (CASE WHEN rating != 0 OR is_favorite != 0 THEN 1 ELSE 0 END) DESC,
                         id ASC
                """,
                (fsize, is_raw_val, dt_val, dt_val),
            )
            for r in cursor.fetchall():
                rid = int(r["id"])
                if rid not in seen_cand_ids:
                    seen_cand_ids.add(rid)
                    cand_rows.append(r)

        new_ckey_hash = _extract_ckey_hash_suffix(ckey)
        new_sub_str = str(clean_data.get("subsec_time") or "").strip()
        for cand in cand_rows:
            if not _is_same_photo_metadata(cand, clean_data):
                continue
            cand_ck = cand["content_key"]
            cand_hash_emb = _extract_ckey_hash_suffix(cand_ck)
            if cand_hash_emb and new_ckey_hash and cand_hash_emb != new_ckey_hash:
                collision_detected = True
                continue

            is_on_new, cur_hash = _get_new_file_sample_hash()
            if is_on_new and cur_hash:
                if cand_hash_emb:
                    if cand_hash_emb == cur_hash:
                        target_photo = cand
                        clean_data["content_key"] = cand_ck
                        break
                    collision_detected = True
                    continue
                cand_hash = _resolve_candidate_online_hash(cursor, cand)
                if cand_hash:
                    if cand_hash == cur_hash:
                        target_photo = cand
                        break
                    # 同一秒・同一サイズの別画像（連写等）を検出: 既存側にもサンプルハッシュを刻印して衝突を確定分離
                    cand_base = _strip_ckey_hash_suffix(cand_ck) or _compute_content_key(dict(cand))
                    if cand_base and not str(cand_base).startswith("hash:"):
                        cursor.execute(
                            "UPDATE photos SET content_key = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                            (f"{cand_base}|h:{cand_hash}", int(cand["id"])),
                        )
                    collision_detected = True
                    continue
                # 既存候補の全リンクがオフラインの場合: サブ秒なしで連番だけが明確に異なる別コマは誤統合しない
                cand_sub_str = str(cand["subsec_time"] or "").strip()
                if not cand_sub_str and not new_sub_str and _has_distinct_camera_frame_numbers(cand["file_name"], fname):
                    collision_detected = True
                    continue

            target_photo = cand
            break

        if not target_photo and collision_detected and new_file_hash and ckey and not str(ckey).startswith("hash:"):
            clean_data["content_key"] = f"{_strip_ckey_hash_suffix(ckey)}|h:{new_file_hash}"

    if target_photo:
        pid = int(target_photo["id"])
        cursor.execute("SELECT id, directory_path, file_path, volume_serial FROM photo_links WHERE photo_id = ?", (pid,))
        existing_links = cursor.fetchall()

        # もし既存リンクの中に「オンラインドライブ上なのに実ファイルが既に消失している移動元リンク」があれば自動整理する
        # （ただし実ファイルシステムに存在しないテスト用パス等はオンライン消失と誤判定されないよう実在確認）
        dead_link_ids = []
        if existing_links and os.path.exists(clean_fp):
            try:
                from ..scanner import resolve_portable_path
                for ex_lk in existing_links:
                    ex_dir = ex_lk["directory_path"]
                    ex_vsn = ex_lk["volume_serial"] or None
                    res_dir, is_dir_online = resolve_portable_path(ex_dir, expected_serial=ex_vsn)
                    if is_dir_online and res_dir and os.path.isdir(str(res_dir)):
                        res_fp, _ = resolve_portable_path(ex_lk["file_path"], expected_serial=ex_vsn)
                        if not os.path.exists(str(res_fp)):
                            dead_link_ids.append(ex_lk["id"])
            except Exception:
                pass
        if dead_link_ids:
            ph = ",".join(["?"] * len(dead_link_ids))
            cursor.execute(f"DELETE FROM photo_links WHERE id IN ({ph})", dead_link_ids)
            existing_links = [lk for lk in existing_links if lk["id"] not in dead_link_ids]

        has_existing_links = len(existing_links) > 0
        is_prim = 0 if has_existing_links else 1

        cursor.execute(
            """
            INSERT INTO photo_links (
                photo_id, volume_serial, rel_path, rel_dir,
                file_path, directory_path, file_name, file_mtime, paired_raw_path, is_primary
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(volume_serial, rel_path) DO UPDATE SET
                photo_id = excluded.photo_id,
                rel_dir = excluded.rel_dir,
                file_path = excluded.file_path,
                directory_path = excluded.directory_path,
                file_name = excluded.file_name,
                file_mtime = COALESCE(excluded.file_mtime, photo_links.file_mtime),
                paired_raw_path = COALESCE(excluded.paired_raw_path, photo_links.paired_raw_path),
                updated_at = CURRENT_TIMESTAMP
            """,
            (
                pid,
                vsn_norm,
                rel_path,
                rel_dir,
                clean_fp,
                clean_dir,
                fname,
                clean_data.get("file_mtime"),
                clean_data.get("paired_raw_path"),
                is_prim,
            ),
        )
        new_link_id = cursor.lastrowid

        # 既存写真レコードの未設定EXIF・GPS等を非破壊で補完
        cursor.execute(
            """
            UPDATE photos
            SET width = COALESCE(photos.width, :width),
                height = COALESCE(photos.height, :height),
                camera_model = CASE WHEN photos.camera_model IS NULL OR photos.camera_model = '不明' THEN :camera_model ELSE photos.camera_model END,
                exposure_bias = COALESCE(photos.exposure_bias, :exposure_bias),
                shutter_speed = COALESCE(photos.shutter_speed, :shutter_speed),
                f_number = COALESCE(photos.f_number, :f_number),
                iso = COALESCE(photos.iso, :iso),
                focal_length = COALESCE(photos.focal_length, :focal_length),
                lens_model = CASE
                    WHEN photos.lens_model IS NOT NULL AND photos.lens_model != '' THEN photos.lens_model
                    WHEN :lens_model IS NOT NULL AND :lens_model != '' THEN :lens_model
                    ELSE COALESCE(photos.lens_model, :lens_model)
                END,
                subsec_time = COALESCE(photos.subsec_time, :subsec_time),
                burst_seq = COALESCE(photos.burst_seq, :burst_seq),
                raw_format = COALESCE(photos.raw_format, :raw_format),
                has_xmp = CASE WHEN COALESCE(:has_xmp, 0) = 1 OR COALESCE(photos.has_xmp, 0) = 1 THEN 1 ELSE 0 END,
                latitude = COALESCE(photos.latitude, :latitude),
                longitude = COALESCE(photos.longitude, :longitude),
                gps_source = COALESCE(photos.gps_source, :gps_source),
                country = COALESCE(photos.country, :country),
                state = COALESCE(photos.state, :state),
                city = COALESCE(photos.city, :city),
                content_key = CASE
                    WHEN :content_key LIKE 'hash:%' OR :content_key LIKE '%|h:%' THEN :content_key
                    WHEN photos.content_key LIKE 'hash:%' OR photos.content_key LIKE '%|h:%' THEN photos.content_key
                    ELSE COALESCE(photos.content_key, :content_key)
                END,
                is_unlinked = 0,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = :target_id
            """,
            {**clean_data, "target_id": pid},
        )

        # もし元レコードがRAW+JPEGペアの片割れ（paired_raw_path あり）で、ペア相手側に評価やタグがある場合は引き継ぐ
        paired_p = target_photo["paired_raw_path"]
        if paired_p:
            cursor.execute("SELECT id FROM photos WHERE file_path = ? AND id != ? LIMIT 1", (paired_p, pid))
            pair_row = cursor.fetchone()
            if pair_row:
                from .duplicates import copy_metadata_to_duplicate
                copy_metadata_to_duplicate(pair_row["id"], pid, cursor=cursor)

        _sync_photo_links_state(cursor, pid, preferred_link_id=(new_link_id if not has_existing_links else None))
        if int(target_photo["is_unlinked"] or 0) == 1 and pending_signals_map:
            from ..mobile_signals import apply_pending_signals_to_photo_in_tx
            apply_pending_signals_to_photo_in_tx(cursor, pid, clean_data, pending_signals_map, registered_tags_cache)
        return pid

    # 3. 完全新規のユニーク写真として photos と photo_links に登録
    cursor.execute(
        """
        INSERT INTO photos (
            file_path, file_name, directory_path, file_size, file_mtime,
            width, height, date_taken, year_month, camera_model, rating,
            exposure_bias, shutter_speed, f_number, iso, focal_length, lens_model, subsec_time, burst_seq,
            is_raw, raw_format, paired_raw_path, volume_serial,
            latitude, longitude, gps_source, country, state, city,
            content_key, link_count, is_unlinked, has_xmp
        ) VALUES (
            :file_path, :file_name, :directory_path, :file_size, :file_mtime,
            :width, :height, :date_taken, :year_month, :camera_model, :rating,
            :exposure_bias, :shutter_speed, :f_number, :iso, :focal_length, :lens_model, :subsec_time, :burst_seq,
            :is_raw, :raw_format, :paired_raw_path, :volume_serial,
            :latitude, :longitude, :gps_source, :country, :state, :city,
            :content_key, 1, 0, COALESCE(:has_xmp, 0)
        )
        """,
        clean_data,
    )
    pid = int(cursor.lastrowid or 0)
    cursor.execute(
        """
        INSERT INTO photo_links (
            photo_id, volume_serial, rel_path, rel_dir,
            file_path, directory_path, file_name, file_mtime, paired_raw_path, is_primary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(volume_serial, rel_path) DO UPDATE SET
            photo_id = excluded.photo_id,
            rel_dir = excluded.rel_dir,
            file_path = excluded.file_path,
            directory_path = excluded.directory_path,
            file_name = excluded.file_name,
            file_mtime = COALESCE(excluded.file_mtime, photo_links.file_mtime),
            paired_raw_path = COALESCE(excluded.paired_raw_path, photo_links.paired_raw_path),
            is_primary = 1,
            updated_at = CURRENT_TIMESTAMP
        """,
        (
            pid,
            vsn_norm,
            rel_path,
            rel_dir,
            clean_fp,
            clean_dir,
            fname,
            clean_data.get("file_mtime"),
            clean_data.get("paired_raw_path"),
        ),
    )
    if pending_signals_map:
        from ..mobile_signals import apply_pending_signals_to_photo_in_tx
        apply_pending_signals_to_photo_in_tx(cursor, pid, clean_data, pending_signals_map, registered_tags_cache)
    return pid


def upsert_photo(photo_data: Dict[str, Any]) -> int:
    """写真情報を挿入または更新する（photo_links による複数メディア統合＆ドライブレター追従対応）"""
    clean_data = _sanitize_photo_data(photo_data)
    with get_connection() as conn:
        cursor = conn.cursor()
        from ..mobile_signals import load_active_pending_signals_map
        pending_map = load_active_pending_signals_map(cursor)
        pid = _upsert_single_photo_in_tx(
            cursor,
            clean_data,
            pending_signals_map=pending_map or None,
            registered_tags_cache=set(),
        )
        conn.commit()
        return pid


def upsert_photos_batch(list_of_meta: List[Dict[str, Any]]) -> None:
    """複数の写真情報を1トランザクションで一括挿入または更新する（photo_links 統合対応）"""
    if not list_of_meta:
        return
    cleaned_batch = [_sanitize_photo_data(m) for m in list_of_meta]
    with get_connection() as conn:
        cursor = conn.cursor()
        from ..mobile_signals import load_active_pending_signals_map
        pending_map = load_active_pending_signals_map(cursor)
        tags_cache: set = set()
        for item in cleaned_batch:
            _upsert_single_photo_in_tx(
                cursor,
                item,
                pending_signals_map=pending_map or None,
                registered_tags_cache=tags_cache,
            )
        conn.commit()


def _shutter_speed_seconds_sql(col: str = "p.shutter_speed") -> str:
    """シャッター速度文字列（分数 '1/250' または小数 '0.5' / '2.5s'）を露光秒数(REAL)に換算するSQL式を返す"""
    clean_col = f"TRIM(REPLACE({col}, 's', ''))"
    return f"""(CASE
        WHEN {col} IS NULL OR TRIM({col}) = '' THEN NULL
        WHEN INSTR({clean_col}, '/') > 0 THEN
            CASE
                WHEN CAST(SUBSTR({clean_col}, INSTR({clean_col}, '/') + 1) AS REAL) > 0
                THEN CAST(SUBSTR({clean_col}, 1, INSTR({clean_col}, '/') - 1) AS REAL)
                     / CAST(SUBSTR({clean_col}, INSTR({clean_col}, '/') + 1) AS REAL)
                ELSE NULL
            END
        ELSE CAST({clean_col} AS REAL)
    END)"""


def _has_xmp_sidecar_fast(
    file_path: Optional[str],
    paired_raw_path: Optional[str] = None,
    dir_file_set: Optional[set] = None,
    volume_serial: Optional[str] = None,
) -> bool:
    """指定写真（またはペアRAW）と同名の .xmp サイドカーファイルが存在するか高速判定する"""
    if not file_path:
        return False
    clean_fp = _strip_vsn_prefix_raw(file_path)
    fname = os.path.basename(clean_fp)
    stem, _ = os.path.splitext(fname)
    candidates = {
        f"{stem.lower()}.xmp",
        f"{fname.lower()}.xmp",
    }
    if paired_raw_path:
        raw_fname = os.path.basename(_strip_vsn_prefix_raw(paired_raw_path))
        raw_stem, _ = os.path.splitext(raw_fname)
        candidates.add(f"{raw_stem.lower()}.xmp")
        candidates.add(f"{raw_fname.lower()}.xmp")

    if dir_file_set is not None:
        return bool(candidates & dir_file_set)

    try:
        from ..scanner import resolve_portable_path
        real_p, is_online = resolve_portable_path(file_path, expected_serial=volume_serial)
        if is_online:
            parent_dir = real_p.parent
            for cand in candidates:
                if (parent_dir / cand).exists():
                    return True
        if paired_raw_path:
            raw_p, raw_online = resolve_portable_path(paired_raw_path, expected_serial=volume_serial)
            if raw_online:
                raw_parent = raw_p.parent
                raw_fname = os.path.basename(_strip_vsn_prefix_raw(paired_raw_path))
                raw_stem, _ = os.path.splitext(raw_fname)
                for rc in (f"{raw_stem.lower()}.xmp", f"{raw_fname.lower()}.xmp"):
                    if (raw_parent / rc).exists():
                        return True
    except Exception as e:
        logger.debug(f"XMPサイドカー存在確認スキップ ({file_path}): {e}")
    return False


def invalidate_fast_cache() -> None:
    """写真一覧キャッシュ世代を更新しオンメモリレスポンスキャッシュを無効化する"""
    try:
        from .connection import bump_photos_seq
        from ..routers.common import clear_api_photos_cache
        bump_photos_seq()
        clear_api_photos_cache()
    except Exception as e:
        logger.debug(f"キャッシュ無効化スキップ: {e}")


def get_photos(
    folder: Optional[str] = None,
    year_month: Optional[str] = None,
    year_months: Optional[List[str]] = None,
    dates: Optional[List[str]] = None,
    cameras: Optional[List[str]] = None,
    excluded_cameras: Optional[List[str]] = None,
    lenses: Optional[List[str]] = None,
    excluded_lenses: Optional[List[str]] = None,
    ratings: Optional[List[int]] = None,
    search: Optional[str] = None,
    included_tags: Optional[List[str]] = None,
    excluded_tags: Optional[List[str]] = None,
    untagged_only: bool = False,
    sort_by: str = "date_taken DESC",
    stacked: bool = True,
    limit: int = 0,
    offset: int = 0,
    exclude_folder: Optional[str] = None,
    unlinked_only: bool = False,
    include_unlinked: bool = False,
    duplicates_only: bool = False,
    country: Optional[str] = None,
    state: Optional[str] = None,
    city: Optional[str] = None,
    no_location_only: bool = False,
    lab_filter: Optional[str] = None,
    on_this_day: Optional[str] = None,
    focal_range: Optional[str] = None,
    aperture_range: Optional[str] = None,
    attr_filter: Optional[str] = None,
    tag_and_roots: Optional[List[str]] = None,
    tag_group_op: str = "and",
    volume_serial: Optional[str] = None,
    serial_mode: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """条件に合致する写真一覧を取得する（DB has_xmp 直読・定数時間応答・ページネーション対応）"""
    if ratings == [-1]:
        stacked = False
    if ratings is None:
        ratings = [0, 1, 2]
    query = """
        SELECT p.id, p.file_path, p.file_name, p.directory_path, p.file_size, p.file_mtime,
               p.width, p.height, p.date_taken, p.original_date_taken, p.year_month,
               p.camera_model, p.rating, p.exposure_bias, p.shutter_speed, p.f_number,
               p.iso, p.focal_length, p.lens_model, p.subsec_time, p.burst_seq,
               p.stack_id, p.is_stack_primary, p.stack_type,
               p.is_raw, p.raw_format, p.paired_raw_path, p.volume_serial,
               p.latitude, p.longitude, p.gps_source, p.country, p.state, p.city,
               p.rotation, p.fine_angle, p.crop_x, p.crop_y, p.crop_w, p.crop_h, p.crop_aspect,
               p.brightness, p.contrast, p.saturation, p.link_count, p.is_unlinked,
               COALESCE(p.has_xmp, 0) AS has_xmp,
               t.width AS thumb_width,
               t.height AS thumb_height,
               v.volume_label,
               COALESCE(v.custom_name, '') AS volume_custom_name,
               v.drive_letter AS volume_drive,
               CASE WHEN t.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_thumbnail,
               CASE WHEN COALESCE(p.link_count, 1) > 1 THEN p.link_count ELSE 1 END AS duplicate_count
        FROM photos p
        LEFT JOIN volumes v ON p.volume_serial = v.volume_serial AND COALESCE(p.is_unlinked, 0) = 0
        LEFT JOIN thumbnails t INDEXED BY idx_thumbnails_dims ON p.id = t.photo_id
        WHERE p.rating IN ({})
    """.format(','.join(['?'] * len(ratings)))
    params: List[Any] = list(ratings)

    # リンク消失写真（全メディアから実ファイルが消えた写真）の切り替え
    if unlinked_only:
        query += " AND p.is_unlinked = 1"
    else:
        s_mode_chk = (serial_mode or "").strip().lower()
        has_link_chk = bool(folder or (volume_serial and volume_serial.strip()) or s_mode_chk == "null")
        if not (include_unlinked and not has_link_chk and not duplicates_only):
            query += " AND p.is_unlinked = 0"

    # 重複写真（複数メディア/複数フォルダにリンクを持つ写真）のみ
    if duplicates_only:
        query += " AND COALESCE(p.link_count, 1) > 1"

    # 場所（国・都道府県・市区町村）フィルタ
    if no_location_only:
        query += " AND (p.latitude IS NULL OR p.country IS NULL OR p.country = '' OR (ABS(p.latitude) < 0.0001 AND ABS(p.longitude) < 0.0001))"
    else:
        if country:
            if country in ("日本", "Japan", "JP"):
                query += " AND p.country IN ('日本', 'Japan', 'JP')"
            else:
                query += " AND p.country = ?"
                params.append(country)
        if state:
            aliases = _get_jp_prefecture_aliases(state)
            if aliases and len(aliases) > 1:
                placeholders = ",".join(["?"] * len(aliases))
                query += f" AND p.state IN ({placeholders})"
                params.extend(aliases)
            else:
                query += " AND p.state = ?"
                params.append(state)
        if city:
            query += " AND p.city = ?"
            params.append(city)

    s_mode = (serial_mode or "").strip().lower()
    has_link_filter = bool(folder or (volume_serial and volume_serial.strip()) or s_mode == "null")
    pl_filter_clauses: List[str] = []
    pl_filter_params: List[Any] = []
    ex_sql_pair, ex_params_pair = ("", [])
    if exclude_folder:
        ex_sql_pair, ex_params_pair = _directory_filter_sql_with_vsn(
            exclude_folder,
            volume_serial=volume_serial,
            recursive=True,
            column_name="pl_pair.directory_path",
            vsn_column="pl_pair.volume_serial",
            rel_dir_column="pl_pair.rel_dir",
        )

    if has_link_filter and not unlinked_only:
        if folder:
            dir_sql, dir_params = _directory_filter_sql_with_vsn(
                folder,
                volume_serial=volume_serial,
                recursive=True,
                column_name="pl.directory_path",
                vsn_column="pl.volume_serial",
                rel_dir_column="pl.rel_dir",
            )
            pl_filter_clauses.append(dir_sql)
            pl_filter_params.extend(dir_params)

        if volume_serial and volume_serial.strip():
            vsn_sql, vsn_params = _vsn_in_sql("pl.volume_serial", volume_serial.strip())
            if s_mode == "match_or_null":
                pl_filter_clauses.append(f"({vsn_sql} OR pl.volume_serial = '')")
            else:
                pl_filter_clauses.append(vsn_sql)
            pl_filter_params.extend(vsn_params)
        elif s_mode == "null":
            pl_filter_clauses.append("pl.volume_serial = ''")

        pl_where_str = " AND ".join(pl_filter_clauses) if pl_filter_clauses else "1=1"
        pl_pair_where_str = pl_where_str.replace("pl.", "pl_pair.")
        pair_extra_params = list(pl_filter_params)
        if exclude_folder and ex_sql_pair:
            pl_pair_where_str += f" AND NOT ({ex_sql_pair})"
            pair_extra_params.extend(ex_params_pair)

        union_branches = _build_photo_links_union_branches(
            folder,
            volume_serial,
            s_mode=s_mode,
            recursive=True,
            alias="pl",
        )
        union_sql_parts: List[str] = []
        union_params: List[Any] = []
        for br_where, br_params in union_branches:
            union_sql_parts.append(
                f"SELECT pl.photo_id FROM photo_links pl WHERE {br_where} "
                f"AND NOT ("
                f"pl.paired_raw_path IS NOT NULL AND pl.paired_raw_path != '' "
                f"AND EXISTS (SELECT 1 FROM photos p_chk WHERE p_chk.id = pl.photo_id AND COALESCE(p_chk.is_raw, 0) = 1) "
                f"AND EXISTS (SELECT 1 FROM photo_links pl_pair WHERE pl_pair.file_path = pl.paired_raw_path AND {pl_pair_where_str})"
                f")"
            )
            union_params.extend(br_params + pair_extra_params)

        query += f" AND p.id IN ({' UNION '.join(union_sql_parts)})"
        params.extend(union_params)
    else:
        if folder:
            dir_sql, dir_params = _directory_filter_sql_with_vsn(
                folder,
                volume_serial=volume_serial,
                recursive=True,
                column_name="p.directory_path",
                vsn_column="p.volume_serial",
            )
            query += f" AND {dir_sql}"
            params.extend(dir_params)

        if volume_serial and volume_serial.strip():
            vsn_sql, vsn_params = _vsn_in_sql("p.volume_serial", volume_serial.strip())
            if s_mode == "match_or_null":
                query += f" AND ({vsn_sql} OR p.volume_serial IS NULL)"
                params.extend(vsn_params)
            else:
                query += f" AND {vsn_sql}"
                params.extend(vsn_params)
        elif s_mode == "null":
            query += " AND p.volume_serial IS NULL"

        # 全体表示時は代表レコードの paired_raw_path でペア済みRAWを除外（除外フォルダ指定時は後段で相手JPEGの非除外を確認）
        if not exclude_folder:
            query += " AND NOT (COALESCE(p.is_raw, 0) = 1 AND p.paired_raw_path IS NOT NULL AND p.paired_raw_path != '')"

    # フォルダ除外絞り込み（指定フォルダおよび配下を除外）
    if exclude_folder:
        ex_sql_p, ex_params_p = _directory_filter_sql_with_vsn(
            exclude_folder,
            volume_serial=volume_serial,
            recursive=True,
            column_name="p.directory_path",
            vsn_column="p.volume_serial",
        )
        ex_branches = _build_photo_links_union_branches(
            exclude_folder,
            volume_serial=volume_serial,
            s_mode="",
            recursive=True,
            alias="pl_ex",
        )
        ex_union_sql = " UNION ".join(f"SELECT pl_ex.photo_id FROM photo_links pl_ex WHERE {w}" for w, _ in ex_branches)
        ex_union_params = [x for _, bp in ex_branches for x in bp]
        if volume_serial and volume_serial.strip():
            vsn_ex_p, vsn_ex_params_p = _vsn_in_sql("p.volume_serial", volume_serial.strip())
            query += (
                f" AND NOT ({ex_sql_p} AND {vsn_ex_p})"
                f" AND p.id NOT IN ({ex_union_sql})"
            )
            params.extend(ex_params_p + vsn_ex_params_p + ex_union_params)
        else:
            query += (
                f" AND NOT {ex_sql_p}"
                f" AND p.id NOT IN ({ex_union_sql})"
            )
            params.extend(ex_params_p + ex_union_params)

        if not has_link_filter or unlinked_only:
            query += (
                f" AND NOT ("
                f"COALESCE(p.is_raw, 0) = 1 AND p.paired_raw_path IS NOT NULL AND p.paired_raw_path != '' "
                f"AND EXISTS (SELECT 1 FROM photo_links pl_pair WHERE pl_pair.file_path = p.paired_raw_path AND NOT ({ex_sql_pair}))"
                f")"
            )
            params.extend(ex_params_pair)

    # タイムライン複数年月・複数日付フィルタ（同一タイムライン軸内でOR条件）
    target_yms = [ym.strip() for ym in (year_months or []) if ym and ym.strip()]
    if year_month and year_month.strip() and year_month.strip() not in target_yms:
        target_yms.append(year_month.strip())
    target_dates = [d.strip().replace(":", "-") for d in (dates or []) if d and d.strip()]

    timeline_or_clauses: List[str] = []
    timeline_or_params: List[Any] = []
    if target_yms:
        ym_placeholders = ",".join(["?"] * len(target_yms))
        timeline_or_clauses.append(f"p.year_month IN ({ym_placeholders})")
        timeline_or_params.extend(target_yms)
    if target_dates:
        date_placeholders = ",".join(["?"] * len(target_dates))
        timeline_or_clauses.append(
            f"(p.date_taken IS NOT NULL AND SUBSTR(REPLACE(p.date_taken, ':', '-'), 1, 10) IN ({date_placeholders}))"
        )
        timeline_or_params.extend(target_dates)

    if timeline_or_clauses:
        query += f" AND ({' OR '.join(timeline_or_clauses)})"
        params.extend(timeline_or_params)

    # カメラ機種・レンズ [+] (include) 条件（同一機材カテゴリ内は OR 結合）
    equip_inc_clauses: List[str] = []
    equip_inc_params: List[Any] = []
    if cameras:
        placeholders = ",".join(["?"] * len(cameras))
        equip_inc_clauses.append(f"p.camera_model IN ({placeholders})")
        equip_inc_params.extend(cameras)

    if lenses:
        for lens_spec in lenses:
            if "::" in lens_spec:
                cam_part, lens_part = lens_spec.split("::", 1)
                if lens_part == "__NONE__":
                    equip_inc_clauses.append(
                        "(p.camera_model = ? AND (p.lens_model IS NULL OR TRIM(p.lens_model) = ''))"
                    )
                    equip_inc_params.append(cam_part)
                else:
                    equip_inc_clauses.append("(p.camera_model = ? AND TRIM(p.lens_model) = ?)")
                    equip_inc_params.extend([cam_part, lens_part.strip()])
            else:
                if lens_spec == "__NONE__":
                    equip_inc_clauses.append("(p.lens_model IS NULL OR TRIM(p.lens_model) = '')")
                else:
                    equip_inc_clauses.append("TRIM(p.lens_model) = ?")
                    equip_inc_params.append(lens_spec.strip())

    if equip_inc_clauses:
        query += f" AND ({' OR '.join(equip_inc_clauses)})"
        params.extend(equip_inc_params)

    # カメラ機種 [-] (exclude) 条件
    if excluded_cameras:
        placeholders = ",".join(["?"] * len(excluded_cameras))
        query += f" AND (p.camera_model IS NULL OR p.camera_model NOT IN ({placeholders}))"
        params.extend(excluded_cameras)

    # レンズ [-] (exclude) 条件
    if excluded_lenses:
        for ex_spec in excluded_lenses:
            if "::" in ex_spec:
                cam_part, lens_part = ex_spec.split("::", 1)
                if lens_part == "__NONE__":
                    query += " AND NOT (p.camera_model = ? AND (p.lens_model IS NULL OR TRIM(p.lens_model) = ''))"
                    params.append(cam_part)
                else:
                    query += " AND NOT (p.camera_model = ? AND COALESCE(TRIM(p.lens_model), '') = ?)"
                    params.extend([cam_part, lens_part.strip()])
            else:
                if ex_spec == "__NONE__":
                    query += " AND NOT (p.lens_model IS NULL OR TRIM(p.lens_model) = '')"
                else:
                    query += " AND (p.lens_model IS NULL OR TRIM(p.lens_model) != ?)"
                    params.append(ex_spec.strip())

    # ラボ分析フィルタ
    if lab_filter:
        lf = lab_filter.strip().lower()
        if lf == "shake_risk":
            query += (
                f" AND p.focal_length IS NOT NULL AND p.focal_length > 0"
                f" AND p.shutter_speed IS NOT NULL AND p.shutter_speed != ''"
                f" AND ({_SHUTTER_SECONDS_SQL} * p.focal_length) >= 1.0"
            )
        elif lf == "golden_hour":
            query += (
                " AND p.date_taken IS NOT NULL AND p.date_taken != ''"
                " AND solar_altitude(p.date_taken, p.latitude, p.longitude) BETWEEN -4.0 AND 6.0"
            )
        elif lf == "blue_hour":
            query += (
                " AND p.date_taken IS NOT NULL AND p.date_taken != ''"
                " AND solar_altitude(p.date_taken, p.latitude, p.longitude) BETWEEN -8.0 AND -4.0001"
            )
        elif lf == "magic_all":
            query += (
                " AND p.date_taken IS NOT NULL AND p.date_taken != ''"
                " AND solar_altitude(p.date_taken, p.latitude, p.longitude) BETWEEN -8.0 AND 6.0"
            )
        elif lf == "night":
            query += (
                " AND p.date_taken IS NOT NULL AND p.date_taken != ''"
                " AND solar_altitude(p.date_taken, p.latitude, p.longitude) < -8.0"
            )

    if on_this_day and len(on_this_day.strip()) == 5:
        otd_dash = on_this_day.strip().replace(":", "-")
        otd_colon = otd_dash.replace("-", ":")
        query += " AND p.date_taken IS NOT NULL AND SUBSTR(p.date_taken, 6, 5) IN (?, ?)"
        params.extend([otd_dash, otd_colon])

    if focal_range and "-" in focal_range:
        try:
            f_min_s, f_max_s = focal_range.split("-", 1)
            f_min, f_max = float(f_min_s), float(f_max_s)
            query += " AND p.focal_length IS NOT NULL AND p.focal_length BETWEEN ? AND ?"
            params.extend([f_min, f_max])
        except ValueError as e:
            logger.debug(f"焦点距離レンジのパースに失敗しました ({focal_range}): {e}")

    if aperture_range and "-" in aperture_range:
        try:
            a_min_s, a_max_s = aperture_range.split("-", 1)
            a_min, a_max = float(a_min_s), float(a_max_s)
            query += " AND p.f_number IS NOT NULL AND p.f_number BETWEEN ? AND ?"
            params.extend([a_min, a_max])
        except ValueError as e:
            logger.debug(f"F値レンジのパースに失敗しました ({aperture_range}): {e}")

    if attr_filter:
        af = attr_filter.strip().lower()
        if af == "raw":
            query += " AND COALESCE(p.is_raw, 0) = 1 AND (p.paired_raw_path IS NULL OR p.paired_raw_path = '')"
        elif af == "raw_any":
            query += " AND (COALESCE(p.is_raw, 0) = 1 OR (p.paired_raw_path IS NOT NULL AND p.paired_raw_path != ''))"
        elif af == "jpeg":
            query += " AND COALESCE(p.is_raw, 0) = 0 AND (p.paired_raw_path IS NULL OR p.paired_raw_path = '')"
        elif af == "raw_pair":
            query += " AND (p.paired_raw_path IS NOT NULL AND p.paired_raw_path != '')"
        elif af == "adjusted":
            query += (
                " AND (COALESCE(p.rotation, 0) != 0"
                " OR ABS(COALESCE(p.fine_angle, 0.0)) > 0.01"
                " OR COALESCE(p.brightness, 0) != 0"
                " OR COALESCE(p.contrast, 0) != 0"
                " OR COALESCE(p.saturation, 0) != 0"
                " OR (p.crop_w IS NOT NULL AND p.crop_h IS NOT NULL"
                " AND (p.crop_w < 0.999 OR p.crop_h < 0.999 OR COALESCE(p.crop_x, 0.0) > 0.001 OR COALESCE(p.crop_y, 0.0) > 0.001)))"
            )
        elif af == "xmp":
            query += " AND COALESCE(p.has_xmp, 0) = 1"

    if search:
        query += " AND p.file_name LIKE ?"
        params.append(f"%{search}%")

    if stacked:
        query += " AND (p.is_stack_primary = 1 OR p.stack_id IS NULL)"

    # カラータグ定義
    _color_tag_tuple = (
        "赤", "青", "緑", "黄色", "黒", "白",
        "銀・シルバー", "金・ゴールド", "茶色", "紫", "オレンジ", "ピンク",
    )
    _color_tag_names = set(_color_tag_tuple)
    clean_inc = [t.strip() for t in (included_tags or []) if t and t.strip()]
    clean_exc = [t.strip() for t in (excluded_tags or []) if t and t.strip()]

    color_inc = [t for t in clean_inc if t in _color_tag_names]
    general_inc = [t for t in clean_inc if t not in _color_tag_names]
    color_exc = [t for t in clean_exc if t in _color_tag_names]
    general_exc = [t for t in clean_exc if t not in _color_tag_names]

    if color_inc:
        if len(color_inc) == 1:
            query += " AND p.id IN (SELECT photo_id FROM photo_tags WHERE tag = ?)"
            params.append(color_inc[0])
        else:
            placeholders = ",".join(["?"] * len(color_inc))
            query += f" AND p.id IN (SELECT photo_id FROM photo_tags WHERE tag IN ({placeholders}))"
            params.extend(color_inc)
    for c_tag in color_exc:
        query += " AND p.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag = ?)"
        params.append(c_tag)

    if untagged_only:
        color_placeholders = ",".join(["?"] * len(_color_tag_tuple))
        query += f" AND p.id NOT IN (SELECT photo_id FROM photo_tags WHERE COALESCE(source, 'manual') != 'ai' AND tag NOT IN ({color_placeholders}))"
        params.extend(_color_tag_tuple)
    else:
        and_roots_set = {r.strip() for r in (tag_and_roots or []) if r and r.strip()}
        inter_group_or = (tag_group_op or "and").strip().lower() == "or"

        tag_groups: Dict[str, List[str]] = {}
        if general_inc:
            effective_inc = [
                t for t in general_inc
                if not any(other != t and other.startswith(t + "/") for other in general_inc)
            ]
            for tag in effective_inc:
                root_parent = tag.split("/", 1)[0].strip()
                group_list = tag_groups.setdefault(root_parent, [])
                if tag not in group_list:
                    group_list.append(tag)

        exc_by_root: Dict[str, List[str]] = {}
        for tag in general_exc:
            root_parent = tag.split("/", 1)[0].strip()
            exc_list_for_root = exc_by_root.setdefault(root_parent, [])
            if tag not in exc_list_for_root:
                exc_list_for_root.append(tag)

        if tag_groups:
            group_sql_clauses: List[str] = []
            group_sql_params: List[Any] = []

            for root_parent, group_tags in tag_groups.items():
                sub_parts: List[str] = []
                sub_params: List[Any] = []

                if len(group_tags) == 1:
                    sub_parts.append("p.id IN (SELECT photo_id FROM photo_tags WHERE tag = ?)")
                    sub_params.append(group_tags[0])
                elif root_parent in and_roots_set:
                    for g_tag in group_tags:
                        sub_parts.append("p.id IN (SELECT photo_id FROM photo_tags WHERE tag = ?)")
                        sub_params.append(g_tag)
                else:
                    placeholders = ",".join(["?"] * len(group_tags))
                    sub_parts.append(f"p.id IN (SELECT photo_id FROM photo_tags WHERE tag IN ({placeholders}))")
                    sub_params.extend(group_tags)

                if inter_group_or and len(tag_groups) > 1 and root_parent in exc_by_root:
                    for ex_tag in exc_by_root[root_parent]:
                        sub_parts.append("p.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag = ?)")
                        sub_params.append(ex_tag)

                if len(sub_parts) == 1:
                    group_sql_clauses.append(sub_parts[0])
                else:
                    group_sql_clauses.append(f"({' AND '.join(sub_parts)})")
                group_sql_params.extend(sub_params)

            if inter_group_or and len(group_sql_clauses) > 1:
                joined_or = " OR ".join(f"({c})" for c in group_sql_clauses)
                query += f" AND ({joined_or})"
                params.extend(group_sql_params)
            else:
                for c in group_sql_clauses:
                    query += f" AND {c}"
                params.extend(group_sql_params)

        for root_parent, ex_tags in exc_by_root.items():
            if inter_group_or and len(tag_groups) > 1 and root_parent in tag_groups:
                continue
            for ex_tag in ex_tags:
                query += " AND p.id NOT IN (SELECT photo_id FROM photo_tags WHERE tag = ?)"
                params.append(ex_tag)

    ss_sql = _shutter_speed_seconds_sql("p.shutter_speed")
    shutter_fast_sql = f"CASE WHEN ({ss_sql}) IS NULL OR ({ss_sql}) <= 0 THEN 1 ELSE 0 END ASC, ({ss_sql}) ASC, p.date_taken DESC, p.id DESC"
    shutter_slow_sql = f"CASE WHEN ({ss_sql}) IS NULL OR ({ss_sql}) <= 0 THEN 1 ELSE 0 END ASC, ({ss_sql}) DESC, p.date_taken DESC, p.id DESC"
    valid_sorts = {
        "date_taken DESC": "p.date_taken DESC, COALESCE(p.subsec_time, '') DESC, COALESCE(p.burst_seq, 0) DESC, p.file_name DESC",
        "date_taken ASC": "p.date_taken ASC, COALESCE(p.subsec_time, '') ASC, COALESCE(p.burst_seq, 0) ASC, p.file_name ASC",
        "rating DESC": "p.rating DESC, p.date_taken DESC",
        "file_name ASC": "p.file_name ASC",
        "file_name DESC": "p.file_name DESC",
        "file_size DESC": "COALESCE(p.file_size, 0) DESC, p.date_taken DESC",
        "file_size ASC": "COALESCE(p.file_size, 0) ASC, p.date_taken DESC",
        "focal_length ASC": "CASE WHEN p.focal_length IS NULL OR p.focal_length <= 0 THEN 1 ELSE 0 END ASC, p.focal_length ASC, p.date_taken DESC",
        "focal_length DESC": "CASE WHEN p.focal_length IS NULL OR p.focal_length <= 0 THEN 1 ELSE 0 END ASC, p.focal_length DESC, p.date_taken DESC",
        "f_number ASC": "CASE WHEN p.f_number IS NULL OR p.f_number <= 0 THEN 1 ELSE 0 END ASC, p.f_number ASC, p.date_taken DESC",
        "f_number DESC": "CASE WHEN p.f_number IS NULL OR p.f_number <= 0 THEN 1 ELSE 0 END ASC, p.f_number DESC, p.date_taken DESC",
        "iso DESC": "CASE WHEN p.iso IS NULL OR p.iso <= 0 THEN 1 ELSE 0 END ASC, p.iso DESC, p.date_taken DESC",
        "iso ASC": "CASE WHEN p.iso IS NULL OR p.iso <= 0 THEN 1 ELSE 0 END ASC, p.iso ASC, p.date_taken DESC",
        "shutter_fast": shutter_fast_sql,
        "shutter_slow": shutter_slow_sql,
        "shutter_speed ASC": shutter_fast_sql,
        "shutter_speed DESC": shutter_slow_sql,
    }
    order_clause = valid_sorts.get(
        sort_by,
        "p.date_taken DESC, COALESCE(p.subsec_time, '') DESC, COALESCE(p.burst_seq, 0) DESC, p.file_name DESC",
    )
    query += f" ORDER BY {order_clause}"

    if limit and limit > 0:
        query += " LIMIT ?"
        params.append(int(limit))
        if offset and offset > 0:
            query += " OFFSET ?"
            params.append(int(offset))
    elif offset and offset > 0:
        query += " LIMIT -1 OFFSET ?"
        params.append(int(offset))

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.row_factory = None
        try:
            cursor.execute(query, params)
        except sqlite3.OperationalError as oe:
            err_msg = str(oe)
            if "idx_thumbnails_dims" in err_msg:
                cursor.execute("CREATE INDEX IF NOT EXISTS idx_thumbnails_dims ON thumbnails(photo_id, width, height)")
                cursor.execute(query, params)
            elif "has_xmp" in err_msg:
                fallback_q = query.replace("COALESCE(p.has_xmp, 0) AS has_xmp", "0 AS has_xmp").replace("COALESCE(p.has_xmp, 0) = 1", "0 = 1")
                cursor.execute(fallback_q, params)
            else:
                raise
        col_names = [d[0] for d in cursor.description]
        rows = cursor.fetchall()
        photos = [dict(zip(col_names, row)) for row in rows]

        # フォルダまたはボリューム指定時は、マッチした photo_links のパス・ボリューム情報を各写真オブジェクトに反映
        if photos and has_link_filter and not unlinked_only and pl_filter_clauses:
            pl_where_str = " AND ".join(pl_filter_clauses)
            photo_ids_for_links = [p["id"] for p in photos]
            photo_id_set = set(photo_ids_for_links)
            matched_link_map: Dict[int, Tuple[Any, ...]] = {}
            if len(photo_ids_for_links) <= 4500:
                link_chunk_size = 900
                for i in range(0, len(photo_ids_for_links), link_chunk_size):
                    id_chunk = photo_ids_for_links[i:i + link_chunk_size]
                    id_ph = ",".join(["?"] * len(id_chunk))
                    cursor.execute(
                        f"""
                        SELECT pl.photo_id, pl.file_path, pl.directory_path, pl.file_name,
                               pl.volume_serial, pl.file_mtime, pl.paired_raw_path,
                               v.volume_label, COALESCE(v.custom_name, '') AS volume_custom_name,
                               v.drive_letter AS volume_drive, pl.id
                        FROM photo_links pl
                        LEFT JOIN volumes v ON pl.volume_serial COLLATE BINARY = v.volume_serial
                        WHERE pl.photo_id IN ({id_ph}) AND ({pl_where_str})
                        ORDER BY pl.is_primary DESC, pl.id ASC
                        """,
                        id_chunk + pl_filter_params,
                    )
                    for lk_row in cursor.fetchall():
                        pid = lk_row[0]
                        if pid not in matched_link_map:
                            matched_link_map[pid] = lk_row
            else:
                cursor.execute(
                    f"""
                    SELECT pl.photo_id, pl.file_path, pl.directory_path, pl.file_name,
                           pl.volume_serial, pl.file_mtime, pl.paired_raw_path,
                           v.volume_label, COALESCE(v.custom_name, '') AS volume_custom_name,
                           v.drive_letter AS volume_drive, pl.id
                    FROM photo_links pl
                    LEFT JOIN volumes v ON pl.volume_serial COLLATE BINARY = v.volume_serial
                    WHERE {pl_where_str}
                    ORDER BY pl.is_primary DESC, pl.id ASC
                    """,
                    pl_filter_params,
                )
                for lk_row in cursor.fetchall():
                    pid = lk_row[0]
                    if pid in photo_id_set and pid not in matched_link_map:
                        matched_link_map[pid] = lk_row

            for p in photos:
                lk = matched_link_map.get(p["id"])
                if lk:
                    p["file_path"] = lk[1]
                    p["directory_path"] = lk[2]
                    p["file_name"] = lk[3]
                    p["volume_serial"] = lk[4] or None
                    if lk[5] is not None:
                        p["file_mtime"] = lk[5]
                    p["paired_raw_path"] = lk[6]
                    p["volume_label"] = lk[7]
                    p["volume_custom_name"] = lk[8]
                    p["volume_drive"] = lk[9]
                    p["matched_link_id"] = lk[10]
        elif photos and not has_link_filter and not unlinked_only:
            # 全体表示・タグ検索等で複数メディアにリンクを持つ写真は、主リンクがオフラインならオンラインの副リンクを優先採用する
            multi_link_photos = [
                p for p in photos
                if int(p.get("duplicate_count") or 1) > 1 and not p.get("is_unlinked")
            ]
            if multi_link_photos:
                from ..scanner import resolve_drive_online_path
                dir_online_memo: Dict[Tuple[str, Optional[str]], bool] = {}

                def _is_dir_online_cached(d_p: Optional[str], v_s: Optional[str]) -> bool:
                    if not d_p:
                        return False
                    key = (d_p, (v_s or "").strip() or None)
                    if key not in dir_online_memo:
                        dir_online_memo[key] = bool(resolve_drive_online_path(d_p, expected_serial=key[1])[1])
                    return dir_online_memo[key]

                offline_primary_map = {
                    p["id"]: p for p in multi_link_photos
                    if not _is_dir_online_cached(p.get("directory_path"), p.get("volume_serial"))
                }
                if offline_primary_map:
                    offline_pids = list(offline_primary_map.keys())
                    resolved_pids = set()
                    for chunk_start in range(0, len(offline_pids), 900):
                        chunk_pids = offline_pids[chunk_start:chunk_start + 900]
                        placeholders = ",".join(["?"] * len(chunk_pids))
                        cursor.execute(
                            f"""
                            SELECT pl.photo_id, pl.file_path, pl.directory_path, pl.file_name,
                                   pl.volume_serial, pl.file_mtime, pl.paired_raw_path,
                                   v.volume_label, COALESCE(v.custom_name, '') AS volume_custom_name,
                                   v.drive_letter AS volume_drive
                            FROM photo_links pl
                            LEFT JOIN volumes v ON pl.volume_serial COLLATE BINARY = v.volume_serial
                            WHERE pl.photo_id IN ({placeholders})
                            ORDER BY pl.is_primary DESC, pl.id ASC
                            """,
                            chunk_pids,
                        )
                        for lk_row in cursor.fetchall():
                            pid = lk_row[0]
                            if pid in resolved_pids:
                                continue
                            if _is_dir_online_cached(lk_row[2], lk_row[4]):
                                resolved_pids.add(pid)
                                p = offline_primary_map[pid]
                                p["file_path"] = lk_row[1]
                                p["directory_path"] = lk_row[2]
                                p["file_name"] = lk_row[3]
                                p["volume_serial"] = lk_row[4] or None
                                if lk_row[5] is not None:
                                    p["file_mtime"] = lk_row[5]
                                p["paired_raw_path"] = lk_row[6]
                                p["volume_label"] = lk_row[7]
                                p["volume_custom_name"] = lk_row[8]
                                p["volume_drive"] = lk_row[9]

        if photos:
            for p in photos:
                p["original_date_taken"] = p.get("original_date_taken")
                p["file_path"] = _strip_vsn_prefix_raw(p.get("file_path"))
                if p.get("is_unlinked"):
                    p["volume_serial"] = None
                    p["volume_label"] = None
                    p["volume_custom_name"] = ""
                    p["volume_drive"] = None
                    p["has_xmp"] = False
                else:
                    p["has_xmp"] = bool(p.get("has_xmp"))

            photo_ids = [p["id"] for p in photos]
            photo_id_set = set(photo_ids)
            tags_map: Dict[int, List[str]] = {}
            tag_details_map: Dict[int, List[Dict[str, Any]]] = {}
            chunk_size = 900

            if len(photo_ids) > 6000:
                cursor.execute("SELECT photo_id, tag, source, confidence FROM photo_tags")
                for pid, tag_val, src_val, conf_val in cursor.fetchall():
                    if pid in photo_id_set:
                        tags_map.setdefault(pid, []).append(tag_val)
                        tag_details_map.setdefault(pid, []).append({
                            "tag": tag_val,
                            "source": src_val or "manual",
                            "confidence": conf_val if conf_val is not None else 1.0,
                        })
            else:
                for i in range(0, len(photo_ids), chunk_size):
                    id_chunk = photo_ids[i:i + chunk_size]
                    cursor.execute(
                        f"SELECT photo_id, tag, source, confidence FROM photo_tags WHERE photo_id IN ({','.join(['?']*len(id_chunk))})",
                        id_chunk
                    )
                    for pid, tag_val, src_val, conf_val in cursor.fetchall():
                        tags_map.setdefault(pid, []).append(tag_val)
                        tag_details_map.setdefault(pid, []).append({
                            "tag": tag_val,
                            "source": src_val or "manual",
                            "confidence": conf_val if conf_val is not None else 1.0,
                        })

            for p in photos:
                pid = p["id"]
                p["tags"] = tags_map.get(pid, [])
                p["tag_details"] = tag_details_map.get(pid, [])

            active_stack_ids = list({p["stack_id"] for p in photos if p.get("stack_id")})
            if active_stack_ids:
                raw_stack_rows: Dict[int, List[Tuple[Any, ...]]] = {}
                for i in range(0, len(active_stack_ids), chunk_size):
                    sid_chunk = active_stack_ids[i:i + chunk_size]
                    cursor.execute(
                        f"""
                        SELECT id, file_name, file_path, directory_path, volume_serial, file_size, file_mtime,
                               width, height, date_taken, subsec_time, exposure_bias, shutter_speed, f_number,
                               is_stack_primary, stack_id, rating, is_raw, raw_format, paired_raw_path,
                               COALESCE(rotation, 0), COALESCE(fine_angle, 0.0),
                               COALESCE(brightness, 0), COALESCE(contrast, 0), COALESCE(saturation, 0),
                               crop_x, crop_y, crop_w, crop_h, burst_seq
                        FROM photos
                        WHERE stack_id IN ({','.join(['?']*len(sid_chunk))}) AND IFNULL(is_unlinked, 0) = 0
                          AND NOT (COALESCE(is_raw, 0) = 1 AND paired_raw_path IS NOT NULL AND paired_raw_path != '')
                        ORDER BY date_taken ASC, COALESCE(subsec_time, '') ASC, COALESCE(burst_seq, 0) ASC, file_name ASC, id ASC
                        """,
                        sid_chunk,
                    )
                    for r in cursor.fetchall():
                        raw_stack_rows.setdefault(r[15], []).append(r)

                stack_map: Dict[int, List[Dict[str, Any]]] = {}
                for sid, s_rows in raw_stack_rows.items():
                    has_subsec = any(r[10] for r in s_rows)
                    has_burst_seq = any((r[29] is not None and int(r[29]) > 0) for r in s_rows)
                    has_raw_fmt = any(r[18] for r in s_rows)
                    has_paired = any(r[19] for r in s_rows)
                    has_rot = any(r[20] for r in s_rows)
                    has_tone = any((r[21] or r[22] or r[23] or r[24]) for r in s_rows)
                    has_crop = any(r[27] is not None for r in s_rows)

                    slim_list: List[Dict[str, Any]] = []
                    for r in s_rows:
                        sp: Dict[str, Any] = {
                            "id": r[0],
                            "file_name": r[1],
                            "file_path": _strip_vsn_prefix_raw(r[2]),
                            "directory_path": r[3],
                            "volume_serial": r[4],
                            "file_size": r[5],
                            "file_mtime": r[6],
                            "width": r[7],
                            "height": r[8],
                            "date_taken": r[9],
                            "exposure_bias": r[11],
                            "shutter_speed": r[12],
                            "f_number": r[13],
                            "is_stack_primary": r[14],
                            "stack_id": r[15],
                            "rating": r[16],
                            "is_raw": r[17],
                        }
                        if has_subsec:
                            sp["subsec_time"] = r[10]
                        if has_burst_seq:
                            sp["burst_seq"] = r[29]
                        if has_raw_fmt:
                            sp["raw_format"] = r[18]
                        if has_paired:
                            sp["paired_raw_path"] = r[19]
                        if has_rot:
                            sp["rotation"] = r[20]
                        if has_tone:
                            sp["fine_angle"] = r[21]
                            sp["brightness"] = r[22]
                            sp["contrast"] = r[23]
                            sp["saturation"] = r[24]
                        if has_crop:
                            sp["crop_x"] = r[25]
                            sp["crop_y"] = r[26]
                            sp["crop_w"] = r[27]
                            sp["crop_h"] = r[28]
                        slim_list.append(sp)
                    stack_map[sid] = slim_list

                for p in photos:
                    sid = p.get("stack_id")
                    if sid and sid in stack_map:
                        p["stack_count"] = len(stack_map[sid])
                        p["stack_photos"] = stack_map[sid]
                    else:
                        p["stack_count"] = 1
                        p["stack_photos"] = []
            else:
                for p in photos:
                    p["stack_count"] = 1
                    p["stack_photos"] = []

        return photos


def _sync_stack_primary_by_rating(cursor, stack_ids: List[int]) -> None:
    """
    指定された stack_id 群について、メンバーの評価（優=2 > 良=1 > 可=0 > 棄=-1）に基づき
    代表写真（is_stack_primary = 1）を自動再選出する。
    同評価の場合はブラケットなら ±0.0 EV に最も近いコマ、連写・重複なら先頭コマを代表とする。
    """
    unique_sids = list({int(sid) for sid in stack_ids if sid is not None})
    for sid in unique_sids:
        cursor.execute(
            """
            SELECT id, file_name, rating, exposure_bias, stack_type, is_raw, paired_raw_path
            FROM photos
            WHERE stack_id = ? AND IFNULL(is_unlinked, 0) = 0
            ORDER BY date_taken ASC, COALESCE(subsec_time, '') ASC, COALESCE(burst_seq, 0) ASC, file_name ASC, id ASC
            """,
            (sid,),
        )
        members = [dict(r) for r in cursor.fetchall()]
        if not members:
            continue
        candidates = [
            m for m in members
            if not (m.get("is_raw") and m.get("paired_raw_path"))
        ] or members
        stack_type = candidates[0].get("stack_type") or ""
        if stack_type == "bracket":
            best = min(
                enumerate(candidates),
                key=lambda kv: (
                    -int(kv[1].get("rating") or 0),
                    1 if str(kv[1].get("file_name") or "").lower().startswith("thmod_") else 0,
                    abs(float(kv[1].get("exposure_bias") or 0.0)),
                    kv[0],
                ),
            )[1]
        else:
            best = max(
                enumerate(candidates),
                key=lambda kv: (
                    int(kv[1].get("rating") or 0),
                    0 if str(kv[1].get("file_name") or "").lower().startswith("thmod_") else 1,
                    -kv[0],
                ),
            )[1]
        new_pri_id = best["id"]
        cursor.execute(
            """
            UPDATE photos
            SET stack_id = ?,
                is_stack_primary = CASE WHEN id = ? THEN 1 ELSE 0 END
            WHERE stack_id = ?
            """,
            (new_pri_id, new_pri_id, sid),
        )


def batch_update_rating(photo_ids: List[int], rating: int) -> int:
    """複数の写真の評価を一括更新する（-1:棄, 0:可, 1:良, 2:優）"""
    if not photo_ids:
        return 0
    with get_connection() as conn:
        cursor = conn.cursor()
        updated = 0
        affected_stack_ids = []
        chunk_size = 500
        for i in range(0, len(photo_ids), chunk_size):
            chunk = photo_ids[i:i + chunk_size]
            placeholders = ",".join(["?"] * len(chunk))
            cursor.execute(
                f"SELECT DISTINCT stack_id FROM photos WHERE id IN ({placeholders}) AND stack_id IS NOT NULL",
                chunk,
            )
            affected_stack_ids.extend(r["stack_id"] for r in cursor.fetchall() if r["stack_id"] is not None)
            cursor.execute(
                f"UPDATE photos SET rating = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({placeholders})",
                [rating] + chunk,
            )
            updated += cursor.rowcount
        if affected_stack_ids:
            _sync_stack_primary_by_rating(cursor, affected_stack_ids)
        conn.commit()
        return updated


def get_total_photos_count() -> int:
    """ライブラリに登録されている全写真の物理総数を返す"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT COUNT(*) as count FROM photos "
            "WHERE NOT (COALESCE(is_raw, 0) = 1 AND paired_raw_path IS NOT NULL AND paired_raw_path != '')"
        )
        row = cursor.fetchone()
        return row["count"] if row else 0


def _supplement_online_link_for_single_photo(cursor, d: Dict[str, Any]) -> None:
    """代表パスがオフラインの場合に photo_links からオンラインの実在リンクを検索して補完する"""
    if not d or d.get("is_unlinked"):
        return
    from ..scanner import resolve_portable_path
    fp = d.get("file_path")
    vsn = (d.get("volume_serial") or "").strip() or None
    if fp:
        _, primary_exists = resolve_portable_path(fp, expected_serial=vsn)
        if primary_exists:
            return
    pid = d.get("id")
    if not pid:
        return
    cursor.execute(
        """
        SELECT pl.file_path, pl.directory_path, pl.file_name,
               pl.volume_serial, pl.file_mtime, pl.paired_raw_path,
               v.volume_label, COALESCE(v.custom_name, '') AS volume_custom_name,
               v.drive_letter AS volume_drive
        FROM photo_links pl
        LEFT JOIN volumes v ON pl.volume_serial = v.volume_serial
        WHERE pl.photo_id = ?
        ORDER BY pl.is_primary DESC, pl.id ASC
        """,
        (pid,),
    )
    for lk in cursor.fetchall():
        lk_fp = _strip_vsn_prefix_raw(lk[0])
        lk_vsn = (lk[3] or "").strip() or None
        if not lk_fp:
            continue
        _, lk_exists = resolve_portable_path(lk_fp, expected_serial=lk_vsn)
        if lk_exists:
            d["file_path"] = lk_fp
            if "directory_path" in d and lk[1]:
                d["directory_path"] = _strip_vsn_prefix_raw(lk[1])
            if lk[2]:
                d["file_name"] = lk[2]
            d["volume_serial"] = lk_vsn
            if lk[4] is not None:
                d["file_mtime"] = lk[4]
            d["paired_raw_path"] = _strip_vsn_prefix_raw(lk[5]) if lk[5] else None
            if "volume_label" in d:
                d["volume_label"] = lk[6]
                d["volume_custom_name"] = lk[7]
                d["volume_drive"] = lk[8]
            return


def get_photo_by_id(photo_id: int) -> Optional[Dict[str, Any]]:
    """IDで単一の写真情報を取得する（タグ一覧＋スタックメンバー＋ボリューム情報付き）"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT p.*,
                   v.volume_label,
                   COALESCE(v.custom_name, '') AS volume_custom_name,
                   v.drive_letter AS volume_drive
            FROM photos p
            LEFT JOIN volumes v ON p.volume_serial = v.volume_serial AND COALESCE(p.is_unlinked, 0) = 0
            WHERE p.id = ?
            """,
            (photo_id,),
        )
        row = cursor.fetchone()
        if not row:
            return None
        photo = dict(row)
        photo["file_path"] = _strip_vsn_prefix_raw(photo.get("file_path"))
        photo["original_date_taken"] = row["original_date_taken"] if "original_date_taken" in row.keys() else None
        if photo.get("is_unlinked"):
            photo["volume_serial"] = None
            photo["volume_label"] = None
            photo["volume_custom_name"] = ""
            photo["volume_drive"] = None
            photo["has_xmp"] = False
        else:
            _supplement_online_link_for_single_photo(cursor, photo)
            from ..scanner import resolve_portable_path
            _, is_online_single = resolve_portable_path(
                photo.get("file_path") or "",
                expected_serial=photo.get("volume_serial"),
            )
            if is_online_single:
                photo["has_xmp"] = _has_xmp_sidecar_fast(
                    photo.get("file_path"),
                    photo.get("paired_raw_path"),
                    volume_serial=photo.get("volume_serial"),
                )
            else:
                photo["has_xmp"] = bool(photo.get("has_xmp"))
        cursor.execute("SELECT tag, source, confidence FROM photo_tags WHERE photo_id = ? ORDER BY tag ASC", (photo_id,))
        tag_rows = cursor.fetchall()
        photo["tags"] = [r["tag"] for r in tag_rows]
        photo["tag_details"] = [
            {
                "tag": r["tag"],
                "source": r["source"] or "manual",
                "confidence": r["confidence"] if r["confidence"] is not None else 1.0,
            }
            for r in tag_rows
        ]

        # スタックメンバー情報の取得
        if photo.get("stack_id"):
            cursor.execute(
                """
                SELECT id, file_name, file_path, directory_path, file_size, width, height,
                       date_taken, subsec_time, burst_seq, exposure_bias, shutter_speed, f_number, camera_model,
                       is_stack_primary, stack_id, stack_type, rating, is_raw, raw_format, paired_raw_path,
                       COALESCE(rotation, 0) AS rotation, COALESCE(fine_angle, 0.0) AS fine_angle,
                       COALESCE(brightness, 0) AS brightness, COALESCE(contrast, 0) AS contrast, COALESCE(saturation, 0) AS saturation,
                       crop_x, crop_y, crop_w, crop_h, content_key, iso, focal_length
                FROM photos
                WHERE stack_id = ? AND IFNULL(is_unlinked, 0) = 0
                  AND NOT (COALESCE(is_raw, 0) = 1 AND paired_raw_path IS NOT NULL AND paired_raw_path != '')
                ORDER BY date_taken ASC, COALESCE(subsec_time, '') ASC, COALESCE(burst_seq, 0) ASC, file_name ASC, id ASC
                """,
                (photo["stack_id"],)
            )
            sp_list = []
            for r in cursor.fetchall():
                sp = dict(r)
                sp["file_path"] = _strip_vsn_prefix_raw(sp.get("file_path"))
                sp_list.append(sp)
            photo["stack_photos"] = sp_list
            photo["stack_count"] = len(photo["stack_photos"])
        else:
            photo["stack_photos"] = []
            photo["stack_count"] = 1

        # 重複写真（他フォルダコピー含む）情報の取得
        from .duplicates import get_duplicates_for_photo
        dups = get_duplicates_for_photo(photo_id)
        photo["duplicates"] = dups
        photo["duplicate_count"] = len(dups) if dups else 1

        return photo


def get_duplicate_photos_count() -> int:
    """ライブラリ全体で重複（複数フォルダ・複数メディアにリンクが存在する）写真の総数を返す"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT COUNT(*) as count
            FROM photos
            WHERE IFNULL(is_unlinked, 0) = 0
              AND COALESCE(link_count, 1) > 1
            """
        )
        row = cursor.fetchone()
        return row["count"] if row else 0


def update_rating(photo_id: int, rating: int) -> bool:
    """評価を更新する（-1:棄, 0:可, 1:良, 2:優）。スタック所属時は評価優先で代表写真を自動再選出、RAW+JPEGペア相手も同時更新する。"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT stack_id, file_path, paired_raw_path FROM photos WHERE id = ?", (photo_id,))
        row = cursor.fetchone()
        stack_id = row["stack_id"] if row else None
        target_ids = [int(photo_id)]
        if row:
            fp = row["file_path"]
            prp = row["paired_raw_path"]
            if prp:
                cursor.execute("SELECT id FROM photos WHERE file_path = ? AND id != ?", (prp, photo_id))
                target_ids.extend(int(r["id"]) for r in cursor.fetchall())
            if fp:
                cursor.execute("SELECT id FROM photos WHERE paired_raw_path = ? AND id != ?", (fp, photo_id))
                target_ids.extend(int(r["id"]) for r in cursor.fetchall())
        uniq_ids = list(dict.fromkeys(target_ids))
        ph = ",".join("?" for _ in uniq_ids)
        cursor.execute(
            f"UPDATE photos SET rating = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN ({ph})",
            [rating] + uniq_ids,
        )
        changed = cursor.rowcount > 0
        if stack_id is not None:
            _sync_stack_primary_by_rating(cursor, [stack_id])
        conn.commit()
        return changed


def _parse_photo_datetime(dt_str: Optional[str]) -> Optional[datetime]:
    """写真の撮影日時文字列を datetime オブジェクトにパースする"""
    if not dt_str:
        return None
    s = str(dt_str).strip()
    if not s:
        return None
    for fmt in (
        "%Y-%m-%d %H:%M:%S",
        "%Y:%m:%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y:%m:%d %H:%M",
        "%Y-%m-%d",
        "%Y:%m:%d",
    ):
        try:
            return datetime.strptime(s[:19] if len(s) >= 19 else s, fmt)
        except (ValueError, TypeError):
            continue
    return None


def batch_shift_photo_dates(
    photo_ids: List[int],
    offset_seconds: int = 0,
    reset: bool = False,
) -> Dict[str, Any]:
    """
    複数写真の撮影日時（date_taken）を指定秒数だけ一括シフト、または初期撮影日時（original_date_taken）へ非破壊リセットする。
    初回シフト時はシフト前の date_taken を original_date_taken カラムに退避・保持する。
    """
    if not photo_ids:
        return {"updated_count": 0, "photos": []}

    unique_ids = list(dict.fromkeys(int(pid) for pid in photo_ids if pid is not None))
    if not unique_ids:
        return {"updated_count": 0, "photos": []}

    updated_photos: List[Dict[str, Any]] = []
    chunk_size = 500

    with get_connection() as conn:
        cursor = conn.cursor()

        if reset:
            target_rows = []
            for i in range(0, len(unique_ids), chunk_size):
                chunk = unique_ids[i:i + chunk_size]
                placeholders = ",".join(["?"] * len(chunk))
                cursor.execute(
                    f"""
                    SELECT id, date_taken, year_month, original_date_taken
                    FROM photos
                    WHERE id IN ({placeholders})
                      AND original_date_taken IS NOT NULL
                      AND original_date_taken != ''
                    """,
                    chunk,
                )
                target_rows.extend(cursor.fetchall())

            if target_rows:
                for i in range(0, len(unique_ids), chunk_size):
                    chunk = unique_ids[i:i + chunk_size]
                    placeholders = ",".join(["?"] * len(chunk))
                    cursor.execute(
                        f"""
                        UPDATE photos
                        SET date_taken = original_date_taken,
                            year_month = substr(replace(original_date_taken, ':', '-'), 1, 7),
                            original_date_taken = NULL,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id IN ({placeholders})
                          AND original_date_taken IS NOT NULL
                          AND original_date_taken != ''
                        """,
                        chunk,
                    )
                conn.commit()

                for r in target_rows:
                    orig_dt = str(r["original_date_taken"])
                    restored_ym = orig_dt.replace(":", "-")[:7] if len(orig_dt) >= 7 else None
                    updated_photos.append({
                        "id": r["id"],
                        "date_taken": orig_dt,
                        "year_month": restored_ym,
                        "original_date_taken": None,
                    })

            invalidate_fast_cache()
            return {
                "updated_count": len(updated_photos),
                "photos": updated_photos,
            }

        # reset=False の場合
        rows = []
        for i in range(0, len(unique_ids), chunk_size):
            chunk = unique_ids[i:i + chunk_size]
            placeholders = ",".join(["?"] * len(chunk))
            cursor.execute(
                f"""
                SELECT id, date_taken, year_month, original_date_taken
                FROM photos
                WHERE id IN ({placeholders})
                """,
                chunk,
            )
            rows.extend(cursor.fetchall())

        if int(offset_seconds or 0) == 0:
            current_list = [
                {
                    "id": r["id"],
                    "date_taken": r["date_taken"],
                    "year_month": r["year_month"],
                    "original_date_taken": r["original_date_taken"],
                }
                for r in rows
            ]
            return {"updated_count": 0, "photos": current_list}

        delta = timedelta(seconds=int(offset_seconds))
        update_params: List[Tuple[str, str, str, int]] = []

        for r in rows:
            pid = r["id"]
            cur_dt_str = r["date_taken"]
            orig_dt_str = r["original_date_taken"]
            if not cur_dt_str:
                continue
            dt = _parse_photo_datetime(cur_dt_str)
            if dt is None:
                continue

            saved_orig = (
                str(orig_dt_str)
                if (orig_dt_str is not None and str(orig_dt_str).strip() != "")
                else str(cur_dt_str)
            )
            shifted = dt + delta
            new_dt = shifted.strftime("%Y-%m-%d %H:%M:%S")
            new_ym = shifted.strftime("%Y-%m")

            update_params.append((new_dt, new_ym, saved_orig, pid))
            updated_photos.append({
                "id": pid,
                "date_taken": new_dt,
                "year_month": new_ym,
                "original_date_taken": saved_orig,
            })

        if update_params:
            cursor.executemany(
                """
                UPDATE photos
                SET date_taken = ?,
                    year_month = ?,
                    original_date_taken = ?,
                    meta_dirty = 1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                update_params,
            )
            conn.commit()

    invalidate_fast_cache()
    return {
        "updated_count": len(updated_photos),
        "photos": updated_photos,
    }


def update_photo_adjustments(
    photo_id: int,
    rotation: int = 0,
    fine_angle: float = 0.0,
    crop_x: Optional[float] = None,
    crop_y: Optional[float] = None,
    crop_w: Optional[float] = None,
    crop_h: Optional[float] = None,
    crop_aspect: Optional[str] = None,
    brightness: int = 0,
    contrast: int = 0,
    saturation: int = 0,
) -> bool:
    """写真の回転角度・水平傾き補正・トリミング範囲・トーン微調整を非破壊更新する（元画像は触らない）"""
    norm_rotation = (int(rotation) % 360 + 360) % 360
    clamped_angle = round(max(-45.0, min(45.0, float(fine_angle or 0.0))), 2)
    clamped_b = max(-100, min(100, int(brightness or 0)))
    clamped_c = max(-100, min(100, int(contrast or 0)))
    clamped_s = max(-100, min(100, int(saturation or 0)))
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            UPDATE photos
            SET rotation = ?,
                fine_angle = ?,
                crop_x = ?,
                crop_y = ?,
                crop_w = ?,
                crop_h = ?,
                crop_aspect = ?,
                brightness = ?,
                contrast = ?,
                saturation = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (
                norm_rotation,
                clamped_angle,
                crop_x,
                crop_y,
                crop_w,
                crop_h,
                crop_aspect,
                clamped_b,
                clamped_c,
                clamped_s,
                photo_id,
            ),
        )
        conn.commit()
        updated = cursor.rowcount > 0
    if updated:
        invalidate_fast_cache()
    return updated


def batch_update_photo_tone(
    photo_ids: List[int],
    brightness: int = 0,
    contrast: int = 0,
    saturation: int = 0,
) -> int:
    """複数写真のトーン微調整（明るさ・コントラスト・彩度）のみを一括更新する（回転・傾き・クロップは維持）"""
    if not photo_ids:
        return 0
    clamped_b = max(-100, min(100, int(brightness or 0)))
    clamped_c = max(-100, min(100, int(contrast or 0)))
    clamped_s = max(-100, min(100, int(saturation or 0)))
    with get_connection() as conn:
        cursor = conn.cursor()
        updated = 0
        chunk_size = 500
        for i in range(0, len(photo_ids), chunk_size):
            chunk = photo_ids[i:i + chunk_size]
            placeholders = ",".join("?" for _ in chunk)
            sql = f"""
                UPDATE photos
                SET brightness = ?,
                    contrast = ?,
                    saturation = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id IN ({placeholders})
            """
            cursor.execute(sql, [clamped_b, clamped_c, clamped_s] + chunk)
            updated += cursor.rowcount
        conn.commit()
    if updated > 0:
        invalidate_fast_cache()
    return updated


def rotate_photo(photo_id: int, delta_degrees: int = 90) -> Dict[str, Any]:
    """写真の回転角度を90度単位で加算・更新する（例: 0 -> 90 -> 180 -> 270 -> 0）"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT rotation FROM photos WHERE id = ?", (photo_id,))
        row = cursor.fetchone()
        if not row:
            return {"success": False, "rotation": 0}
        current_rotation = row["rotation"] or 0
        new_rotation = ((current_rotation + delta_degrees) % 360 + 360) % 360
        cursor.execute(
            "UPDATE photos SET rotation = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (new_rotation, photo_id),
        )
        conn.commit()
    invalidate_fast_cache()
    return {"success": True, "photo_id": photo_id, "rotation": new_rotation}


def reset_photo_adjustments(photo_id: int) -> bool:
    """写真の回転・水平傾き補正・トリミング・トーン微調整を初期状態へリセットする"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            UPDATE photos
            SET rotation = 0,
                fine_angle = 0.0,
                crop_x = NULL,
                crop_y = NULL,
                crop_w = NULL,
                crop_h = NULL,
                crop_aspect = NULL,
                brightness = 0,
                contrast = 0,
                saturation = 0,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (photo_id,),
        )
        conn.commit()
        updated = cursor.rowcount > 0
    if updated:
        invalidate_fast_cache()
    return updated


def batch_reset_photo_adjustments(photo_ids: List[int]) -> int:
    """複数写真の回転・水平傾き補正・トリミング・トーン微調整を一括で初期状態へリセットする"""
    if not photo_ids:
        return 0
    with get_connection() as conn:
        cursor = conn.cursor()
        updated = 0
        chunk_size = 500
        for i in range(0, len(photo_ids), chunk_size):
            chunk = photo_ids[i:i + chunk_size]
            placeholders = ",".join("?" for _ in chunk)
            sql = f"""
                UPDATE photos
                SET rotation = 0,
                    fine_angle = 0.0,
                    crop_x = NULL,
                    crop_y = NULL,
                    crop_w = NULL,
                    crop_h = NULL,
                    crop_aspect = NULL,
                    brightness = 0,
                    contrast = 0,
                    saturation = 0,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id IN ({placeholders})
            """
            cursor.execute(sql, chunk)
            updated += cursor.rowcount
        conn.commit()
        return updated


def batch_rotate_photos(photo_ids: List[int], delta_degrees: int = 90) -> int:
    """複数の写真の回転角度を一括で加算・更新する"""
    if not photo_ids:
        return 0
    with get_connection() as conn:
        cursor = conn.cursor()
        updated = 0
        chunk_size = 500
        for i in range(0, len(photo_ids), chunk_size):
            chunk = photo_ids[i:i + chunk_size]
            placeholders = ",".join("?" for _ in chunk)
            sql = f"""
                UPDATE photos
                SET rotation = (((COALESCE(rotation, 0) + ?) % 360) + 360) % 360,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id IN ({placeholders})
            """
            cursor.execute(sql, [delta_degrees] + chunk)
            updated += cursor.rowcount
        conn.commit()
        return updated


def update_photo_gps(photo_id: int, latitude: float, longitude: float, source: str = "copied") -> bool:
    """写真のGPS位置情報を更新する（元ファイルのEXIFは触らない）"""
    from server.geocoder import reverse_geocode
    with get_connection() as conn:
        loc = reverse_geocode(latitude, longitude, db_conn=conn)
        cursor = conn.cursor()
        cursor.execute(
            """UPDATE photos
               SET latitude = ?, longitude = ?, gps_source = ?,
                   country = ?, state = ?, city = ?,
                   meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
               WHERE id = ?""",
            (latitude, longitude, source, loc.get("country"), loc.get("state"), loc.get("city"), photo_id),
        )
        conn.commit()
        updated = cursor.rowcount > 0
    if updated:
        invalidate_fast_cache()
    return updated


def find_nearby_gps_photos(date_taken: str, minutes: int = 60, exclude_id: Optional[int] = None) -> Dict[str, Any]:
    """
    指定した撮影日時の ±N分 以内で GPS 情報を持つ写真を検索する。
    直前（before）と直後（after）の候補を分離し、地名情報（country, state, city）も含めて返す。
    """
    with get_connection() as conn:
        cursor = conn.cursor()

        # 日時文字列をパースし、BETWEEN によるインデックス範囲検索（idx_photos_gps_date）を試行
        dt = None
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M"):
            try:
                dt = datetime.strptime(str(date_taken).strip(), fmt)
                break
            except (ValueError, TypeError) as e:
                logger.debug(f"GPS近傍検索: 日時パース試行失敗 ({fmt}): {e}")

        if dt is not None:
            min_dt = (dt - timedelta(minutes=minutes)).strftime("%Y-%m-%d %H:%M:%S")
            max_dt = (dt + timedelta(minutes=minutes)).strftime("%Y-%m-%d %H:%M:%S")
            query = """
                SELECT id, file_name, date_taken, camera_model, latitude, longitude, gps_source,
                       country, state, city,
                       CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL) AS time_diff_signed,
                       ABS(CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL)) AS time_diff_min
                FROM photos
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND date_taken BETWEEN ? AND ?
            """
            params: List[Any] = [date_taken, date_taken, min_dt, max_dt]
        else:
            # 日時パース失敗時は従来の julianday クエリに安全にフォールバック
            logger.warning(f"GPS近傍検索: 日時パース失敗のため従来のjulianday走査へフォールバックします: {date_taken}")
            query = """
                SELECT id, file_name, date_taken, camera_model, latitude, longitude, gps_source,
                       country, state, city,
                       CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL) AS time_diff_signed,
                       ABS(CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL)) AS time_diff_min
                FROM photos
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND ABS(CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL)) <= ?
            """
            params = [date_taken, date_taken, date_taken, minutes]

        if exclude_id is not None:
            query += " AND id != ?"
            params.append(exclude_id)
        query += " ORDER BY time_diff_min ASC LIMIT 30"
        cursor.execute(query, params)
        all_candidates = [dict(row) for row in cursor.fetchall()]

        # 直前 (time_diff_signed <= 0) と 直後 (time_diff_signed > 0) の最近傍を抽出
        before_candidate = None
        after_candidate = None

        for c in all_candidates:
            diff = c.get("time_diff_signed", 0)
            if diff <= 0:
                if before_candidate is None:
                    before_candidate = c
            else:
                if after_candidate is None:
                    after_candidate = c
            if before_candidate and after_candidate:
                break

        return {
            "candidates": all_candidates,
            "before": before_candidate,
            "after": after_candidate,
        }


def batch_infer_gps(
    photo_ids: Optional[List[int]] = None,
    folder: Optional[str] = None,
    max_minutes: int = 60
) -> Dict[str, Any]:
    """
    GPS情報のない写真に対して、撮影時刻が ±max_minutes 以内で最も近い写真のGPSを準用する。
    gps_source = 'inferred' として記録。
    N+1 を解消し、対象期間のGPS付き写真を一括取得後にメモリ上二分探索して executemany で一括更新する。
    """
    with get_connection() as conn:
        cursor = conn.cursor()

        # 対象写真の抽出（GPS未設定かつ撮影日時が存在するもの）
        if photo_ids:
            target_photos = []
            chunk_size = 500
            for i in range(0, len(photo_ids), chunk_size):
                chunk = photo_ids[i:i + chunk_size]
                placeholders = ",".join(["?"] * len(chunk))
                cursor.execute(
                    f"""
                    SELECT id, date_taken
                    FROM photos
                    WHERE id IN ({placeholders})
                      AND latitude IS NULL
                      AND date_taken IS NOT NULL AND date_taken != ''
                    """,
                    chunk
                )
                target_photos.extend(cursor.fetchall())
        elif folder:
            dir_sql, dir_params = _directory_filter_sql(folder, recursive=True, column_name="directory_path")
            cursor.execute(
                f"""
                SELECT id, date_taken
                FROM photos
                WHERE {dir_sql}
                  AND latitude IS NULL
                  AND date_taken IS NOT NULL AND date_taken != ''
                """,
                dir_params
            )
            target_photos = cursor.fetchall()
        else:
            return {"inferred_count": 0, "skipped_count": 0, "total_target": 0}

        total_target = len(target_photos)
        if total_target == 0:
            return {"inferred_count": 0, "skipped_count": 0, "total_target": 0}

        # ターゲット写真の日時パース
        parsed_targets: List[Tuple[int, datetime, str]] = []
        unparsed_targets: List[Tuple[int, str]] = []

        for p in target_photos:
            pid = p["id"]
            date_taken = p["date_taken"]
            dt = None
            for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M"):
                try:
                    dt = datetime.strptime(str(date_taken).strip(), fmt)
                    break
                except (ValueError, TypeError) as e:
                    logger.debug(f"GPS一括推定: ターゲット日時パース試行失敗 ({fmt}): {e}")

            if dt is not None:
                parsed_targets.append((pid, dt, date_taken))
            else:
                unparsed_targets.append((pid, date_taken))

        update_params = []

        # パース成功したターゲットの写真について一括範囲検索
        if parsed_targets:
            min_dt_target = min(item[1] for item in parsed_targets)
            max_dt_target = max(item[1] for item in parsed_targets)

            overall_min = (min_dt_target - timedelta(minutes=max_minutes)).strftime("%Y-%m-%d %H:%M:%S")
            overall_max = (max_dt_target + timedelta(minutes=max_minutes)).strftime("%Y-%m-%d %H:%M:%S")

            cursor.execute(
                """
                SELECT id, latitude, longitude, country, state, city, date_taken
                FROM photos
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND date_taken BETWEEN ? AND ?
                ORDER BY date_taken ASC
                """,
                (overall_min, overall_max)
            )
            gps_rows = cursor.fetchall()

            # GPS候補写真の日時パース
            gps_candidates: List[Tuple[datetime, Any]] = []
            for row in gps_rows:
                raw_dt = row["date_taken"]
                c_dt = None
                for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M"):
                    try:
                        c_dt = datetime.strptime(str(raw_dt).strip(), fmt)
                        break
                    except (ValueError, TypeError) as e:
                        logger.debug(f"GPS一括推定: 候補日時パース試行失敗 ({fmt}): {e}")
                if c_dt is not None:
                    gps_candidates.append((c_dt, row))

            gps_candidates.sort(key=lambda x: x[0])
            gps_times = [c[0] for c in gps_candidates]

            for pid, dt, date_taken in parsed_targets:
                if not gps_times:
                    continue

                idx = bisect.bisect_left(gps_times, dt)
                best_diff = None
                best_candidate = None

                # 直前 (idx - 1)
                if idx > 0:
                    diff_before = abs((gps_times[idx - 1] - dt).total_seconds()) / 60.0
                    if diff_before <= max_minutes:
                        best_diff = diff_before
                        best_candidate = gps_candidates[idx - 1][1]

                # 直後 (idx)
                if idx < len(gps_times):
                    diff_after = abs((gps_times[idx] - dt).total_seconds()) / 60.0
                    if diff_after <= max_minutes:
                        # 直前・直後で等しい場合は直後を採用（SQLite julianday の評価順と合致）
                        if best_diff is None or diff_after <= best_diff:
                            best_diff = diff_after
                            best_candidate = gps_candidates[idx][1]

                if best_candidate and best_candidate["latitude"] is not None:
                    update_params.append((
                        best_candidate["latitude"],
                        best_candidate["longitude"],
                        best_candidate["country"],
                        best_candidate["state"],
                        best_candidate["city"],
                        pid
                    ))

        # パース失敗した珍しいターゲットがあれば個別にフォールバック
        for pid, date_taken in unparsed_targets:
            cursor.execute(
                """
                SELECT latitude, longitude, country, state, city,
                       ABS(CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL)) AS time_diff_min
                FROM photos
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND ABS(CAST((julianday(date_taken) - julianday(?)) * 24 * 60 AS REAL)) <= ?
                ORDER BY time_diff_min ASC
                LIMIT 1
                """,
                (date_taken, date_taken, max_minutes)
            )
            nearest = cursor.fetchone()
            if nearest and nearest["latitude"] is not None:
                update_params.append((
                    nearest["latitude"],
                    nearest["longitude"],
                    nearest["country"],
                    nearest["state"],
                    nearest["city"],
                    pid
                ))

        if update_params:
            cursor.executemany(
                """
                UPDATE photos
                SET latitude = ?, longitude = ?, gps_source = 'inferred',
                    country = ?, state = ?, city = ?,
                    meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                update_params
            )

        conn.commit()
        inferred_count = len(update_params)
        return {
            "inferred_count": inferred_count,
            "skipped_count": total_target - inferred_count,
            "total_target": total_target,
        }


def clear_inferred_gps(
    photo_ids: Optional[List[int]] = None,
    folder: Optional[str] = None
) -> int:
    """
    準用（gps_source = 'inferred'）された写真のGPSおよび地名をリセットする。
    """
    with get_connection() as conn:
        cursor = conn.cursor()
        updated = 0
        if photo_ids:
            chunk_size = 500
            for i in range(0, len(photo_ids), chunk_size):
                chunk = photo_ids[i:i + chunk_size]
                placeholders = ",".join(["?"] * len(chunk))
                cursor.execute(
                    f"""
                    UPDATE photos
                    SET latitude = NULL, longitude = NULL, gps_source = NULL,
                        country = NULL, state = NULL, city = NULL,
                        meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
                    WHERE id IN ({placeholders}) AND gps_source = 'inferred'
                    """,
                    chunk
                )
                updated += cursor.rowcount
        elif folder:
            dir_sql, dir_params = _directory_filter_sql(folder, recursive=True, column_name="directory_path")
            cursor.execute(
                f"""
                UPDATE photos
                SET latitude = NULL, longitude = NULL, gps_source = NULL,
                    country = NULL, state = NULL, city = NULL,
                    meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
                WHERE {dir_sql} AND gps_source = 'inferred'
                """,
                dir_params
            )
            updated = cursor.rowcount
        else:
            return 0

        conn.commit()
        return updated


def clear_photo_gps(
    photo_ids: Optional[List[int]] = None,
    folder: Optional[str] = None
) -> int:
    """
    指定写真（またはフォルダ内写真）のSQLite上のジオタグ情報（緯度・経度・ソース・国・県・市）をリセットする。
    gps_sourceの種類を問わずクリアする。
    """
    with get_connection() as conn:
        cursor = conn.cursor()
        updated = 0
        if photo_ids:
            chunk_size = 500
            for i in range(0, len(photo_ids), chunk_size):
                chunk = photo_ids[i:i + chunk_size]
                placeholders = ",".join(["?"] * len(chunk))
                cursor.execute(
                    f"""
                    UPDATE photos
                    SET latitude = NULL, longitude = NULL, gps_source = NULL,
                        country = NULL, state = NULL, city = NULL,
                        meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
                    WHERE id IN ({placeholders})
                    """,
                    chunk
                )
                updated += cursor.rowcount
        elif folder:
            dir_sql, dir_params = _directory_filter_sql(folder, recursive=True, column_name="directory_path")
            cursor.execute(
                f"""
                UPDATE photos
                SET latitude = NULL, longitude = NULL, gps_source = NULL,
                    country = NULL, state = NULL, city = NULL,
                    meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
                WHERE {dir_sql}
                """,
                dir_params
            )
            updated = cursor.rowcount
        else:
            return 0

        conn.commit()
        return updated


def cleanup_invalid_zero_gps() -> int:
    """
    緯度経度が (0.0, 0.0) 付近の無効なGPSエラー（未測位/Null Island）データをSQLite上でリセットする。
    """
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            UPDATE photos
            SET latitude = NULL, longitude = NULL, gps_source = NULL,
                country = NULL, state = NULL, city = NULL,
                meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL
              AND ABS(latitude) < 0.0001 AND ABS(longitude) < 0.0001
            """
        )
        conn.commit()
        return cursor.rowcount


def batch_copy_gps(source_photo_id: int, target_photo_ids: List[int]) -> int:
    """指定した写真のGPSを複数の写真に一括コピーする"""
    from server.geocoder import reverse_geocode
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT latitude, longitude FROM photos WHERE id = ?", (source_photo_id,))
        source = cursor.fetchone()
        if not source or source["latitude"] is None or source["longitude"] is None:
            return 0
        lat, lng = source["latitude"], source["longitude"]
        loc = reverse_geocode(lat, lng, db_conn=conn)
        count = 0
        unique_ids = list(dict.fromkeys(target_photo_ids))
        for i in range(0, len(unique_ids), 500):
            chunk = unique_ids[i:i + 500]
            placeholders = ",".join(["?"] * len(chunk))
            cursor.execute(
                f"""UPDATE photos
                   SET latitude = ?, longitude = ?, gps_source = 'copied',
                       country = ?, state = ?, city = ?,
                       meta_dirty = 1, updated_at = CURRENT_TIMESTAMP
                   WHERE id IN ({placeholders})""",
                (lat, lng, loc.get("country"), loc.get("state"), loc.get("city"), *chunk),
            )
            count += cursor.rowcount
        conn.commit()
        return count


def backfill_photo_locations(limit: int = 5000) -> int:
    """
    GPS座標（latitude, longitude）があるが国・県・市（country）が未設定の写真に対して
    逆ジオコーディングを一括実行して地名を補完する。UPDATE を executemany で一括実行。
    """
    from server.geocoder import reverse_geocode
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT id, latitude, longitude
            FROM photos
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL
              AND country IS NULL
            LIMIT ?
            """,
            (limit,)
        )
        rows = cursor.fetchall()
        if not rows:
            return 0

        update_params = []
        for row in rows:
            pid = row["id"]
            lat = row["latitude"]
            lon = row["longitude"]
            loc = reverse_geocode(lat, lon, db_conn=conn)
            update_params.append((loc.get("country"), loc.get("state"), loc.get("city"), pid))

        if update_params:
            cursor.executemany(
                """
                UPDATE photos
                SET country = ?, state = ?, city = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                update_params
            )

        conn.commit()
        return len(update_params)


def backfill_missing_lens_models(
    directory_path: Optional[str] = None,
    recursive: bool = True,
    only_interchangeable_cameras: bool = False,
    limit: int = 30000,
) -> int:
    """
    lens_model が未調査（NULL / '----'）の写真ファイルから、
    Panasonic MakerNote や XMP (aux:Lens) 等のレンズ機種名を高速抽出し、
    レンズ情報が存在しない既調査ファイルには空文字 ('') を記録して次回以降の再オープンを防止する。
    """
    from concurrent.futures import ThreadPoolExecutor
    from server.raw_loader import extract_fallback_lens_model, is_valid_lens_name
    from server.scanner import resolve_portable_path

    where_clauses = [
        "(is_unlinked IS NULL OR is_unlinked = 0)",
        "(lens_model IS NULL OR lens_model = '----')",
    ]
    params: List[Any] = []

    if directory_path:
        dir_sql, dir_params = _directory_filter_sql(directory_path, recursive=recursive, column_name="directory_path")
        where_clauses.append(dir_sql)
        params.extend(dir_params)

    if only_interchangeable_cameras:
        where_clauses.append(
            "("
            "camera_model LIKE 'DC-%' OR camera_model LIKE 'DMC-G%' OR camera_model LIKE 'DMC-GH%' "
            "OR camera_model LIKE 'DMC-GF%' OR camera_model LIKE 'DMC-GX%' OR camera_model LIKE 'DMC-GM%' "
            "OR camera_model LIKE 'LUMIX%' OR camera_model LIKE 'NIKON D%' OR camera_model LIKE 'NIKON Z%' "
            "OR camera_model LIKE 'Canon EOS%' OR camera_model LIKE 'ILCE-%' OR camera_model LIKE 'NEX-%' "
            "OR camera_model LIKE 'sd Quattro%' OR camera_model LIKE 'DP%' OR is_raw = 1"
            ")"
        )

    params.append(limit)
    query = f"""
        SELECT id, file_path, paired_raw_path, volume_serial
        FROM photos
        WHERE {' AND '.join(where_clauses)}
        LIMIT ?
    """

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(query, params)
        rows = [(r["id"], r["file_path"], r["paired_raw_path"], r["volume_serial"]) for r in cursor.fetchall()]

    if not rows:
        return 0

    def _probe_one(item: Tuple[int, str, Optional[str], Optional[str]]) -> Optional[Tuple[str, int, bool]]:
        pid, fpath, paired_raw, vser = item
        try:
            target_path, is_online = resolve_portable_path(fpath, expected_serial=vser)
            if not is_online or not target_path or not target_path.is_file():
                return None
            lens = extract_fallback_lens_model(target_path)
            if not (lens and is_valid_lens_name(lens)) and paired_raw:
                raw_path, raw_on = resolve_portable_path(paired_raw, expected_serial=vser)
                if raw_on and raw_path and raw_path.is_file():
                    lens = extract_fallback_lens_model(raw_path)
            if not (lens and is_valid_lens_name(lens)) and _has_xmp_sidecar_fast(str(target_path), paired_raw, volume_serial=vser):
                from server.sidecar import parse_xmp_for_photo
                xmp_hw = (parse_xmp_for_photo(target_path, paired_raw, volume_serial=vser).get("hardware") or {})
                if xmp_hw.get("lens_model") and is_valid_lens_name(xmp_hw["lens_model"]):
                    lens = xmp_hw["lens_model"]
            if lens and is_valid_lens_name(lens):
                return (lens, pid, True)
            return ("", pid, False)
        except Exception as e:
            logger.debug(f"レンズ機種名抽出失敗 ({fpath}): {e}")
        return None

    updated_total = 0
    chunk_size = 500
    with ThreadPoolExecutor(max_workers=8) as pool:
        for i in range(0, len(rows), chunk_size):
            chunk = rows[i:i + chunk_size]
            results = [r for r in pool.map(_probe_one, chunk) if r is not None]
            if results:
                db_updates = [(val, pid) for val, pid, _ in results]
                found_count = sum(1 for _, _, found in results if found)
                with get_connection() as conn:
                    cursor = conn.cursor()
                    cursor.executemany(
                        "UPDATE photos SET lens_model = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                        db_updates,
                    )
                    conn.commit()
                updated_total += found_count

    return updated_total


def get_existing_photos_map(
    directory_path: str,
    recursive: bool = True,
    volume_serial: Optional[str] = None,
) -> Dict[str, Tuple[int, int, Optional[float]]]:
    """
    指定ディレクトリ配下の登録済み写真リンクの {file_path: (photo_id, file_size, file_mtime)} マップを取得する。
    volume_serial が指定されている場合は当該メディア（またはシリアル未設定）のリンクのみを対象とし、
    別SDカードの同名パス写真との混同を防止する。
    """
    s_mode_map = "match_or_null" if (volume_serial and volume_serial.strip()) else ""
    map_branches = _build_photo_links_union_branches(
        directory_path,
        volume_serial=volume_serial,
        s_mode=s_mode_map,
        recursive=recursive,
        alias="pl_m",
    )
    map_union_sql = " UNION ".join(f"SELECT pl_m.id FROM photo_links pl_m WHERE {w}" for w, _ in map_branches)
    params = [x for _, bp in map_branches for x in bp]

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            f"""
            SELECT p.id, pl.file_path, p.file_size,
                   CASE
                       WHEN COALESCE(p.is_raw, 0) = 1 AND (
                           COALESCE(p.width, 0) <= 0
                           OR COALESCE(p.height, 0) <= 0
                           OR COALESCE(p.camera_model, '') IN ('', '不明', 'RAW写真')
                           OR t.photo_id IS NULL
                           OR (COALESCE(t.width, 0) <= 200 AND COALESCE(t.height, 0) <= 200)
                       ) THEN NULL
                       ELSE COALESCE(pl.file_mtime, p.file_mtime)
                   END AS file_mtime
            FROM photo_links pl
            INNER JOIN photos p ON pl.photo_id = p.id
            LEFT JOIN thumbnails t INDEXED BY idx_thumbnails_dims ON p.id = t.photo_id
            WHERE pl.id IN ({map_union_sql})
            """,
            params,
        )
        res = {}
        for row in cursor.fetchall():
            clean_fp = _strip_vsn_prefix_raw(row["file_path"])
            val = (row["id"], row["file_size"], row["file_mtime"])
            res[clean_fp] = val
            res[os.path.normcase(os.path.abspath(clean_fp))] = val
        return res


def get_photo_by_path(file_path: str, volume_serial: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """
    ファイルパス（およびオプションのVSN）で写真情報を取得する。
    photo_links から該当リンクを特定し、リンク固有のパス情報を反映して返す。
    """
    vsn_norm, rel_path, _, clean_fp, _ = _split_link_path(file_path, None, volume_serial)
    with get_connection() as conn:
        cursor = conn.cursor()
        link_row = None
        if vsn_norm:
            cursor.execute(
                "SELECT * FROM photo_links WHERE volume_serial = ? AND rel_path = ? COLLATE NOCASE LIMIT 1",
                (vsn_norm, rel_path),
            )
            link_row = cursor.fetchone()
            if not link_row:
                cursor.execute(
                    "SELECT * FROM photo_links WHERE volume_serial = '' AND file_path = ? COLLATE NOCASE LIMIT 1",
                    (clean_fp,),
                )
                link_row = cursor.fetchone()
        else:
            cursor.execute(
                "SELECT * FROM photo_links WHERE file_path = ? COLLATE NOCASE ORDER BY is_primary DESC, id ASC LIMIT 1",
                (clean_fp,),
            )
            link_row = cursor.fetchone()

        if link_row:
            cursor.execute("SELECT * FROM photos WHERE id = ?", (link_row["photo_id"],))
            prow = cursor.fetchone()
            if prow:
                d = dict(prow)
                d["file_path"] = _strip_vsn_prefix_raw(link_row["file_path"])
                d["directory_path"] = link_row["directory_path"]
                d["file_name"] = link_row["file_name"]
                d["volume_serial"] = link_row["volume_serial"] or None
                if link_row["file_mtime"] is not None:
                    d["file_mtime"] = link_row["file_mtime"]
                d["paired_raw_path"] = link_row["paired_raw_path"]
                return d

        # フォールバック: リンク消失中 (is_unlinked=1) 等の photos.file_path 直接照合
        cursor.execute("SELECT * FROM photos WHERE file_path = ? COLLATE NOCASE", (clean_fp,))
        row = cursor.fetchone()
        if row:
            row_vs = (row["volume_serial"] or "").strip().upper()
            if not vsn_norm or not row_vs or row_vs == vsn_norm:
                d = dict(row)
                d["file_path"] = _strip_vsn_prefix_raw(d.get("file_path"))
                return d
        return None


def cleanup_missing_photos_in_folder(
    directory_path: str,
    recursive: bool = False,
    volume_serial: Optional[str] = None,
    known_existing_paths: Optional[set] = None,
    recalculate_stacks_after: bool = True,
    out_affected_dirs: Optional[set] = None,
) -> int:
    """
    指定フォルダのファイル存在チェックを行い、実ファイルが消えているリンクを photo_links から解除する。
    - 他メディア・他フォルダに有効なリンクが残っている写真は残存リンクを代表にして通常表示（is_unlinked = 0）を維持する。
    - 有効なリンクが0本になった写真は DB から物理削除せず、is_unlinked = 1（「リンク消失の写真」リスト）へ移行して
      明示的にパージされるまでサムネイル・タグ・評価を保持する。
    """
    return unlink_missing_photos_in_folder(
        directory_path=directory_path,
        recursive=recursive,
        volume_serial=volume_serial,
        known_existing_paths=known_existing_paths,
        recalculate_stacks_after=recalculate_stacks_after,
        out_affected_dirs=out_affected_dirs,
    )


def cleanup_missing_upload_photos(upload_dir: Path) -> int:
    """
    storage（旧 carry）フォルダ配下の写真リンクで、実ファイルが削除されたものをDBからクリーンアップする。
    """
    from ..scanner import resolve_portable_path

    upload_dir_resolved = upload_dir.resolve()
    upload_dir_str = str(upload_dir_resolved).rstrip("\\/")
    upload_dir_low = upload_dir_str.lower()

    dir_sql, dir_params = _directory_filter_sql(upload_dir_str, recursive=True, column_name="pl.directory_path")
    fp_sql, fp_params = _directory_filter_sql(upload_dir_str, recursive=True, column_name="pl.file_path")

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            f"""
            SELECT pl.id AS link_id, pl.photo_id, pl.file_path, pl.directory_path
            FROM photo_links pl
            WHERE {dir_sql} OR {fp_sql}
            """,
            dir_params + fp_params,
        )
        rows = cursor.fetchall()
        if not rows:
            return 0

        missing_link_ids: List[int] = []
        affected_photo_ids: set = set()
        for r in rows:
            raw_fp = _strip_vsn_prefix_raw(r["file_path"] or "")
            p_path = Path(raw_fp)
            is_present = p_path.exists()

            if not is_present:
                resolved_p, is_online = resolve_portable_path(raw_fp)
                if is_online and resolved_p.exists():
                    is_present = True

            if not is_present:
                norm_fp = raw_fp.replace("/", "\\")
                if norm_fp.lower().startswith(upload_dir_low + "\\"):
                    rel_sub = norm_fp[len(upload_dir_str):].lstrip("\\")
                    if rel_sub and (upload_dir_resolved / rel_sub).exists():
                        is_present = True

            if not is_present:
                missing_link_ids.append(r["link_id"])
                affected_photo_ids.add(r["photo_id"])

        if missing_link_ids:
            for i in range(0, len(missing_link_ids), 500):
                chunk = missing_link_ids[i:i + 500]
                placeholders = ",".join(["?"] * len(chunk))
                cursor.execute(f"DELETE FROM photo_links WHERE id IN ({placeholders})", chunk)

            zero_link_photo_ids: List[int] = []
            for pid in affected_photo_ids:
                rem = _sync_photo_links_state(cursor, pid)
                if rem == 0:
                    zero_link_photo_ids.append(pid)

            if zero_link_photo_ids:
                for i in range(0, len(zero_link_photo_ids), 500):
                    chunk = zero_link_photo_ids[i:i + 500]
                    placeholders = ",".join(["?"] * len(chunk))
                    cursor.execute(f"DELETE FROM thumbnails WHERE photo_id IN ({placeholders})", chunk)
                    cursor.execute(f"DELETE FROM photo_tags WHERE photo_id IN ({placeholders})", chunk)
                    cursor.execute(f"DELETE FROM photos WHERE id IN ({placeholders})", chunk)

            conn.commit()
            print(f"[INFO] storage 内のリンク切れ写真 {len(missing_link_ids)} 件をDBから自動クリーンアップしました。")
            return len(missing_link_ids)
        return 0


def delete_photo_by_id(photo_id: int, delete_file: bool = False) -> bool:
    """指定されたIDの写真をDB（およびオプションで実ファイル）から削除する"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT file_path, volume_serial FROM photos WHERE id = ?", (photo_id,))
        row = cursor.fetchone()
        if not row:
            return False

        file_path_str = row["file_path"]
        vol_serial = row["volume_serial"]

        # 元データ非破壊原則: 実ファイル削除は専用保管庫（Loome / storage）配下のみに限定する
        delete_target_path = None
        if delete_file:
            from ..scanner import resolve_portable_path
            from ..storage_manager import is_path_in_storage
            if not file_path_str:
                raise PermissionError("保管庫外の元ファイルは削除できません")
            real_path, is_online = resolve_portable_path(file_path_str, expected_serial=vol_serial)
            if not (
                is_path_in_storage(file_path_str, volume_serial=vol_serial)
                or (is_online and is_path_in_storage(str(real_path), volume_serial=vol_serial))
            ):
                raise PermissionError("保管庫（Loome）外の元ファイルは削除できません")
            if is_online and real_path.is_file():
                delete_target_path = real_path

        cursor.execute("DELETE FROM photo_links WHERE photo_id = ?", (photo_id,))
        cursor.execute("DELETE FROM thumbnails WHERE photo_id = ?", (photo_id,))
        cursor.execute("DELETE FROM photo_tags WHERE photo_id = ?", (photo_id,))
        cursor.execute("DELETE FROM photos WHERE id = ?", (photo_id,))
        conn.commit()

        if delete_target_path is not None:
            try:
                delete_target_path.unlink()
            except Exception as e:
                logger.warning(f"実ファイルの削除に失敗しました: {e}")

        return True


def delete_photos_by_ids(photo_ids: List[int]) -> int:
    """
    複数の写真をDB（写真・リンク・タグ・サムネイル）から一括削除する。実ファイルは削除しない。
    """
    if not photo_ids:
        return 0
    with get_connection() as conn:
        cursor = conn.cursor()
        deleted = 0
        affected_dirs = set()
        for i in range(0, len(photo_ids), 500):
            chunk = photo_ids[i:i + 500]
            placeholders = ",".join(["?"] * len(chunk))
            cursor.execute(f"SELECT DISTINCT directory_path FROM photos WHERE id IN ({placeholders})", chunk)
            affected_dirs.update(r["directory_path"] for r in cursor.fetchall() if r["directory_path"])
            cursor.execute(f"SELECT DISTINCT directory_path FROM photo_links WHERE photo_id IN ({placeholders})", chunk)
            affected_dirs.update(r["directory_path"] for r in cursor.fetchall() if r["directory_path"])
            cursor.execute(f"DELETE FROM photo_links WHERE photo_id IN ({placeholders})", chunk)
            cursor.execute(f"DELETE FROM photo_tags WHERE photo_id IN ({placeholders})", chunk)
            cursor.execute(f"DELETE FROM thumbnails WHERE photo_id IN ({placeholders})", chunk)
            cursor.execute(f"DELETE FROM photos WHERE id IN ({placeholders})", chunk)
            deleted += cursor.rowcount
        conn.commit()

    if affected_dirs:
        try:
            from .stacks import recalculate_stacks_for_directories
            recalculate_stacks_for_directories(affected_dirs, recursive=False)
        except Exception as stack_err:
            logger.warning(f"スタック修復エラー（削除自体は完了）: {stack_err}")
    invalidate_fast_cache()
    return deleted


def get_photo_brief(photo_id: int) -> Optional[Dict[str, Any]]:
    """サムネイルおよびビューワ画像配信のための軽量な写真情報を取得する（代表リンクがオフラインの場合もオンラインリンクがあれば自動補完）"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT id, file_name, file_path, volume_serial, file_size, file_mtime, date_taken, subsec_time, burst_seq, content_key, is_raw, paired_raw_path, rotation, fine_angle, crop_x, crop_y, crop_w, crop_h, crop_aspect, brightness, contrast, saturation, link_count, is_unlinked FROM photos WHERE id = ?",
            (photo_id,),
        )
        row = cursor.fetchone()
        if not row:
            return None
        d = dict(row)
        d["file_path"] = _strip_vsn_prefix_raw(d.get("file_path"))
        _supplement_online_link_for_single_photo(cursor, d)
        return d


def get_photos_brief_batch(photo_ids: List[int]) -> List[Dict[str, Any]]:
    """複数写真のサムネイル処理用軽量情報を一括取得する"""
    if not photo_ids:
        return []
    with get_connection() as conn:
        cursor = conn.cursor()
        results = []
        for i in range(0, len(photo_ids), 500):
            chunk = photo_ids[i:i + 500]
            placeholders = ",".join(["?"] * len(chunk))
            cursor.execute(
                f"SELECT id, file_name, file_path, volume_serial, file_size, file_mtime, date_taken, subsec_time, burst_seq, content_key, is_raw, width, height, camera_model, is_unlinked, rotation, fine_angle, crop_x, crop_y, crop_w, crop_h, crop_aspect, brightness, contrast, saturation FROM photos WHERE id IN ({placeholders})",
                chunk,
            )
            for r in cursor.fetchall():
                d = dict(r)
                d["file_path"] = _strip_vsn_prefix_raw(d.get("file_path"))
                _supplement_online_link_for_single_photo(cursor, d)
                results.append(d)
        return results


def get_missing_photos(limit: int = 0) -> List[Dict[str, Any]]:
    """
    接続中（オンライン）のドライブ・フォルダに登録されているが、
    実ファイルが削除または移動されて見つからない写真リンクを抽出して返す。
    未接続（オフライン）の外部ドライブ・別SDカードのリンクは除外され、安全に保護される。
    """
    from ..scanner import resolve_portable_path, resolve_drive_online_path
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT p.*,
                   pl.id AS link_id,
                   pl.file_path AS link_file_path,
                   pl.directory_path AS link_directory_path,
                   pl.file_name AS link_file_name,
                   pl.volume_serial AS link_volume_serial,
                   t.width AS thumb_width,
                   t.height AS thumb_height,
                   v.volume_label,
                   COALESCE(v.custom_name, '') AS volume_custom_name,
                   v.drive_letter AS volume_drive,
                   CASE WHEN t.photo_id IS NOT NULL THEN 1 ELSE 0 END AS has_thumbnail
            FROM photo_links pl
            INNER JOIN photos p ON pl.photo_id = p.id
            LEFT JOIN volumes v ON pl.volume_serial = v.volume_serial
            LEFT JOIN thumbnails t INDEXED BY idx_thumbnails_dims ON p.id = t.photo_id
            WHERE p.rating IN (0, 1, 2)
              AND (p.is_unlinked IS NULL OR p.is_unlinked = 0)
            ORDER BY p.date_taken DESC, pl.file_name ASC
            """
        )
        rows = cursor.fetchall()
        dir_online_cache: Dict[Tuple[str, str], bool] = {}
        dir_files_cache: Dict[Tuple[str, str], Optional[set]] = {}
        missing_photos: List[Dict[str, Any]] = []
        seen_photo_ids: set = set()

        for r in rows:
            pid = r["id"]
            if pid in seen_photo_ids:
                continue
            d_path = r["link_directory_path"]
            v_ser = r["link_volume_serial"] or ""
            cache_key = (d_path, v_ser)
            if cache_key not in dir_online_cache:
                resolved_dir, is_drive_online = resolve_drive_online_path(d_path, expected_serial=v_ser or None)
                dir_online_cache[cache_key] = is_drive_online
                if is_drive_online and resolved_dir and resolved_dir.exists():
                    try:
                        with os.scandir(str(resolved_dir)) as it:
                            dir_files_cache[cache_key] = {entry.name.lower() for entry in it}
                    except Exception:
                        dir_files_cache[cache_key] = None
                else:
                    dir_files_cache[cache_key] = None

            if dir_online_cache[cache_key]:
                file_set = dir_files_cache.get(cache_key)
                fname = r["link_file_name"] or os.path.basename(_strip_vsn_prefix_raw(r["link_file_path"] or ""))
                if file_set is not None and fname and fname.lower() in file_set:
                    continue
                f_path, _ = resolve_portable_path(r["link_file_path"], expected_serial=v_ser or None)
                if not os.path.exists(str(f_path)):
                    item = dict(r)
                    item["file_path"] = _strip_vsn_prefix_raw(r["link_file_path"])
                    item["directory_path"] = r["link_directory_path"]
                    item["file_name"] = r["link_file_name"]
                    item["volume_serial"] = r["link_volume_serial"] or None
                    item["is_missing"] = True
                    item["is_offline"] = False
                    item["stack_count"] = 1
                    item["stack_photos"] = []
                    missing_photos.append(item)
                    seen_photo_ids.add(pid)
                    if limit and limit > 0 and len(missing_photos) >= limit:
                        break

        if missing_photos:
            photo_ids = [p["id"] for p in missing_photos]
            tags_map: Dict[int, List[str]] = {}
            for i in range(0, len(photo_ids), 900):
                id_chunk = photo_ids[i:i + 900]
                cursor.execute(
                    f"SELECT photo_id, tag FROM photo_tags WHERE photo_id IN ({','.join(['?']*len(id_chunk))})",
                    id_chunk,
                )
                for tr in cursor.fetchall():
                    tags_map.setdefault(tr["photo_id"], []).append(tr["tag"])
            for p in missing_photos:
                p["tags"] = tags_map.get(p["id"], [])

        return missing_photos


def get_missing_photos_count() -> int:
    """実体パスが存在しない写真（オンラインドライブ内）の件数を取得する"""
    photos = get_missing_photos(limit=0)
    return len(photos)


def unlink_missing_photos_in_folder(
    directory_path: str,
    recursive: bool = False,
    volume_serial: Optional[str] = None,
    known_existing_paths: Optional[set] = None,
    recalculate_stacks_after: bool = True,
    out_affected_dirs: Optional[set] = None,
) -> int:
    """
    指定フォルダ内で実ファイルが見つからないリンクを photo_links から削除する。
    known_existing_paths が指定された場合はメモリ集合照合を優先し、実在ファイルへの個別 os.path.exists を省略する。
    """
    from ..scanner import resolve_drive_online_path, clear_online_cache
    from .folders import clear_folders_fs_cache

    clear_online_cache()
    clear_folders_fs_cache()

    norm_known: Optional[set] = None
    if known_existing_paths is not None:
        norm_known = {os.path.normcase(os.path.abspath(p)) for p in known_existing_paths}

    sql_frag, sql_params = _build_folder_missing_filter(
        directory_path,
        recursive=recursive,
        volume_serial=volume_serial,
        column_name="pl.directory_path",
        vsn_column="pl.volume_serial",
    )
    if volume_serial and volume_serial.strip():
        vsn_sql, vsn_params = _vsn_in_sql("pl.volume_serial", volume_serial.strip())
        sql_frag = f"({sql_frag}) AND ({vsn_sql} OR pl.volume_serial = '')"
        sql_params.extend(vsn_params)

    with get_connection() as conn:
        cursor = conn.cursor()
        resolved_target_dir, is_target_drive_online = resolve_drive_online_path(
            directory_path, expected_serial=volume_serial or None
        )
        active_drive_prefix = (resolved_target_dir.drive or "")[:2] if is_target_drive_online else ""

        cursor.execute(
            f"""
            SELECT pl.id AS link_id, pl.photo_id, pl.file_path, pl.directory_path, pl.volume_serial
            FROM photo_links pl
            INNER JOIN photos p ON pl.photo_id = p.id
            WHERE {sql_frag} AND (p.is_unlinked IS NULL OR p.is_unlinked = 0)
            """,
            sql_params,
        )
        rows = cursor.fetchall()
        missing_link_ids: List[int] = []
        affected_photo_ids: List[int] = []
        affected_dirs_set: set = set()
        seen_pids: set = set()
        for r in rows:
            raw_fp = _strip_vsn_prefix_raw(r["file_path"] or "")
            if norm_known is not None and raw_fp:
                cand_norm = os.path.normcase(os.path.abspath(raw_fp))
                if cand_norm in norm_known:
                    continue
                if active_drive_prefix and len(raw_fp) >= 2 and raw_fp[1] == ":":
                    alt_norm = os.path.normcase(os.path.abspath(active_drive_prefix + raw_fp[2:]))
                    if alt_norm in norm_known:
                        continue

            v_ser = r["volume_serial"] or volume_serial or None
            f_path, is_drive_online = resolve_drive_online_path(r["file_path"], expected_serial=v_ser)
            if not is_drive_online:
                continue
            if not os.path.exists(str(f_path)):
                missing_link_ids.append(r["link_id"])
                if r["directory_path"]:
                    affected_dirs_set.add(os.path.normpath(r["directory_path"]).rstrip("\\/"))
                pid = r["photo_id"]
                if pid not in seen_pids:
                    seen_pids.add(pid)
                    affected_photo_ids.append(pid)

        # 対象ディレクトリ自体がOS上で削除済みの場合、scan_roots に残っている孤立ルートも掃除する
        norm_win = os.path.normpath(directory_path).rstrip("\\/")
        removed_scan_roots = False
        if is_target_drive_online:
            cursor.execute("SELECT folder_path FROM scan_roots")
            norm_win_lower = norm_win.lower()
            for sr_row in cursor.fetchall():
                sr_raw = sr_row["folder_path"]
                sr_norm = os.path.normpath(sr_raw).rstrip("\\/")
                sr_lower = sr_norm.lower()
                is_match = (sr_lower == norm_win_lower) or (
                    recursive and sr_lower.startswith(norm_win_lower + "\\")
                )
                if is_match:
                    sr_resolved, sr_online = resolve_drive_online_path(
                        sr_norm, expected_serial=volume_serial or None
                    )
                    if sr_online and not sr_resolved.exists():
                        cursor.execute("DELETE FROM scan_roots WHERE folder_path = ?", (sr_raw,))
                        removed_scan_roots = True

        if out_affected_dirs is not None and affected_dirs_set:
            out_affected_dirs.update(affected_dirs_set)

        if missing_link_ids or removed_scan_roots:
            for i in range(0, len(missing_link_ids), 500):
                chunk = missing_link_ids[i:i + 500]
                placeholders = ",".join(["?"] * len(chunk))
                cursor.execute(f"DELETE FROM photo_links WHERE id IN ({placeholders})", chunk)

            for pid in affected_photo_ids:
                _sync_photo_links_state(cursor, pid)

            conn.commit()
            invalidate_fast_cache()
            clear_folders_fs_cache()

            if missing_link_ids and recalculate_stacks_after:
                try:
                    from .stacks import recalculate_stacks_for_directories
                    stack_targets = sorted(affected_dirs_set) if affected_dirs_set else [norm_win]
                    recalculate_stacks_for_directories(stack_targets, recursive=False)
                except Exception as stack_err:
                    logger.warning(f"スタック修復スキップ: {stack_err}")

            return len(missing_link_ids)
        return 0


def get_unlinked_photos_count() -> int:
    """すべてのリンクが失われた（リンク消失: is_unlinked = 1）写真の件数を高速に取得する"""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT COUNT(*) AS cnt FROM photos "
            "WHERE is_unlinked = 1 AND NOT (COALESCE(is_raw, 0) = 1 AND paired_raw_path IS NOT NULL AND paired_raw_path != '')"
        )
        row = cursor.fetchone()
        return row["cnt"] if row else 0


_conn_counts_cache: Optional[Tuple[Any, float, Dict[str, int]]] = None


def get_connection_counts() -> Dict[str, int]:
    """全写真（ペア済みRAW従属コマを除く）の「接続中」「未接続」「リンク消失」「合計」の件数を高速集計して返す"""
    global _conn_counts_cache
    import time as _time
    from .connection import get_links_seq
    from ..scanner import _get_connected_drive_serial_map, resolve_drive_online_path
    from ..storage_manager import STORAGE_DIR

    now_ts = _time.monotonic()
    try:
        serial_to_drive, _ = _get_connected_drive_serial_map()
        drives_sig = tuple(sorted(serial_to_drive.items()))
    except Exception:
        drives_sig = ()
    cache_key = (get_links_seq(), str(STORAGE_DIR), drives_sig)
    if _conn_counts_cache is not None:
        c_key, c_exp, c_val = _conn_counts_cache
        if c_key == cache_key and now_ts < c_exp:
            return dict(c_val)

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT COALESCE(is_unlinked, 0) AS unlinked,
                   COALESCE(volume_serial, '') AS vsn,
                   COALESCE(directory_path, '') AS dir_path,
                   COUNT(*) AS cnt
            FROM photos
            WHERE NOT (COALESCE(is_raw, 0) = 1 AND paired_raw_path IS NOT NULL AND paired_raw_path != '')
            GROUP BY COALESCE(is_unlinked, 0), COALESCE(volume_serial, ''), COALESCE(directory_path, '')
            """
        )
        rows = cursor.fetchall()

    storage_norm = str(STORAGE_DIR).replace("/", "\\").lower()

    online_count = 0
    offline_count = 0
    unlinked_count = 0

    for row in rows:
        cnt = int(row["cnt"] or 0)
        if int(row["unlinked"] or 0) == 1:
            unlinked_count += cnt
            continue
        dir_p = row["dir_path"] or ""
        vsn = (row["vsn"] or "").strip() or None
        norm_dir = dir_p.replace("/", "\\").lower()
        if dir_p and (norm_dir == storage_norm or norm_dir.startswith(storage_norm + "\\")):
            online_count += cnt
        elif dir_p and resolve_drive_online_path(dir_p, expected_serial=vsn)[1]:
            online_count += cnt
        else:
            offline_count += cnt

    if offline_count > 0:
        with get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(
                """
                SELECT p.id, p.directory_path, COALESCE(p.volume_serial, '') AS vsn,
                       pl.directory_path AS link_dir, COALESCE(pl.volume_serial, '') AS link_vsn
                FROM photos p
                JOIN photo_links pl ON pl.photo_id = p.id AND pl.is_primary = 0
                WHERE COALESCE(p.is_unlinked, 0) = 0
                  AND COALESCE(p.link_count, 1) > 1
                  AND NOT (COALESCE(p.is_raw, 0) = 1 AND p.paired_raw_path IS NOT NULL AND p.paired_raw_path != '')
                """
            )
            multi_rows = cursor.fetchall()
        if multi_rows:
            dir_online_memo: Dict[Tuple[str, Optional[str]], bool] = {}

            def _chk_online(dp: str, vs: str) -> bool:
                if not dp:
                    return False
                nd = dp.replace("/", "\\").lower()
                if nd == storage_norm or nd.startswith(storage_norm + "\\"):
                    return True
                k = (dp, (vs or "").strip() or None)
                if k not in dir_online_memo:
                    dir_online_memo[k] = bool(resolve_drive_online_path(dp, expected_serial=k[1])[1])
                return dir_online_memo[k]

            recovered_pids = set()
            for mr in multi_rows:
                pid = mr["id"]
                if pid in recovered_pids:
                    continue
                if not _chk_online(mr["directory_path"] or "", mr["vsn"] or ""):
                    if _chk_online(mr["link_dir"] or "", mr["link_vsn"] or ""):
                        recovered_pids.add(pid)
            if recovered_pids:
                shift_cnt = min(offline_count, len(recovered_pids))
                offline_count -= shift_cnt
                online_count += shift_cnt

    total_count = online_count + offline_count + unlinked_count
    res_dict = {
        "total_count": total_count,
        "online_count": online_count,
        "offline_count": offline_count,
        "unlinked_count": unlinked_count,
    }
    _conn_counts_cache = (cache_key, now_ts + 15.0, dict(res_dict))
    return res_dict


def purge_unlinked_photos(photo_ids: Optional[List[int]] = None) -> int:
    """
    リンク消失した写真を、ユーザーの明示的な指示によりDB（サムネイル・タグ・メタデータ・リンク）から完全抹消する。
    """
    with get_connection() as conn:
        cursor = conn.cursor()
        if photo_ids is not None:
            if not photo_ids:
                return 0
            raw_ids = [int(pid) for pid in photo_ids if pid is not None]
            target_ids = []
            for i in range(0, len(raw_ids), 500):
                chunk = raw_ids[i:i + 500]
                ph = ",".join(["?"] * len(chunk))
                cursor.execute(f"SELECT id FROM photos WHERE id IN ({ph}) AND is_unlinked = 1", chunk)
                target_ids.extend(r["id"] for r in cursor.fetchall())
        else:
            cursor.execute("SELECT id FROM photos WHERE is_unlinked = 1")
            rows = cursor.fetchall()
            target_ids = [r["id"] for r in rows]

        if not target_ids:
            return 0

        for i in range(0, len(target_ids), 500):
            chunk = target_ids[i:i + 500]
            placeholders = ",".join(["?"] * len(chunk))
            cursor.execute(f"DELETE FROM photo_links WHERE photo_id IN ({placeholders})", chunk)
            cursor.execute(f"DELETE FROM photo_tags WHERE photo_id IN ({placeholders})", chunk)
            cursor.execute(f"DELETE FROM thumbnails WHERE photo_id IN ({placeholders})", chunk)
            cursor.execute(f"DELETE FROM photos WHERE id IN ({placeholders})", chunk)

        cursor.execute("DELETE FROM thumbnails WHERE photo_id NOT IN (SELECT id FROM photos)")
        conn.commit()
        invalidate_fast_cache()
        return len(target_ids)


def migrate_and_merge_exifless_photos(
    directory_path: Optional[str] = None,
    recursive: bool = True,
    progress_callback: Optional[Any] = None,
) -> Dict[str, int]:
    """
    Exif（撮影日時）を持たない既存画像の content_key をファイルサンプリングハッシュ方式 (hash:...) へ移行し、
    別フォルダへのコピー等で複数レコードに分裂していた同一画像を1つの写真エンティティへ統合（マージ）する。
    """
    from ..scanner import resolve_portable_path, compute_file_sample_hash, has_exif_datetime

    updated_count = 0
    merged_count = 0

    with get_connection() as conn:
        cursor = conn.cursor()
        where_clauses = [
            "(p.content_key IS NULL OR p.content_key NOT LIKE 'hash:%')",
            "COALESCE(p.is_unlinked, 0) = 0",
            "p.shutter_speed IS NULL AND p.f_number IS NULL AND p.iso IS NULL AND p.focal_length IS NULL",
            "(p.subsec_time IS NULL OR p.subsec_time = '')",
            """(
                COALESCE(p.camera_model, '不明') IN ('不明', '', 'RAW写真')
                OR (p.file_mtime IS NOT NULL AND p.date_taken = strftime('%Y-%m-%d %H:%M:%S', CAST(p.file_mtime AS INTEGER), 'unixepoch', 'localtime'))
            )""",
        ]
        params: List[Any] = []
        if directory_path:
            dir_frag, dir_params = _build_folder_missing_filter(
                directory_path,
                recursive=recursive,
                column_name="p.directory_path",
            )
            where_clauses.append(
                f"({dir_frag} OR EXISTS (SELECT 1 FROM photo_links pl WHERE pl.photo_id = p.id AND {dir_frag.replace('p.directory_path', 'pl.directory_path')}))"
            )
            params.extend(dir_params)
            params.extend(dir_params)

        sql = f"""
            SELECT p.id, p.file_path, p.file_name, p.volume_serial, p.file_size, p.width, p.height, p.is_raw
            FROM photos p
            WHERE {' AND '.join(where_clauses)}
            ORDER BY p.id ASC
        """
        cursor.execute(sql, params)
        candidates = cursor.fetchall()

        total_cand = len(candidates)
        updates_batch: List[Tuple[str, int]] = []
        dir_exists_cache: Dict[str, bool] = {}

        def _is_file_reachable_fast(p_obj: Any) -> bool:
            if not p_obj:
                return False
            p_str = str(p_obj)
            # UNCパスの場合は \\server\share ルート単位でも到達性をキャッシュしてSMBタイムアウト連鎖を防止
            norm_p = p_str.replace("/", "\\")
            if norm_p.startswith("\\\\"):
                parts = [pt for pt in norm_p.split("\\") if pt]
                if len(parts) >= 2:
                    unc_root = f"\\\\{parts[0]}\\{parts[1]}"
                    if unc_root in dir_exists_cache and not dir_exists_cache[unc_root]:
                        return False
                    if unc_root not in dir_exists_cache:
                        try:
                            dir_exists_cache[unc_root] = os.path.isdir(unc_root)
                        except Exception:
                            dir_exists_cache[unc_root] = False
                        if not dir_exists_cache[unc_root]:
                            return False
            parent_dir = os.path.dirname(norm_p)
            if parent_dir:
                if parent_dir not in dir_exists_cache:
                    try:
                        dir_exists_cache[parent_dir] = os.path.isdir(parent_dir)
                    except Exception:
                        dir_exists_cache[parent_dir] = False
                if not dir_exists_cache[parent_dir]:
                    return False
            try:
                return os.path.isfile(norm_p)
            except Exception:
                return False

        for idx, row in enumerate(candidates, start=1):
            pid = int(row["id"])
            fname = row["file_name"] or ""
            if callable(progress_callback):
                try:
                    progress_callback(idx, total_cand, fname)
                except Exception:
                    pass

            fp_str = row["file_path"]
            vsn = row["volume_serial"] or None
            resolved_p = None
            if fp_str:
                try:
                    rp, is_on = resolve_portable_path(fp_str, expected_serial=vsn)
                    if is_on and rp and _is_file_reachable_fast(rp):
                        resolved_p = rp
                except Exception:
                    resolved_p = None

            if resolved_p is None:
                cursor.execute(
                    "SELECT file_path, volume_serial FROM photo_links WHERE photo_id = ?",
                    (pid,),
                )
                for lk in cursor.fetchall():
                    try:
                        rp, is_on = resolve_portable_path(lk["file_path"], expected_serial=lk["volume_serial"] or None)
                        if is_on and rp and _is_file_reachable_fast(rp):
                            resolved_p = rp
                            break
                    except Exception:
                        continue

            if resolved_p is None:
                continue

            if has_exif_datetime(resolved_p):
                continue

            chash = compute_file_sample_hash(resolved_p)
            if not chash:
                continue

            fsize = int(row["file_size"] or 0)
            w = int(row["width"] or 0)
            h = int(row["height"] or 0)
            is_raw_flag = 1 if int(row["is_raw"] or 0) == 1 else 0
            new_ck = f"hash:{chash}|sz:{fsize}|wh:{w}x{h}|raw:{is_raw_flag}"
            updates_batch.append((new_ck, pid))

        if updates_batch:
            cursor.executemany(
                "UPDATE photos SET content_key = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                updates_batch,
            )
            updated_count = len(updates_batch)

        # 同一の hash:... content_key を持つ重複 photos レコードを統合する
        cursor.execute(
            """
            SELECT content_key
            FROM photos
            WHERE content_key LIKE 'hash:%'
            GROUP BY content_key
            HAVING COUNT(*) > 1
            """
        )
        dup_keys = [r["content_key"] for r in cursor.fetchall() if r["content_key"]]

        for ck in dup_keys:
            cursor.execute(
                """
                SELECT * FROM photos
                WHERE content_key = ?
                ORDER BY COALESCE(is_unlinked, 0) ASC,
                         (CASE WHEN rating != 0 OR is_favorite != 0 THEN 1 ELSE 0 END) DESC,
                         id ASC
                """,
                (ck,),
            )
            group_rows = [dict(r) for r in cursor.fetchall()]
            if len(group_rows) <= 1:
                continue

            primary = group_rows[0]
            primary_id = int(primary["id"])

            for dup in group_rows[1:]:
                dup_id = int(dup["id"])
                cursor.execute(
                    """
                    SELECT id, volume_serial, rel_path, rel_dir, file_path, directory_path,
                           file_name, file_mtime, paired_raw_path
                    FROM photo_links
                    WHERE photo_id = ?
                    """,
                    (dup_id,),
                )
                dup_links = cursor.fetchall()
                for lk in dup_links:
                    cursor.execute(
                        """
                        INSERT INTO photo_links (
                            photo_id, volume_serial, rel_path, rel_dir,
                            file_path, directory_path, file_name, file_mtime, paired_raw_path, is_primary
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                        ON CONFLICT(volume_serial, rel_path) DO NOTHING
                        """,
                        (
                            primary_id,
                            lk["volume_serial"] or "",
                            lk["rel_path"] or "",
                            lk["rel_dir"] or "",
                            lk["file_path"],
                            lk["directory_path"],
                            lk["file_name"],
                            lk["file_mtime"],
                            lk["paired_raw_path"],
                        ),
                    )

                cursor.execute(
                    """
                    INSERT INTO photo_tags (photo_id, tag, source, confidence, created_at)
                    SELECT ?, tag, source, confidence, created_at
                    FROM photo_tags
                    WHERE photo_id = ?
                    ON CONFLICT(photo_id, tag) DO UPDATE SET
                        source = CASE WHEN excluded.source = 'manual' THEN 'manual' ELSE photo_tags.source END,
                        confidence = CASE WHEN excluded.source = 'manual' THEN 1.0 ELSE MAX(COALESCE(photo_tags.confidence, 0.0), COALESCE(excluded.confidence, 0.0)) END
                    """,
                    (primary_id, dup_id),
                )

                cursor.execute(
                    """
                    INSERT OR IGNORE INTO thumbnails (photo_id, file_hash, data, width, height, created_at)
                    SELECT ?, file_hash, data, width, height, created_at
                    FROM thumbnails
                    WHERE photo_id = ?
                    """,
                    (primary_id, dup_id),
                )

                prim_r = int(primary.get("rating") or 0)
                dup_r = int(dup.get("rating") or 0)
                if (prim_r == 0 and dup_r != 0) or (dup_r > prim_r and dup_r > 0):
                    primary["rating"] = dup_r
                    cursor.execute("UPDATE photos SET rating = ? WHERE id = ?", (primary["rating"], primary_id))

                prim_has_adj = (
                    int(primary.get("rotation") or 0) != 0
                    or abs(float(primary.get("fine_angle") or 0.0)) >= 0.01
                    or primary.get("crop_w") is not None
                    or int(primary.get("brightness") or 0) != 0
                    or int(primary.get("contrast") or 0) != 0
                    or int(primary.get("saturation") or 0) != 0
                )
                dup_has_adj = (
                    int(dup.get("rotation") or 0) != 0
                    or abs(float(dup.get("fine_angle") or 0.0)) >= 0.01
                    or dup.get("crop_w") is not None
                    or int(dup.get("brightness") or 0) != 0
                    or int(dup.get("contrast") or 0) != 0
                    or int(dup.get("saturation") or 0) != 0
                )
                if not prim_has_adj and dup_has_adj:
                    cursor.execute(
                        """
                        UPDATE photos
                        SET rotation = ?, fine_angle = ?, crop_x = ?, crop_y = ?, crop_w = ?, crop_h = ?,
                            crop_aspect = ?, brightness = ?, contrast = ?, saturation = ?
                        WHERE id = ?
                        """,
                        (
                            dup.get("rotation") or 0,
                            dup.get("fine_angle") or 0.0,
                            dup.get("crop_x"),
                            dup.get("crop_y"),
                            dup.get("crop_w"),
                            dup.get("crop_h"),
                            dup.get("crop_aspect"),
                            dup.get("brightness") or 0,
                            dup.get("contrast") or 0,
                            dup.get("saturation") or 0,
                            primary_id,
                        ),
                    )
                    primary.update({
                        "rotation": dup.get("rotation") or 0,
                        "fine_angle": dup.get("fine_angle") or 0.0,
                        "crop_w": dup.get("crop_w"),
                        "brightness": dup.get("brightness") or 0,
                        "contrast": dup.get("contrast") or 0,
                        "saturation": dup.get("saturation") or 0,
                    })

                if primary.get("latitude") is None and dup.get("latitude") is not None:
                    cursor.execute(
                        """
                        UPDATE photos
                        SET latitude = ?, longitude = ?, gps_source = ?, country = ?, state = ?, city = ?
                        WHERE id = ?
                        """,
                        (
                            dup.get("latitude"),
                            dup.get("longitude"),
                            dup.get("gps_source"),
                            dup.get("country"),
                            dup.get("state"),
                            dup.get("city"),
                            primary_id,
                        ),
                    )
                    primary["latitude"] = dup.get("latitude")

                cursor.execute("DELETE FROM photo_links WHERE photo_id = ?", (dup_id,))
                cursor.execute("DELETE FROM photo_tags WHERE photo_id = ?", (dup_id,))
                cursor.execute("DELETE FROM thumbnails WHERE photo_id = ?", (dup_id,))
                cursor.execute("DELETE FROM photos WHERE id = ?", (dup_id,))
                merged_count += 1

            _sync_photo_links_state(cursor, primary_id)

        if updated_count > 0 or merged_count > 0:
            conn.commit()
            invalidate_fast_cache()

    return {"updated": updated_count, "merged": merged_count}


def get_location_tree_summary() -> Dict[str, Any]:
    """
    左ペイン用の国・都道府県・市区町村の階層ツリー構造および写真枚数を集計して返す。
    インデックス idx_photos_location により高速にGROUP BY集計を行う。
    """
    try:
        backfill_photo_locations(limit=5000)
    except Exception as e:
        logger.warning(f"場所ツリー集計前の自動逆ジオコーディングをスキップしました: {e}")

    with get_connection() as conn:
        cursor = conn.cursor()

        # 1. 位置情報付き写真の国・県・市ごとの集計
        cursor.execute(
            """
            SELECT country, state, city, COUNT(*) as cnt
            FROM photos
            WHERE (is_unlinked IS NULL OR is_unlinked = 0)
              AND country IS NOT NULL AND country != ''
              AND (ABS(latitude) >= 0.0001 OR ABS(longitude) >= 0.0001)
            GROUP BY country, state, city
            ORDER BY country ASC, state ASC, city ASC
            """
        )
        rows = cursor.fetchall()

        country_dict: Dict[str, Any] = {}

        for row in rows:
            c = row["country"]
            s = row["state"] or "その他"
            ci = row["city"] or "その他"
            cnt = row["cnt"]

            if c not in country_dict:
                country_dict[c] = {"count": 0, "states": {}}

            country_dict[c]["count"] += cnt

            if s not in country_dict[c]["states"]:
                country_dict[c]["states"][s] = {"count": 0, "cities": []}

            country_dict[c]["states"][s]["count"] += cnt
            country_dict[c]["states"][s]["cities"].append({"city": ci, "count": cnt})

        # 配列構造へ変換（国・都道府県・市区町村ともに枚数降順）
        tree = []
        for c_name, c_data in sorted(country_dict.items(), key=lambda x: x[1]["count"], reverse=True):
            states_list = []
            for s_name, s_data in sorted(c_data["states"].items(), key=lambda x: x[1]["count"], reverse=True):
                cities_list = sorted(s_data["cities"], key=lambda x: x["count"], reverse=True)
                states_list.append({
                    "state": s_name,
                    "count": s_data["count"],
                    "cities": cities_list,
                })
            tree.append({
                "country": c_name,
                "count": c_data["count"],
                "states": states_list,
            })

        # 2. 位置情報なし写真の件数
        cursor.execute(
            """
            SELECT COUNT(*) as cnt
            FROM photos
            WHERE (is_unlinked IS NULL OR is_unlinked = 0)
              AND (latitude IS NULL OR country IS NULL OR country = ''
                   OR (ABS(latitude) < 0.0001 AND ABS(longitude) < 0.0001))
            """
        )
        no_loc_row = cursor.fetchone()
        no_loc_count = no_loc_row["cnt"] if no_loc_row else 0

        return {
            "tree": tree,
            "no_location_count": no_loc_count,
        }


def sync_has_xmp_from_dir_scan_map(
    dir_xmp_map: Dict[str, set],
    volume_serial: Optional[str] = None,
) -> int:
    """スキャン時に収集したディレクトリ別 .xmp 小文字ファイル名集合と DB の has_xmp カラムを差分同期する"""
    if not dir_xmp_map:
        return 0
    vsn_norm = (volume_serial or "").strip().upper() or None
    norm_map: Dict[str, set] = {
        os.path.normpath(d).rstrip("\\/").lower(): xset
        for d, xset in dir_xmp_map.items()
        if d
    }
    if not norm_map:
        return 0

    non_empty_xmp_dirs = [os.path.normpath(d).rstrip("\\/") for d, xset in dir_xmp_map.items() if d and xset]
    empty_xmp_dirs = [os.path.normpath(d).rstrip("\\/") for d, xset in dir_xmp_map.items() if d and not xset]
    updates: List[Tuple[int, int]] = []
    with get_connection() as conn:
        cursor = conn.cursor()
        chunk_sz = 400
        seen_pids: set = set()

        # .xmp が1件もないディレクトリでは、過去に has_xmp=1 だった行のみをリセット対象として高速抽出する
        for i in range(0, len(empty_xmp_dirs), chunk_sz):
            d_chunk = empty_xmp_dirs[i:i + chunk_sz]
            ph = ",".join("?" * len(d_chunk))
            if vsn_norm:
                cursor.execute(
                    f"""
                    SELECT DISTINCT p.id
                    FROM photo_links pl
                    INNER JOIN photos p ON pl.photo_id = p.id
                    WHERE pl.directory_path COLLATE NOCASE IN ({ph})
                      AND (pl.volume_serial = ? COLLATE NOCASE OR pl.volume_serial = '')
                      AND IFNULL(p.is_unlinked, 0) = 0
                      AND COALESCE(p.has_xmp, 0) = 1
                    """,
                    d_chunk + [vsn_norm],
                )
            else:
                cursor.execute(
                    f"""
                    SELECT DISTINCT p.id
                    FROM photos p
                    WHERE p.directory_path COLLATE NOCASE IN ({ph})
                      AND IFNULL(p.is_unlinked, 0) = 0
                      AND COALESCE(p.has_xmp, 0) = 1
                    """,
                    d_chunk,
                )
            for r in cursor.fetchall():
                pid = int(r["id"])
                if pid not in seen_pids:
                    seen_pids.add(pid)
                    updates.append((0, pid))

        for i in range(0, len(non_empty_xmp_dirs), chunk_sz):
            d_chunk = non_empty_xmp_dirs[i:i + chunk_sz]
            ph = ",".join("?" * len(d_chunk))
            if vsn_norm:
                cursor.execute(
                    f"""
                    SELECT DISTINCT p.id, pl.directory_path, pl.file_path,
                                    COALESCE(pl.paired_raw_path, p.paired_raw_path) AS paired_raw_path,
                                    COALESCE(p.has_xmp, 0) AS has_xmp
                    FROM photo_links pl
                    INNER JOIN photos p ON pl.photo_id = p.id
                    WHERE pl.directory_path COLLATE NOCASE IN ({ph})
                      AND (pl.volume_serial = ? COLLATE NOCASE OR pl.volume_serial = '')
                      AND IFNULL(p.is_unlinked, 0) = 0
                    """,
                    d_chunk + [vsn_norm],
                )
            else:
                cursor.execute(
                    f"""
                    SELECT DISTINCT p.id, p.directory_path, p.file_path, p.paired_raw_path,
                                    COALESCE(p.has_xmp, 0) AS has_xmp
                    FROM photos p
                    WHERE p.directory_path COLLATE NOCASE IN ({ph})
                      AND IFNULL(p.is_unlinked, 0) = 0
                    """,
                    d_chunk,
                )
            for r in cursor.fetchall():
                pid = int(r["id"])
                if pid in seen_pids:
                    continue
                seen_pids.add(pid)
                dp_key = os.path.normpath(r["directory_path"] or "").rstrip("\\/").lower()
                xmp_set = norm_map.get(dp_key)
                if xmp_set is None:
                    continue
                new_flag = 1 if _has_xmp_sidecar_fast(r["file_path"], r["paired_raw_path"], dir_file_set=xmp_set) else 0
                if new_flag != int(r["has_xmp"] or 0):
                    updates.append((new_flag, pid))

        if updates:
            cursor.executemany("UPDATE photos SET has_xmp = ? WHERE id = ?", updates)
            conn.commit()
    if updates:
        invalidate_fast_cache()
    return len(updates)


def backfill_online_local_has_xmp_once() -> int:
    """オンラインのローカルフォルダのみを対象に既存写真の has_xmp カラムを非ブロッキングで初回バックフィルする"""
    from ..scanner import _is_network_path, resolve_drive_online_path
    from ..shell_thumbnail import is_cloud_or_ondemand_path

    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT DISTINCT directory_path, volume_serial
            FROM photos
            WHERE directory_path IS NOT NULL AND IFNULL(is_unlinked, 0) = 0
            """
        )
        dir_rows = [(r["directory_path"], r["volume_serial"]) for r in cursor.fetchall()]

    total_updated = 0
    by_vsn: Dict[Optional[str], Dict[str, set]] = {}
    for dp, vsn in dir_rows:
        if not dp or str(dp).startswith("vsn://"):
            continue
        if _is_network_path(dp) or is_cloud_or_ondemand_path(dp):
            continue
        res_dir, is_on = resolve_drive_online_path(dp, expected_serial=vsn)
        if not is_on or not res_dir:
            continue
        res_str = str(res_dir)
        if _is_network_path(res_str) or is_cloud_or_ondemand_path(res_str):
            continue
        try:
            if not os.path.isdir(res_str):
                continue
            with os.scandir(res_str) as it:
                xmp_names = {entry.name.lower() for entry in it if entry.name.lower().endswith(".xmp")}
            by_vsn.setdefault((vsn or "").strip().upper() or None, {})[dp] = xmp_names
        except Exception as e:
            logger.debug(f"初回 has_xmp バックフィル走査スキップ ({res_str}): {e}")

    for vsn_key, dmap in by_vsn.items():
        total_updated += sync_has_xmp_from_dir_scan_map(dmap, volume_serial=vsn_key)
    return total_updated
