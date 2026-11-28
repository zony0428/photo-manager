"""
連写誤統合修復・連写シーケンス補完モジュール
同一秒・32KB境界パディング等により1つの photo_id に誤統合された複数コマの所在リンクを
バイナリサンプルハッシュで安全に分離・復元し、MakerNote連写番号補完とスタック再構築を行う。
"""

import logging
import os
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from .connection import get_connection
from .folders import clear_folders_fs_cache
from .photos import (
    _compute_content_key,
    _directory_filter_sql_with_vsn,
    _parse_photo_datetime,
    _sanitize_photo_data,
    _strip_ckey_hash_suffix,
    _strip_vsn_prefix_raw,
    _sync_photo_links_state,
    invalidate_fast_cache,
)

logger = logging.getLogger("photo_manager.burst_repair")


def _extract_burst_seq_direct(res_path: Any, subsec_time: Optional[str]) -> int:
    """サブ秒が無ければ実ファイルの MakerNote から burst_seq を抽出する（存在時は 0）"""
    if str(subsec_time or "").strip():
        return 0
    try:
        from ..makernote_seq import extract_makernote_burst_seq
        return int(extract_makernote_burst_seq(res_path) or 0)
    except Exception as e:
        logger.debug(f"burst_seq 直接抽出スキップ ({res_path}): {e}")
        return 0


def _compute_date_shift_offset(orig_photo: Dict[str, Any]) -> int:
    """元レコードに日時シフト補正（original_date_taken）が適用されていれば秒数オフセットを返す"""
    orig_dt_str = str(orig_photo.get("original_date_taken") or "").strip()
    cur_dt_str = str(orig_photo.get("date_taken") or "").strip()
    if not orig_dt_str or not cur_dt_str or orig_dt_str == cur_dt_str:
        return 0
    dt_cur = _parse_photo_datetime(cur_dt_str)
    dt_orig = _parse_photo_datetime(orig_dt_str)
    if dt_cur and dt_orig:
        return int(round((dt_cur - dt_orig).total_seconds()))
    return 0


def _apply_date_shift_to_meta(meta: Dict[str, Any], offset_sec: int) -> None:
    """新規分離レコードに日時シフト補正が引き継がれるよう date_taken / original_date_taken を補正する"""
    if offset_sec == 0:
        return
    base_dt_str = str(meta.get("date_taken") or "").strip()
    base_dt = _parse_photo_datetime(base_dt_str)
    if base_dt is None:
        return
    from datetime import timedelta
    shifted = base_dt + timedelta(seconds=offset_sec)
    meta["original_date_taken"] = base_dt.strftime("%Y-%m-%d %H:%M:%S")
    meta["date_taken"] = shifted.strftime("%Y-%m-%d %H:%M:%S")
    meta["year_month"] = shifted.strftime("%Y-%m")


def repair_mismerged_burst_links(
    directory_path: Optional[str] = None,
    recursive: bool = True,
    create_backup: bool = False,
    progress_callback: Optional[Callable[[int, int, str], None]] = None,
    backup_prefix: str = "library_backup",
) -> Dict[str, Any]:
    """
    複数フォルダ・同一フォルダに誤って1つの photo_id へ統合された別コマ画像を、
    バイナリサンプリングハッシュの照合によって別個の photos レコードへ分離・復元する（べき等）。
    """
    from ..scanner import compute_file_sample_hash, extract_metadata, resolve_portable_path

    candidate_pids: List[int] = []
    candidate_records: List[Tuple[int, Dict[str, Any], List[Dict[str, Any]]]] = []
    with get_connection() as conn:
        cursor = conn.cursor()
        if directory_path:
            eff_vsn = None
            try:
                from ..volume_info import get_volume_info
                vi = get_volume_info(directory_path)
                if vi and vi.get("serial"):
                    eff_vsn = str(vi["serial"]).strip() or None
            except Exception:
                eff_vsn = None
            dir_sql, dir_params = _directory_filter_sql_with_vsn(
                directory_path,
                eff_vsn,
                recursive=recursive,
                column_name="pl.directory_path",
                vsn_column="pl.volume_serial",
                rel_dir_column="pl.rel_dir",
            )
            cursor.execute(
                f"""
                SELECT DISTINCT p.id
                FROM photos p
                INNER JOIN photo_links pl ON pl.photo_id = p.id
                WHERE ({dir_sql})
                  AND (p.content_key IS NULL OR (p.content_key NOT LIKE 'hash:%' AND p.content_key NOT LIKE '%|h:%'))
                  AND (SELECT COUNT(*) FROM photo_links pl_all WHERE pl_all.photo_id = p.id) > 1
                ORDER BY p.id ASC
                """,
                dir_params,
            )
        else:
            cursor.execute(
                """
                SELECT p.id
                FROM photos p
                INNER JOIN photo_links pl ON pl.photo_id = p.id
                WHERE (p.content_key IS NULL OR (p.content_key NOT LIKE 'hash:%' AND p.content_key NOT LIKE '%|h:%'))
                GROUP BY p.id
                HAVING COUNT(pl.id) > 1
                ORDER BY p.id ASC
                """
            )
        candidate_pids = [int(r["id"]) for r in cursor.fetchall()]

        for orig_pid in candidate_pids:
            cursor.execute("SELECT * FROM photos WHERE id = ?", (orig_pid,))
            orig_row = cursor.fetchone()
            if not orig_row:
                continue
            cursor.execute(
                "SELECT * FROM photo_links WHERE photo_id = ? ORDER BY is_primary DESC, id ASC",
                (orig_pid,),
            )
            links = [dict(r) for r in cursor.fetchall()]
            if len(links) <= 1:
                continue
            candidate_records.append((orig_pid, dict(orig_row), links))

    if not candidate_records:
        return {
            "checked_photos": len(candidate_pids),
            "split_source_photos": 0,
            "restored_photos": 0,
            "moved_links": 0,
            "affected_dirs": [],
            "backup_filename": "",
        }

    # フェーズA: DB接続を握らずにオンライン実ファイルのサンプルハッシュを照合・分類する
    classified_items: List[Tuple[int, Dict[str, Any], List[Dict[str, Any]], Dict[str, Any], Dict[str, List[Tuple[Dict[str, Any], Any]]], List[Dict[str, Any]]]] = []
    has_split_target = False
    total_cand = len(candidate_records)
    for idx, (orig_pid, orig_photo, links) in enumerate(candidate_records, start=1):
        if progress_callback:
            try:
                progress_callback(idx, total_cand, orig_photo.get("file_name") or str(orig_pid))
            except Exception:
                pass

        hash_buckets: Dict[str, List[Tuple[Dict[str, Any], Any]]] = {}
        offline_links: List[Dict[str, Any]] = []
        primary_link = links[0]
        for lk in links:
            if int(lk.get("is_primary") or 0) == 1:
                primary_link = lk
                break

        for lk in links:
            clean_fp = _strip_vsn_prefix_raw(lk.get("file_path"))
            vsn_val = (lk.get("volume_serial") or "").strip() or None
            if not clean_fp or str(lk.get("file_path") or "").startswith("vsn://"):
                offline_links.append(lk)
                continue
            res_p, is_on = resolve_portable_path(clean_fp, expected_serial=vsn_val)
            if not is_on or not res_p or not os.path.isfile(str(res_p)):
                offline_links.append(lk)
                continue
            sample_h = compute_file_sample_hash(res_p)
            if not sample_h:
                offline_links.append(lk)
                continue
            hash_buckets.setdefault(sample_h, []).append((lk, res_p))

        if len(hash_buckets) == 0:
            continue
        if len(hash_buckets) >= 2:
            has_split_target = True
        classified_items.append((orig_pid, orig_photo, links, primary_link, hash_buckets, offline_links))

    if not classified_items:
        return {
            "checked_photos": len(candidate_pids),
            "split_source_photos": 0,
            "restored_photos": 0,
            "moved_links": 0,
            "affected_dirs": [],
            "backup_filename": "",
        }

    # フェーズB: 分離対象がある場合のみトランザクション開始前に事前バックアップを取得する（接続破壊を完全防止）
    backup_filename = ""
    if create_backup and has_split_target:
        from .stats import backup_database
        bk_res = backup_database(max_backups=5, prefix=backup_prefix)
        backup_filename = str(bk_res.get("filename") or "")

    split_source_count = 0
    restored_count = 0
    moved_links_count = 0
    affected_dirs: Set[str] = set()

    # フェーズC: DB書き込みトランザクションを一気に実行する
    with get_connection() as conn:
        cursor = conn.cursor()

        for orig_pid, orig_photo, _links, primary_link, hash_buckets, offline_links in classified_items:
            # すべてのオンラインリンクが同一ハッシュであれば真の重複と確定し、|h: 刻印のみで終了
            if len(hash_buckets) == 1:
                only_hash, only_items = next(iter(hash_buckets.items()))
                base_ck = _strip_ckey_hash_suffix(orig_photo.get("content_key")) or _compute_content_key(orig_photo)
                new_ck = (
                    orig_photo.get("content_key")
                    if str(orig_photo.get("content_key") or "").startswith("hash:")
                    else (f"{base_ck}|h:{only_hash}" if base_ck else None)
                )
                first_lk, first_path = only_items[0]
                bseq = orig_photo.get("burst_seq")
                if bseq is None:
                    bseq = _extract_burst_seq_direct(first_path, orig_photo.get("subsec_time"))
                cursor.execute(
                    """
                    UPDATE photos
                    SET content_key = COALESCE(?, content_key),
                        burst_seq = COALESCE(burst_seq, ?)
                    WHERE id = ?
                    """,
                    (new_ck, bseq, orig_pid),
                )
                continue

            split_source_count += 1

            # 残留バケット（keeper_hash）を優先順位に従って選定
            keeper_hash: Optional[str] = None
            primary_id = int(primary_link["id"])
            for h_val, items in hash_buckets.items():
                if any(int(lk["id"]) == primary_id for lk, _ in items):
                    keeper_hash = h_val
                    break
            if keeper_hash is None:
                pri_fname_low = str(primary_link.get("file_name") or "").lower()
                for h_val, items in hash_buckets.items():
                    if pri_fname_low and any(str(lk.get("file_name") or "").lower() == pri_fname_low for lk, _ in items):
                        keeper_hash = h_val
                        break
            if keeper_hash is None:
                keeper_hash = next(iter(hash_buckets.keys()))

            keeper_items = hash_buckets[keeper_hash]
            keeper_names_low = {str(lk.get("file_name") or "").lower() for lk, _ in keeper_items if lk.get("file_name")}
            other_hashes = [h for h in hash_buckets.keys() if h != keeper_hash]

            # 各バケットへオフラインリンク（別ドライブの同名バックアップ等）をファイル名で割り当て
            bucket_offline_map: Dict[str, List[Dict[str, Any]]] = {h: [] for h in other_hashes}
            name_to_other_hashes: Dict[str, List[str]] = {}
            for h_val in other_hashes:
                for lk, _ in hash_buckets[h_val]:
                    fn_low = str(lk.get("file_name") or "").lower()
                    if fn_low:
                        name_to_other_hashes.setdefault(fn_low, []).append(h_val)

            for off_lk in offline_links:
                fn_low = str(off_lk.get("file_name") or "").lower()
                if not fn_low or fn_low in keeper_names_low:
                    continue
                matched_h = list(dict.fromkeys(name_to_other_hashes.get(fn_low, [])))
                if len(matched_h) == 1:
                    bucket_offline_map[matched_h[0]].append(off_lk)

            # 手動タグの取得（分離後の各コマへイベントタグ等を継承、AI由来やサムネイル・評価は非共有）
            cursor.execute(
                """
                SELECT tag, source, confidence
                FROM photo_tags
                WHERE photo_id = ? AND COALESCE(source, 'manual') != 'ai'
                """,
                (orig_pid,),
            )
            manual_tags = cursor.fetchall()
            shift_sec = _compute_date_shift_offset(orig_photo)

            # 誤統合元のサムネイルが別コマ由来になっている恐れがあるため一旦クリアしてクリーン再生成させる
            cursor.execute("DELETE FROM thumbnails WHERE photo_id = ?", (orig_pid,))

            # 元 photo_id（keeper バケット）のメタデータと content_key を確定更新
            keeper_first_lk, keeper_first_path = keeper_items[0]
            try:
                k_meta = extract_metadata(keeper_first_path)
            except Exception as ex_err:
                logger.debug(f"keeper メタデータ再取得スキップ ({keeper_first_path}): {ex_err}")
                k_meta = {}

            k_clean = _sanitize_photo_data({**orig_photo, **k_meta}) if k_meta else dict(orig_photo)
            _apply_date_shift_to_meta(k_clean, shift_sec)
            k_ck_base = _compute_content_key(k_clean) or _strip_ckey_hash_suffix(orig_photo.get("content_key"))
            k_ckey = f"{k_ck_base}|h:{keeper_hash}" if (k_ck_base and not str(k_ck_base).startswith("hash:")) else k_ck_base
            k_bseq = k_meta.get("burst_seq") if k_meta else orig_photo.get("burst_seq")
            if k_bseq is None:
                k_bseq = _extract_burst_seq_direct(keeper_first_path, k_clean.get("subsec_time"))

            cursor.execute(
                """
                UPDATE photos
                SET width = COALESCE(?, width),
                    height = COALESCE(?, height),
                    exposure_bias = COALESCE(?, exposure_bias),
                    shutter_speed = COALESCE(?, shutter_speed),
                    f_number = COALESCE(?, f_number),
                    iso = COALESCE(?, iso),
                    focal_length = COALESCE(?, focal_length),
                    lens_model = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE lens_model END,
                    subsec_time = ?,
                    burst_seq = ?,
                    content_key = COALESCE(?, content_key),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (
                    k_meta.get("width") if k_meta else None,
                    k_meta.get("height") if k_meta else None,
                    k_meta.get("exposure_bias") if k_meta else None,
                    k_meta.get("shutter_speed") if k_meta else None,
                    k_meta.get("f_number") if k_meta else None,
                    k_meta.get("iso") if k_meta else None,
                    k_meta.get("focal_length") if k_meta else None,
                    k_meta.get("lens_model") if k_meta else None,
                    k_meta.get("lens_model") if k_meta else None,
                    k_meta.get("lens_model") if k_meta else None,
                    k_clean.get("subsec_time"),
                    k_bseq,
                    k_ckey,
                    orig_pid,
                ),
            )
            for k_lk, _ in keeper_items:
                if k_lk.get("directory_path"):
                    affected_dirs.add(_strip_vsn_prefix_raw(k_lk["directory_path"]))

            # 各分離バケットごとに新規 photo_id を発行しリンクを移行
            for split_hash in other_hashes:
                split_items = hash_buckets[split_hash]
                first_split_lk, first_split_path = split_items[0]
                try:
                    s_meta = extract_metadata(first_split_path)
                except Exception as ex_err:
                    logger.warning(f"分離コマ メタデータ抽出失敗 ({first_split_path}): {ex_err}")
                    s_meta = {
                        "file_path": _strip_vsn_prefix_raw(first_split_lk.get("file_path")),
                        "file_name": first_split_lk.get("file_name"),
                        "directory_path": _strip_vsn_prefix_raw(first_split_lk.get("directory_path")),
                        "file_size": orig_photo.get("file_size") or 0,
                        "file_mtime": first_split_lk.get("file_mtime"),
                        "date_taken": orig_photo.get("date_taken"),
                        "camera_model": orig_photo.get("camera_model"),
                    }

                s_meta["volume_serial"] = (first_split_lk.get("volume_serial") or "").strip() or None
                s_meta["paired_raw_path"] = first_split_lk.get("paired_raw_path")
                s_meta["rating"] = 0
                s_meta["is_favorite"] = 0
                if s_meta.get("burst_seq") is None:
                    s_meta["burst_seq"] = _extract_burst_seq_direct(first_split_path, s_meta.get("subsec_time"))

                s_clean = _sanitize_photo_data(s_meta)
                _apply_date_shift_to_meta(s_clean, shift_sec)
                s_ck_base = _compute_content_key(s_clean) or _strip_ckey_hash_suffix(orig_photo.get("content_key"))
                if s_ck_base and not str(s_ck_base).startswith("hash:") and not s_meta.get("content_hash"):
                    s_clean["content_key"] = f"{s_ck_base}|h:{split_hash}"
                else:
                    s_clean["content_key"] = s_ck_base

                cursor.execute(
                    """
                    INSERT INTO photos (
                        file_path, file_name, directory_path, file_size, file_mtime,
                        width, height, date_taken, original_date_taken, year_month, camera_model, rating,
                        exposure_bias, shutter_speed, f_number, iso, focal_length, lens_model,
                        subsec_time, burst_seq,
                        is_raw, raw_format, paired_raw_path, volume_serial,
                        latitude, longitude, gps_source, country, state, city,
                        content_key, link_count, is_unlinked, has_xmp
                    ) VALUES (
                        :file_path, :file_name, :directory_path, :file_size, :file_mtime,
                        :width, :height, :date_taken, :original_date_taken, :year_month, :camera_model, 0,
                        :exposure_bias, :shutter_speed, :f_number, :iso, :focal_length, :lens_model,
                        :subsec_time, :burst_seq,
                        :is_raw, :raw_format, :paired_raw_path, :volume_serial,
                        :latitude, :longitude, :gps_source, :country, :state, :city,
                        :content_key, 1, 0, COALESCE(:has_xmp, 0)
                    )
                    """,
                    s_clean,
                )
                new_pid = int(cursor.lastrowid or 0)
                restored_count += 1

                links_to_move = [lk for lk, _ in split_items] + bucket_offline_map.get(split_hash, [])
                move_ids = [int(lk["id"]) for lk in links_to_move]
                rep_move_id = int(first_split_lk["id"])
                ph_m = ",".join(["?"] * len(move_ids))
                cursor.execute(
                    f"""
                    UPDATE photo_links
                    SET photo_id = ?,
                        is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id IN ({ph_m})
                    """,
                    [new_pid, rep_move_id] + move_ids,
                )
                moved_links_count += len(move_ids)

                if manual_tags:
                    cursor.executemany(
                        """
                        INSERT OR IGNORE INTO photo_tags (photo_id, tag, source, confidence)
                        VALUES (?, ?, ?, ?)
                        """,
                        [(new_pid, tr["tag"], tr["source"] or "manual", tr["confidence"] if tr["confidence"] is not None else 1.0) for tr in manual_tags],
                    )

                _sync_photo_links_state(cursor, new_pid, preferred_link_id=rep_move_id)
                for lk in links_to_move:
                    if lk.get("directory_path"):
                        affected_dirs.add(_strip_vsn_prefix_raw(lk["directory_path"]))

            _sync_photo_links_state(cursor, orig_pid, preferred_link_id=int(keeper_first_lk["id"]))

        conn.commit()

    return {
        "checked_photos": len(candidate_pids),
        "split_source_photos": split_source_count,
        "restored_photos": restored_count,
        "moved_links": moved_links_count,
        "affected_dirs": sorted(affected_dirs),
        "backup_filename": backup_filename,
    }


def backfill_missing_burst_seq(
    directory_path: Optional[str] = None,
    recursive: bool = True,
    skip_cloud_placeholders: bool = False,
) -> Dict[str, Any]:
    """
    subsec_time を持たず burst_seq が未設定（NULL）の写真のうち、
    同一ディレクトリ内に近接時刻（±2秒以内）の他写真が存在する連写候補について MakerNote から burst_seq を補完する。
    """
    from ..makernote_seq import extract_makernote_burst_seq
    from ..scanner import resolve_portable_path
    from ..shell_thumbnail import is_cloud_or_ondemand_path

    candidates: List[Dict[str, Any]] = []
    with get_connection() as conn:
        cursor = conn.cursor()
        if directory_path:
            eff_vsn = None
            try:
                from ..volume_info import get_volume_info
                vi = get_volume_info(directory_path)
                if vi and vi.get("serial"):
                    eff_vsn = str(vi["serial"]).strip() or None
            except Exception:
                eff_vsn = None
            dir_sql, dir_params = _directory_filter_sql_with_vsn(
                directory_path,
                eff_vsn,
                recursive=recursive,
                column_name="pl.directory_path",
                vsn_column="pl.volume_serial",
                rel_dir_column="pl.rel_dir",
            )
            cursor.execute(
                f"""
                SELECT DISTINCT p.id, pl.file_path, pl.directory_path, pl.volume_serial, p.date_taken
                FROM photos p
                INNER JOIN photo_links pl ON pl.photo_id = p.id
                WHERE ({dir_sql})
                  AND IFNULL(p.is_unlinked, 0) = 0
                  AND (p.subsec_time IS NULL OR p.subsec_time = '')
                  AND p.burst_seq IS NULL
                  AND p.date_taken IS NOT NULL AND p.date_taken != ''
                ORDER BY pl.directory_path ASC, p.date_taken ASC, p.id ASC
                """,
                dir_params,
            )
            missing_rows = [dict(r) for r in cursor.fetchall()]
        else:
            cursor.execute(
                """
                SELECT p.id, p.file_path, p.directory_path, p.volume_serial, p.date_taken
                FROM photos p
                WHERE IFNULL(p.is_unlinked, 0) = 0
                  AND (p.subsec_time IS NULL OR p.subsec_time = '')
                  AND p.burst_seq IS NULL
                  AND p.date_taken IS NOT NULL AND p.date_taken != ''
                ORDER BY p.directory_path ASC, p.date_taken ASC, p.id ASC
                """
            )
            missing_rows = [dict(r) for r in cursor.fetchall()]

        if not missing_rows:
            return {"probed": 0, "updated": 0, "seq_found": 0, "affected_dirs": []}

        # 対象ディレクトリの時刻隣接判定（±2秒以内に他写真がいる場合のみ実ファイルを読む）
        target_dirs = sorted({str(r["directory_path"]) for r in missing_rows if r.get("directory_path")})
        dir_ts_map: Dict[str, List[Tuple[float, int]]] = {}
        for i in range(0, len(target_dirs), 300):
            d_chunk = target_dirs[i:i + 300]
            ph = ",".join(["?"] * len(d_chunk))
            cursor.execute(
                f"""
                SELECT pl.photo_id, pl.directory_path, p.date_taken
                FROM photo_links pl
                INNER JOIN photos p ON pl.photo_id = p.id
                WHERE pl.directory_path IN ({ph})
                  AND IFNULL(p.is_unlinked, 0) = 0
                  AND p.date_taken IS NOT NULL AND p.date_taken != ''
                """,
                d_chunk,
            )
            for tr in cursor.fetchall():
                d_str = str(tr["directory_path"] or "")
                dt_obj = _parse_photo_datetime(tr["date_taken"])
                if d_str and dt_obj is not None:
                    dir_ts_map.setdefault(d_str.lower(), []).append((dt_obj.timestamp(), int(tr["photo_id"])))

        for d_key in dir_ts_map:
            dir_ts_map[d_key].sort(key=lambda x: x[0])

        import bisect
        for r in missing_rows:
            d_key = str(r.get("directory_path") or "").lower()
            dt_obj = _parse_photo_datetime(r.get("date_taken"))
            if not d_key or dt_obj is None:
                continue
            ts = dt_obj.timestamp()
            ts_list = dir_ts_map.get(d_key, [])
            if len(ts_list) <= 1:
                continue
            lo = bisect.bisect_left(ts_list, (ts - 2.0, -1))
            hi = bisect.bisect_right(ts_list, (ts + 2.0, 10**12))
            has_neighbor = any(pid_n != int(r["id"]) for _, pid_n in ts_list[lo:hi])
            if has_neighbor:
                candidates.append(r)

    if not candidates:
        return {"probed": 0, "updated": 0, "seq_found": 0, "affected_dirs": []}

    updates: List[Tuple[int, int]] = []
    seq_found = 0
    affected_dirs: Set[str] = set()

    for r in candidates:
        fp = _strip_vsn_prefix_raw(r.get("file_path"))
        if not fp or str(r.get("file_path") or "").startswith("vsn://"):
            continue
        vsn = (r.get("volume_serial") or "").strip() or None
        res_p, is_on = resolve_portable_path(fp, expected_serial=vsn)
        if not is_on or not res_p or not os.path.isfile(str(res_p)):
            continue
        if skip_cloud_placeholders and is_cloud_or_ondemand_path(res_p):
            continue
        bseq = extract_makernote_burst_seq(res_p)
        updates.append((int(bseq), int(r["id"])))
        if bseq > 0:
            seq_found += 1
            if r.get("directory_path"):
                affected_dirs.add(_strip_vsn_prefix_raw(r["directory_path"]))

    if updates:
        with get_connection() as conn:
            conn.executemany("UPDATE photos SET burst_seq = ? WHERE id = ?", updates)
            conn.commit()

    return {
        "probed": len(candidates),
        "updated": len(updates),
        "seq_found": seq_found,
        "affected_dirs": sorted(affected_dirs),
    }


def find_legacy_invalid_burst_dirs(
    directory_path: Optional[str] = None,
    recursive: bool = True,
) -> List[str]:
    """
    第3優先（subsec_time 無し ＆ burst_seq <= 0）のまま旧仕様で 'burst' スタック化されている
    ディレクトリパス一覧を返す。正常時はファイルI/Oゼロで空リストを返す。
    """
    with get_connection() as conn:
        cursor = conn.cursor()
        if directory_path:
            eff_vsn = None
            try:
                from ..volume_info import get_volume_info
                vi = get_volume_info(directory_path)
                if vi and vi.get("serial"):
                    eff_vsn = str(vi["serial"]).strip() or None
            except Exception:
                eff_vsn = None
            dir_sql, dir_params = _directory_filter_sql_with_vsn(
                directory_path,
                eff_vsn,
                recursive=recursive,
                column_name="pl.directory_path",
                vsn_column="pl.volume_serial",
                rel_dir_column="pl.rel_dir",
            )
            cursor.execute(
                f"""
                SELECT DISTINCT pl.directory_path
                FROM photos p
                INNER JOIN photo_links pl ON pl.photo_id = p.id
                WHERE ({dir_sql})
                  AND IFNULL(p.is_unlinked, 0) = 0
                  AND p.stack_type = 'burst'
                  AND (p.subsec_time IS NULL OR p.subsec_time = '')
                  AND COALESCE(p.burst_seq, 0) <= 0
                  AND LOWER(COALESCE(p.file_name, '')) NOT LIKE 'thmod_%'
                """,
                dir_params,
            )
        else:
            cursor.execute(
                """
                SELECT DISTINCT directory_path
                FROM photos
                WHERE IFNULL(is_unlinked, 0) = 0
                  AND stack_type = 'burst'
                  AND (subsec_time IS NULL OR subsec_time = '')
                  AND COALESCE(burst_seq, 0) <= 0
                  AND LOWER(COALESCE(file_name, '')) NOT LIKE 'thmod_%'
                """
            )
        return sorted({_strip_vsn_prefix_raw(r[0]) for r in cursor.fetchall() if r[0]})


def run_burst_integrity_repair(
    directory_path: Optional[str] = None,
    recursive: bool = True,
    create_backup: bool = True,
    skip_cloud_placeholders: bool = False,
    is_background_migration: bool = False,
) -> Dict[str, Any]:
    """
    誤統合リンクの分離復元・burst_seq補完・不正スタック解消を一括実行する総合修復関数。
    手動全体修復時は事前バックアップを1回作成し、バックグラウンド移行時は分離発生時のみ別プレフィックスで保存する。
    """
    from .stacks import recalculate_stacks, recalculate_stacks_for_directories

    backup_filename = ""
    if create_backup and not is_background_migration and directory_path is None:
        from .stats import backup_database
        bk_res = backup_database(max_backups=5, prefix="library_backup")
        backup_filename = str(bk_res.get("filename") or "")

    repair_res = repair_mismerged_burst_links(
        directory_path=directory_path,
        recursive=recursive,
        create_backup=bool(create_backup and is_background_migration),
        backup_prefix="library_pre_burst_repair" if is_background_migration else "library_backup",
    )
    if not backup_filename and repair_res.get("backup_filename"):
        backup_filename = str(repair_res["backup_filename"])

    bf_res = backfill_missing_burst_seq(
        directory_path=directory_path,
        recursive=recursive,
        skip_cloud_placeholders=skip_cloud_placeholders,
    )
    legacy_dirs = find_legacy_invalid_burst_dirs(directory_path=directory_path, recursive=recursive)

    affected_dirs = sorted(
        set(repair_res.get("affected_dirs") or [])
        | set(bf_res.get("affected_dirs") or [])
        | set(legacy_dirs)
    )

    stacks_rebuilt = 0
    if directory_path is None:
        # 全体修復時は古いルールで誤作成された duplicate / burst スタックも含めて完全再構築
        with get_connection() as conn:
            has_legacy_dup = conn.execute(
                """
                SELECT 1 FROM photos
                WHERE stack_type = 'duplicate'
                  AND (content_key IS NULL OR (content_key NOT LIKE 'hash:%' AND content_key NOT LIKE '%|h:%'))
                  AND (subsec_time IS NULL OR subsec_time = '')
                LIMIT 1
                """
            ).fetchone() is not None
        if repair_res["restored_photos"] > 0 or bf_res["seq_found"] > 0 or legacy_dirs or has_legacy_dup:
            stacks_rebuilt = recalculate_stacks(None, recursive=True)
    elif affected_dirs:
        stacks_rebuilt = recalculate_stacks_for_directories(affected_dirs, recursive=False)

    if repair_res["restored_photos"] > 0 or bf_res["seq_found"] > 0 or affected_dirs or stacks_rebuilt > 0:
        clear_folders_fs_cache()
        invalidate_fast_cache()

    return {
        **repair_res,
        "backup_filename": backup_filename,
        "burst_seq_probed": bf_res["probed"],
        "burst_seq_updated": bf_res["updated"],
        "burst_seq_found": bf_res["seq_found"],
        "legacy_burst_dirs": len(legacy_dirs),
        "stacks_rebuilt": stacks_rebuilt,
    }
