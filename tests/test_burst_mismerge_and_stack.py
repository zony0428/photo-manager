"""
同一秒・32KB境界パディング画像の誤統合防止、MakerNote burst_seq 抽出、
連写スタック3段階優先ルール、ソート順、および既存DB誤統合修復ツールの網羅テスト。
本番の cache/library.db や Tetheract_Mobile.html には一切触れず、一時ディレクトリ上で検証する。
"""

import io
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from server import (  # noqa: E402
    field_log_store,
    lan_access,
    mobile_bundle,
    mobile_delta,
    scanner as scanner_mod,
    security as security_mod,
    storage_manager,
)
from server.app import _API_PHOTOS_RESPONSE_CACHE, app  # noqa: E402
from server.database import (  # noqa: E402
    add_ai_tags_to_photo,
    add_tag_to_photo,
    close_all_connections,
    get_connection,
    get_photo_by_id,
    get_photos,
    get_thumbnail,
    initialize_database,
    recalculate_duplicate_stacks,
    recalculate_stacks,
    repair_mismerged_burst_links,
    run_burst_integrity_repair,
    save_thumbnail,
    switch_database_path,
    update_rating,
    upsert_photo,
)
from server.database import connection as db_conn_mod  # noqa: E402
from server.database.stacks import get_stack_detail  # noqa: E402
from server.makernote_seq import (  # noqa: E402
    extract_burst_seq_from_exif_or_bytes,
    extract_makernote_burst_seq,
)
from server.security import (  # noqa: E402
    configure_security_level,
    initialize_security_state,
    set_instance_file_for_test,
)


def _pack_tag_entry(tag: int, typ: int, cnt: int, val_or_off: int, endian: str = "<") -> bytes:
    """TIFF IFD エントリ（12バイト）を組み立てる"""
    if typ == 3 and cnt == 1:
        val_bytes = struct.pack(endian + "H", val_or_off) + b"\x00\x00"
        return struct.pack(endian + "HHI", tag, typ, cnt) + val_bytes
    if typ == 4 and cnt == 1:
        val_bytes = struct.pack(endian + "I", val_or_off)
        return struct.pack(endian + "HHI", tag, typ, cnt) + val_bytes
    return struct.pack(endian + "HHII", tag, typ, cnt, val_or_off)


def _build_sony_makernote(seq_num: int, with_header: bool = True, endian: str = "<") -> bytes:
    """Sony MakerNote（Tag 0xB04A SequenceNumber）バイナリを生成する"""
    entry = _pack_tag_entry(0xB04A, 3, 1, seq_num, endian=endian)
    ifd = struct.pack(endian + "H", 1) + entry + struct.pack(endian + "I", 0)
    return (b"SONY DSC \x00\x00\x00" + ifd) if with_header else ifd


def _build_fuji_makernote(seq_num: int) -> bytes:
    """Fujifilm MakerNote（Tag 0x1101 SequenceNumber, LE）バイナリを生成する"""
    entry = _pack_tag_entry(0x1101, 3, 1, seq_num, endian="<")
    ifd = struct.pack("<H", 1) + entry + struct.pack("<I", 0)
    return b"FUJIFILM" + struct.pack("<I", 12) + ifd


def _build_pana_makernote(seq_num: int) -> bytes:
    """Panasonic MakerNote（Tag 0x002B SequenceNumber, LE ULONG）バイナリを生成する"""
    entry = _pack_tag_entry(0x002B, 4, 1, seq_num, endian="<")
    ifd = struct.pack("<H", 1) + entry + struct.pack("<I", 0)
    return b"Panasonic\x00\x00\x00" + ifd


def _make_padded_sony_jpeg(
    color: tuple[int, int, int],
    date_taken_exif: str = "2026:10:04 10:15:30",
    seq_num: int | None = None,
    make: str = "SONY",
    model: str = "ILCE-6500",
    subsec: str | None = None,
    padded_size: int = 65536,
) -> bytes:
    """
    指定色の模様JPEGを生成し、EXIF（DateTimeOriginal, Make/Model, 任意でSubSec/MakerNote）を埋め込み、
    指定バイト数（既定64KB=32KB境界）へゼロパディングしたバイト列を返す。
    """
    img = Image.new("RGB", (96, 96), color=color)
    px = img.load()
    r0, g0, b0 = color
    for y in range(0, 96, 4):
        for x in range(0, 96, 4):
            px[x, y] = ((r0 + x * 3) % 256, (g0 + y * 5) % 256, (b0 + x + y) % 256)

    exif = img.getexif()
    exif[0x010F] = make
    exif[0x0110] = model
    exif_ifd: dict[int, object] = {0x9003: date_taken_exif}
    if subsec:
        exif_ifd[0x9291] = subsec
    if seq_num is not None:
        exif_ifd[0x927C] = _build_sony_makernote(seq_num, with_header=True)
    exif[0x8769] = exif_ifd

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92, exif=exif.tobytes())
    raw = buf.getvalue()
    if len(raw) < padded_size:
        raw = raw + (b"\x00" * (padded_size - len(raw)))
    return raw


class TestBurstMismergeAndStack(unittest.TestCase):
    """32KB境界パディング誤統合防止・MakerNote・スタック3優先・DB修復の検証"""

    @classmethod
    def setUpClass(cls) -> None:
        cls._temp_dir = tempfile.TemporaryDirectory()
        cls.tmp_root = Path(cls._temp_dir.name)
        cls.tmp_cache = cls.tmp_root / "cache"
        cls.tmp_loome = cls.tmp_root / "Loome"
        cls.tmp_cache.mkdir(parents=True, exist_ok=True)
        cls.tmp_loome.mkdir(parents=True, exist_ok=True)

        cls._orig = {
            "db_path": db_conn_mod.DB_PATH,
            "cache_dir": db_conn_mod.CACHE_DIR,
            "pbkdf2": security_mod.PBKDF2_ITERATIONS,
            "derive_defaults": security_mod.derive_kek.__defaults__,
            "lan_auth_file": lan_access._LAN_AUTH_FILE,
            "lan_paired": lan_access._lan_paired,
            "standalone_html": mobile_bundle.STANDALONE_HTML_PATH,
            "delta_db": mobile_delta.DELTA_DB_PATH,
            "locker_state": mobile_delta.LOCKER_STATE_PATH,
            "loome_dir": storage_manager.LOOME_DIR,
            "storage_dir": storage_manager.STORAGE_DIR,
            "legacy_dir": storage_manager.LEGACY_STORAGE_DIR,
            "field_logs_dir": field_log_store.FIELD_LOGS_DIR,
        }

        security_mod.PBKDF2_ITERATIONS = 1_000
        security_mod.derive_kek.__defaults__ = (1_000,)

        lan_access._LAN_AUTH_FILE = cls.tmp_cache / ".mobile_lan_auth.json"
        mobile_bundle.STANDALONE_HTML_PATH = cls.tmp_root / "Tetheract_Mobile.html"
        mobile_delta.DELTA_DB_PATH = cls.tmp_cache / "mobile_delta.db"
        mobile_delta.LOCKER_STATE_PATH = cls.tmp_cache / "mobile_locker_state.json"
        storage_manager.LOOME_DIR = cls.tmp_loome
        storage_manager.STORAGE_DIR = cls.tmp_loome
        storage_manager.LEGACY_STORAGE_DIR = cls.tmp_root / "legacy_storage_unused"
        field_log_store.FIELD_LOGS_DIR = cls.tmp_cache / "field_logs"

        cls.test_db_path = cls.tmp_cache / "burst_test_library.db"
        db_conn_mod.CACHE_DIR = cls.tmp_cache
        set_instance_file_for_test(cls.tmp_root / ".tetheract_instance_burst")
        switch_database_path(cls.test_db_path)
        initialize_database(fast_boot=True)
        initialize_security_state(force_reload=True)
        cls.local_client = TestClient(app, base_url="http://127.0.0.1:8088")

    @classmethod
    def tearDownClass(cls) -> None:
        import gc
        try:
            cls.local_client.close()
        except Exception:
            pass
        close_all_connections()
        gc.collect()
        set_instance_file_for_test(None)
        switch_database_path(cls._orig["db_path"])
        db_conn_mod.CACHE_DIR = cls._orig["cache_dir"]

        security_mod.PBKDF2_ITERATIONS = cls._orig["pbkdf2"]
        security_mod.derive_kek.__defaults__ = cls._orig["derive_defaults"]
        lan_access._LAN_AUTH_FILE = cls._orig["lan_auth_file"]
        lan_access._lan_paired = cls._orig["lan_paired"]
        mobile_bundle.STANDALONE_HTML_PATH = cls._orig["standalone_html"]
        mobile_delta.DELTA_DB_PATH = cls._orig["delta_db"]
        mobile_delta.LOCKER_STATE_PATH = cls._orig["locker_state"]
        storage_manager.LOOME_DIR = cls._orig["loome_dir"]
        storage_manager.STORAGE_DIR = cls._orig["storage_dir"]
        storage_manager.LEGACY_STORAGE_DIR = cls._orig["legacy_dir"]
        field_log_store.FIELD_LOGS_DIR = cls._orig["field_logs_dir"]
        cls._temp_dir.cleanup()

    def setUp(self) -> None:
        if security_mod.get_current_security_level() != 0:
            configure_security_level(0, current_password="BurstTestPass99")
        _API_PHOTOS_RESPONSE_CACHE.clear()
        with get_connection() as conn:
            conn.execute("DELETE FROM photo_tags")
            conn.execute("DELETE FROM thumbnails")
            conn.execute("DELETE FROM photo_links")
            conn.execute("DELETE FROM photos")
            conn.execute("DELETE FROM scan_roots")
            conn.execute("DELETE FROM volumes")
            conn.commit()

    def test_01_sony_32kb_padded_same_second_no_mismerge_and_distinct_thumbs(self) -> None:
        """同一秒・完全同一サイズ(64KBパディング)・SubSecなしの別画像が誤統合されず、真のコピーのみ正確に統合されること"""
        dir_a = self.tmp_root / "101MSDCF"
        dir_b = self.tmp_root / "BackupMSDCF"
        dir_a.mkdir(parents=True, exist_ok=True)
        dir_b.mkdir(parents=True, exist_ok=True)

        f1 = dir_a / "DSC09634.JPG"
        f2 = dir_a / "DSC09635.JPG"
        f3 = dir_a / "DSC09636.JPG"
        f1.write_bytes(_make_padded_sony_jpeg((20, 40, 200), seq_num=1, padded_size=65536))
        f2.write_bytes(_make_padded_sony_jpeg((220, 40, 20), seq_num=2, padded_size=65536))
        f3.write_bytes(_make_padded_sony_jpeg((20, 210, 40), seq_num=3, padded_size=65536))
        self.assertEqual(f1.stat().st_size, 65536)
        self.assertEqual(f2.stat().st_size, 65536)
        self.assertEqual(f3.stat().st_size, 65536)

        # まず1枚だけの状態でスキャンし、評価・タグ・サムネイルを確定させる
        (dir_a / "DSC09635.JPG").unlink()
        (dir_a / "DSC09636.JPG").unlink()
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            res1 = scanner_mod.scan_directory(str(dir_a), recursive=False)
        self.assertEqual(res1["added"], 1)
        p1 = get_photos(folder=str(dir_a), stacked=False)[0]
        update_rating(p1["id"], 2)
        add_tag_to_photo(p1["id"], "イベント/MFF2026")
        thumb1 = scanner_mod.ensure_thumbnail(p1["id"], str(f1))

        # 第3優先（subsecなし・MakerNoteなし）の同一秒・同一サイズJPEGは誤継承もスタック化もされないことを検証
        f_p3_a = dir_a / "OTHER_0001.JPG"
        f_p3_b = dir_a / "OTHER_0002.JPG"
        f_p3_a.write_bytes(_make_padded_sony_jpeg((90, 90, 90), "2026:10:04 10:20:00", seq_num=None, model="CAM-X", padded_size=65536))
        f_p3_b.write_bytes(_make_padded_sony_jpeg((140, 140, 140), "2026:10:04 10:20:00", seq_num=None, model="CAM-X", padded_size=65536))
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            res_p3_first = scanner_mod.scan_directory(str(dir_a), recursive=False)
        self.assertEqual(res_p3_first["added"], 2)
        p3_one = [p for p in get_photos(folder=str(dir_a), stacked=False) if p["file_name"] == "OTHER_0001.JPG"][0]
        add_tag_to_photo(p3_one["id"], "単独/タグ非継承チェック")

        # 残りの同一秒・同一64KBの2枚を追加してスキャン -> 誤統合も評価・サムネイルの誤コピーも一切起きないこと
        f2.write_bytes(_make_padded_sony_jpeg((220, 40, 20), seq_num=2, padded_size=65536))
        f3.write_bytes(_make_padded_sony_jpeg((20, 210, 40), seq_num=3, padded_size=65536))
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            res2 = scanner_mod.scan_directory(str(dir_a), recursive=False)
        self.assertEqual(res2["added"], 2)

        all_in_a = [
            p for p in get_photos(folder=str(dir_a), stacked=False, sort_by="date_taken ASC")
            if p["file_name"].startswith("DSC")
        ]
        other_two = [
            p for p in get_photos(folder=str(dir_a), stacked=False, sort_by="file_name ASC")
            if p["file_name"].startswith("OTHER_")
        ]
        self.assertEqual(len(all_in_a), 3)
        self.assertEqual([p["file_name"] for p in all_in_a], ["DSC09634.JPG", "DSC09635.JPG", "DSC09636.JPG"])
        self.assertEqual([p["burst_seq"] for p in all_in_a], [1, 2, 3])
        self.assertEqual(all_in_a[1]["rating"], 0, "別コマへ評価が誤継承されないこと")
        self.assertEqual(all_in_a[2]["rating"], 0)
        self.assertEqual(all_in_a[0]["stack_type"], "burst")
        self.assertEqual(len(other_two), 2, "MakerNoteなしの同一秒・同一サイズ別画像も誤統合されないこと")
        self.assertIsNone(other_two[0]["stack_type"], "第3優先の写真は連写スタック化されないこと")
        self.assertEqual(other_two[1]["tags"], [], "同一秒・同一サイズの非スタック別コマへタグが誤継承されないこと")

        thumb2 = scanner_mod.ensure_thumbnail(all_in_a[1]["id"], str(f2))
        thumb3 = scanner_mod.ensure_thumbnail(all_in_a[2]["id"], str(f3))
        self.assertNotEqual(thumb1, thumb2, "同一サイズ同一秒でも別コマのサムネイルを流用しないこと")
        self.assertNotEqual(thumb2, thumb3)

        # 別フォルダに DSC09635 と DSC09636 の真のバイナリコピーを配置してスキャン -> それぞれ正しい photo_id に統合されること
        (dir_b / "COPY_9635.JPG").write_bytes(f2.read_bytes())
        (dir_b / "COPY_9636.JPG").write_bytes(f3.read_bytes())
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            scanner_mod.scan_directory(str(dir_b), recursive=False)

        with get_connection() as conn:
            total_photos = conn.execute("SELECT COUNT(*) FROM photos").fetchone()[0]
            lk2 = conn.execute("SELECT photo_id FROM photo_links WHERE file_name = 'COPY_9635.JPG'").fetchone()["photo_id"]
            lk3 = conn.execute("SELECT photo_id FROM photo_links WHERE file_name = 'COPY_9636.JPG'").fetchone()["photo_id"]
        self.assertEqual(total_photos, 5)
        self.assertEqual(lk2, all_in_a[1]["id"])
        self.assertEqual(lk3, all_in_a[2]["id"])

    def test_02_makernote_burst_seq_extraction_and_wraparound_stacking(self) -> None:
        """Sony / Fujifilm / Panasonic の MakerNote 連写番号抽出とファイル名一周時の連写スタック順序を検証"""
        # 1. 各メーカーのバイナリ抽出検証
        self.assertEqual(extract_burst_seq_from_exif_or_bytes("SONY", _build_sony_makernote(7, True)), 7)
        self.assertEqual(extract_burst_seq_from_exif_or_bytes("SONY", _build_sony_makernote(12, False)), 12)
        self.assertIsNone(extract_burst_seq_from_exif_or_bytes("SONY", _build_sony_makernote(0xFFFF, True)))
        self.assertEqual(extract_burst_seq_from_exif_or_bytes("FUJIFILM", _build_fuji_makernote(5)), 5)
        self.assertEqual(extract_burst_seq_from_exif_or_bytes("Panasonic", _build_pana_makernote(9)), 9)

        wrap_dir = self.tmp_root / "WrapBurst"
        wrap_dir.mkdir(parents=True, exist_ok=True)
        # 番号一周: DSC09999 (seq=1) -> DSC00001 (seq=2)、さらに同じ時刻に別連写 DSC00002 (seq=1) -> DSC00003 (seq=2)
        (wrap_dir / "DSC09999.JPG").write_bytes(_make_padded_sony_jpeg((30, 30, 200), "2026:10:04 11:00:00", seq_num=1))
        (wrap_dir / "DSC00001.JPG").write_bytes(_make_padded_sony_jpeg((40, 30, 200), "2026:10:04 11:00:00", seq_num=2))
        (wrap_dir / "DSC00002.JPG").write_bytes(_make_padded_sony_jpeg((200, 30, 30), "2026:10:04 11:00:01", seq_num=1))
        (wrap_dir / "DSC00003.JPG").write_bytes(_make_padded_sony_jpeg((200, 40, 30), "2026:10:04 11:00:01", seq_num=2))

        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            scanner_mod.scan_directory(str(wrap_dir), recursive=False)

        # Note: DSC09999..DSC00003 span 2 seconds with seq=[1,2] then seq=[1,2].
        # Verify DSC09999 + DSC00001 form Stack 1 (with DSC09999 before DSC00001),
        # and DSC00002 + DSC00003 form Stack 2 (split cleanly at seq 2 -> 1).
        reps = get_photos(folder=str(wrap_dir), stacked=True, sort_by="date_taken ASC")
        self.assertEqual(len(reps), 2, "seq=2 -> seq=1 の境界で2つの独立した連写スタックに分かれること")
        s1 = get_stack_detail(reps[0]["stack_id"])
        s2 = get_stack_detail(reps[1]["stack_id"])
        self.assertIsNotNone(s1)
        self.assertIsNotNone(s2)
        self.assertEqual([m["file_name"] for m in s1["photos"]], ["DSC09999.JPG", "DSC00001.JPG"])
        self.assertEqual([m["file_name"] for m in s2["photos"]], ["DSC00002.JPG", "DSC00003.JPG"])
        self.assertEqual(extract_makernote_burst_seq(wrap_dir / "DSC09999.JPG"), 1)

    def test_03_priority3_no_subsec_no_seq_never_burst_or_duplicate_stacked(self) -> None:
        """第3優先（subsec_time なし ＆ burst_seq=0）の写真は burst にも duplicate にも誤スタック化されないこと"""
        p3_dir = self.tmp_root / "Priority3"
        p3_dir.mkdir(parents=True, exist_ok=True)
        for idx in range(3):
            upsert_photo({
                "file_path": str(p3_dir / f"IMG_{idx:04d}.JPG"),
                "file_name": f"IMG_{idx:04d}.JPG",
                "directory_path": str(p3_dir),
                "file_size": 65536,
                "date_taken": "2026-10-05 09:00:00",
                "camera_model": "UNKNOWN-CAM",
                "subsec_time": None,
                "burst_seq": 0,
                "content_key": f"dt:2026-10-05 09:00:00|sz:65536|raw:0|h:fakehash_{idx}",
            })
        # 異なる露出補正値のブラケット写真は第3優先カメラでも bracket スタック化されること
        brk_dir = self.tmp_root / "BracketNoSubsec"
        brk_dir.mkdir(parents=True, exist_ok=True)
        for idx, ev in enumerate((-1.0, 0.0, 1.0)):
            upsert_photo({
                "file_path": str(brk_dir / f"BRK_{idx:04d}.JPG"),
                "file_name": f"BRK_{idx:04d}.JPG",
                "directory_path": str(brk_dir),
                "file_size": 50000 + idx * 100,
                "date_taken": "2026-10-05 09:10:00",
                "camera_model": "ILCE-6500",
                "exposure_bias": ev,
                "subsec_time": None,
                "burst_seq": 0,
            })

        recalculate_stacks()
        recalculate_duplicate_stacks()

        p3_rows = get_photos(folder=str(p3_dir), stacked=False)
        self.assertEqual(len(p3_rows), 3)
        for r in p3_rows:
            self.assertIsNone(r["stack_id"], "第3優先の単写は burst にも duplicate にもスタック化されないこと")
            self.assertIsNone(r["stack_type"])

        brk_reps = get_photos(folder=str(brk_dir), stacked=True)
        self.assertEqual(len(brk_reps), 1)
        self.assertEqual(brk_reps[0]["stack_type"], "bracket")
        self.assertEqual(brk_reps[0]["stack_count"], 3)

    def test_04_sort_order_consistency_desc_asc_and_stack_detail(self) -> None:
        """date_taken DESC で同一秒内も降順になり、秒跨ぎで順番がジグザグ反転しないこと"""
        s_dir = self.tmp_root / "SortCheck"
        s_dir.mkdir(parents=True, exist_ok=True)
        items = [
            ("DSC00001.JPG", "2026-10-06 12:00:00", None, 1),
            ("DSC00002.JPG", "2026-10-06 12:00:00", None, 2),
            ("DSC00003.JPG", "2026-10-06 12:00:01", None, 1),
            ("DSC00004.JPG", "2026-10-06 12:00:01", None, 2),
        ]
        for fname, dt, sub, bseq in items:
            upsert_photo({
                "file_path": str(s_dir / fname),
                "file_name": fname,
                "directory_path": str(s_dir),
                "file_size": 40000 + bseq,
                "date_taken": dt,
                "camera_model": "ILCE-6500",
                "subsec_time": sub,
                "burst_seq": bseq,
            })

        desc_rows = get_photos(folder=str(s_dir), stacked=False, sort_by="date_taken DESC")
        asc_rows = get_photos(folder=str(s_dir), stacked=False, sort_by="date_taken ASC")
        self.assertEqual(
            [r["file_name"] for r in desc_rows],
            ["DSC00004.JPG", "DSC00003.JPG", "DSC00002.JPG", "DSC00001.JPG"],
        )
        self.assertEqual(
            [r["file_name"] for r in asc_rows],
            ["DSC00001.JPG", "DSC00002.JPG", "DSC00003.JPG", "DSC00004.JPG"],
        )

    def test_05_repair_mismerged_links_single_and_cross_drive_and_rescan_api(self) -> None:
        """単一フォルダ誤統合・複数ドライブ横断4リンク誤統合・未変更フォルダ再スキャンが正確に分離修復されること"""
        # 1) 単一フォルダ内での誤統合状態を人工構築 (DSC09635 + DSC09636 が 1 photo_id に吸収された状態)
        single_dir = self.tmp_root / "LegacyMismerged"
        single_dir.mkdir(parents=True, exist_ok=True)
        p_a = single_dir / "DSC09635.JPG"
        p_b = single_dir / "DSC09636.JPG"
        p_a.write_bytes(_make_padded_sony_jpeg((240, 20, 20), "2026:10:04 14:00:00", seq_num=1, padded_size=65536))
        p_b.write_bytes(_make_padded_sony_jpeg((20, 240, 20), "2026:10:04 14:00:00", seq_num=2, padded_size=65536))

        # 2) 複数ドライブ横断4リンク誤統合 (DrvF と DrvG の両方に同一ペアが存在し 1 photo_id に4リンク入った状態)
        drv_f = self.tmp_root / "DrvF"
        drv_g = self.tmp_root / "DrvG"
        drv_f.mkdir(parents=True, exist_ok=True)
        drv_g.mkdir(parents=True, exist_ok=True)
        raw_x = _make_padded_sony_jpeg((10, 80, 240), "2026:10:04 15:00:00", seq_num=1, padded_size=65536)
        raw_y = _make_padded_sony_jpeg((240, 200, 10), "2026:10:04 15:00:00", seq_num=2, padded_size=65536)
        f_x = drv_f / "DSC08001.JPG"
        f_y = drv_f / "DSC08002.JPG"
        g_x = drv_g / "DSC08001.JPG"
        g_y = drv_g / "DSC08002.JPG"
        f_x.write_bytes(raw_x)
        f_y.write_bytes(raw_y)
        g_x.write_bytes(raw_x)
        g_y.write_bytes(raw_y)

        with get_connection() as conn:
            cur = conn.cursor()
            cur.execute(
                """
                INSERT INTO photos (
                    file_path, file_name, directory_path, file_size, file_mtime,
                    date_taken, year_month, camera_model, rating, content_key, link_count, is_unlinked
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                """,
                (
                    str(p_a), "DSC09635.JPG", str(single_dir), 65536, p_a.stat().st_mtime,
                    "2026-10-04 14:00:00", "2026-10", "ILCE-6500", 2,
                    "dt:2026-10-04 14:00:00|sz:65536|raw:0", 2,
                ),
            )
            single_pid = int(cur.lastrowid)
            cur.execute(
                "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, 1)",
                (single_pid, str(p_a), str(single_dir), str(p_a), str(single_dir), "DSC09635.JPG", p_a.stat().st_mtime),
            )
            cur.execute(
                "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, 0)",
                (single_pid, str(p_b), str(single_dir), str(p_b), str(single_dir), "DSC09636.JPG", p_b.stat().st_mtime),
            )

            cur.execute(
                """
                INSERT INTO photos (
                    file_path, file_name, directory_path, file_size, file_mtime,
                    date_taken, year_month, camera_model, rating, content_key, link_count, is_unlinked
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                """,
                (
                    str(f_x), "DSC08001.JPG", str(drv_f), 65536, f_x.stat().st_mtime,
                    "2026-10-04 15:00:00", "2026-10", "ILCE-6500", 1,
                    "dt:2026-10-04 15:00:00|sz:65536|raw:0", 4,
                ),
            )
            cross_pid = int(cur.lastrowid)
            for idx_lk, (lp, ld, ln, ipri) in enumerate([
                (f_x, drv_f, "DSC08001.JPG", 1),
                (f_y, drv_f, "DSC08002.JPG", 0),
                (g_x, drv_g, "DSC08001.JPG", 0),
                (g_y, drv_g, "DSC08002.JPG", 0),
            ]):
                cur.execute(
                    "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, ?)",
                    (cross_pid, str(lp), str(ld), str(lp), str(ld), ln, lp.stat().st_mtime, ipri),
                )
            conn.commit()

        add_tag_to_photo(single_pid, "イベント/MFF2026")
        add_ai_tags_to_photo(cross_pid, [{"tag": "赤", "confidence": 0.95}])
        add_tag_to_photo(cross_pid, "横断/ドライブタグ")
        save_thumbnail(single_pid, b"STALE_CONTAMINATED_THUMB", 100, 100, "old_hash")

        # 1) 単一フォルダ（変更ファイル0件の未変更フォルダ）を再スキャンしただけで自動分離・burst_seq補完・スタック構築まで完了すること
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            res_scan = scanner_mod.scan_directory(str(single_dir), recursive=False)
        self.assertEqual(res_scan["added"], 0)
        self.assertEqual(res_scan["burst_repaired"], 1)

        repaired_single = get_photos(folder=str(single_dir), stacked=False, sort_by="date_taken ASC")
        self.assertEqual(len(repaired_single), 2, "再スキャンだけで誤統合が2枚へ分離復元されること")
        self.assertEqual([p["file_name"] for p in repaired_single], ["DSC09635.JPG", "DSC09636.JPG"])
        self.assertEqual([p["burst_seq"] for p in repaired_single], [1, 2])
        self.assertEqual(repaired_single[0]["rating"], 2)
        self.assertEqual(repaired_single[1]["rating"], 0, "分離復元コマの評価は0にリセットされること")
        self.assertIn("イベント/MFF2026", repaired_single[1]["tags"], "手動タグは引き継がれること")
        self.assertIsNone(get_thumbnail(single_pid), "誤統合元サムネイルは汚染防止のためクリアされること")
        self.assertEqual(repaired_single[0]["stack_type"], "burst")
        self.assertEqual(repaired_single[0]["stack_id"], repaired_single[1]["stack_id"])

        # 2) repair_mismerged_burst_links 単体で4リンク横断誤統合を分離し、手動タグ維持・AIタグ非継承を直接確認後、APIも検証
        r_cross_direct = repair_mismerged_burst_links(directory_path=str(drv_f), recursive=False)
        self.assertEqual(r_cross_direct["restored_photos"], 1)
        direct_cross_f = get_photos(folder=str(drv_f), stacked=False, sort_by="date_taken ASC")
        self.assertIn("横断/ドライブタグ", direct_cross_f[1]["tags"], "手動タグは引き継がれること")
        self.assertNotIn("赤", direct_cross_f[1]["tags"], "分離時点でAI由来タグは別コマへコピーされないこと")

        # API /api/database/repair-bursts でもスタック再構築とべき等性が正常動作すること
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            api_resp = self.local_client.post("/api/database/repair-bursts")
        self.assertEqual(api_resp.status_code, 200)
        api_res = api_resp.json()["result"]
        self.assertEqual(api_res["restored_photos"], 0, "既に分離済みのため重複分裂しないこと")

        cross_f = get_photos(folder=str(drv_f), stacked=False, sort_by="date_taken ASC")
        cross_g = get_photos(folder=str(drv_g), stacked=False, sort_by="date_taken ASC")
        self.assertEqual(len(cross_f), 2)
        self.assertEqual(len(cross_g), 2)
        self.assertEqual([p["id"] for p in cross_f], [p["id"] for p in cross_g], "両ドライブ間で正しい2個の photo_id が2リンクずつ共有されること")
        self.assertEqual([p["duplicate_count"] for p in cross_f], [2, 2])

        # べき等性確認：連続実行しても 2回目は復元 0 件、事前バックアップは作成されること
        idemp_res = run_burst_integrity_repair(create_backup=False)
        self.assertEqual(idemp_res["restored_photos"], 0)
        self.assertEqual(repair_mismerged_burst_links()["restored_photos"], 0)

        # 3) バックグラウンド自動移行 (create_backup=True, is_background_migration=True) でも
        #    Cannot operate on a closed database を起こさず、専用プレフィックスで事前バックアップ後に分離復元できること
        bg_dir = self.tmp_root / "BgMigDir"
        bg_dir.mkdir(parents=True, exist_ok=True)
        bg_a = bg_dir / "DSC07001.JPG"
        bg_b = bg_dir / "DSC07002.JPG"
        bg_a.write_bytes(_make_padded_sony_jpeg((60, 120, 240), "2026:10:04 16:00:00", seq_num=1, padded_size=65536))
        bg_b.write_bytes(_make_padded_sony_jpeg((240, 120, 60), "2026:10:04 16:00:00", seq_num=2, padded_size=65536))
        with get_connection() as conn:
            cur = conn.cursor()
            cur.execute(
                """
                INSERT INTO photos (
                    file_path, file_name, directory_path, file_size, file_mtime,
                    date_taken, year_month, camera_model, rating, content_key, link_count, is_unlinked
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                """,
                (
                    str(bg_a), "DSC07001.JPG", str(bg_dir), 65536, bg_a.stat().st_mtime,
                    "2026-10-04 16:00:00", "2026-10", "ILCE-6500", 1,
                    "dt:2026-10-04 16:00:00|sz:65536|raw:0", 2,
                ),
            )
            bg_pid = int(cur.lastrowid)
            cur.execute(
                "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, 1)",
                (bg_pid, str(bg_a), str(bg_dir), str(bg_a), str(bg_dir), "DSC07001.JPG", bg_a.stat().st_mtime),
            )
            cur.execute(
                "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, 0)",
                (bg_pid, str(bg_b), str(bg_dir), str(bg_b), str(bg_dir), "DSC07002.JPG", bg_b.stat().st_mtime),
            )
            conn.commit()

        bg_res = run_burst_integrity_repair(create_backup=True, is_background_migration=True)
        self.assertEqual(bg_res["restored_photos"], 1)
        self.assertTrue(str(bg_res["backup_filename"]).startswith("library_pre_burst_repair_"))
        self.assertTrue((self.tmp_cache / "backups" / bg_res["backup_filename"]).is_file())
        self.assertEqual(len(get_photos(folder=str(bg_dir), stacked=False)), 2)

        # 4) 差分リフレッシュ (refresh_folder_diff) でも burst_repaired が返り、UIトースト表示に連動すること
        diff_dir = self.tmp_root / "DiffRepairDir"
        diff_dir.mkdir(parents=True, exist_ok=True)
        df_a = diff_dir / "DSC07101.JPG"
        df_b = diff_dir / "DSC07102.JPG"
        df_a.write_bytes(_make_padded_sony_jpeg((30, 200, 180), "2026:10:04 17:00:00", seq_num=1, padded_size=65536))
        df_b.write_bytes(_make_padded_sony_jpeg((180, 30, 200), "2026:10:04 17:00:00", seq_num=2, padded_size=65536))
        with get_connection() as conn:
            cur = conn.cursor()
            cur.execute(
                """
                INSERT INTO photos (
                    file_path, file_name, directory_path, file_size, file_mtime,
                    date_taken, year_month, camera_model, rating, content_key, link_count, is_unlinked
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                """,
                (
                    str(df_a), "DSC07101.JPG", str(diff_dir), 65536, df_a.stat().st_mtime,
                    "2026-10-04 17:00:00", "2026-10", "ILCE-6500", 1,
                    "dt:2026-10-04 17:00:00|sz:65536|raw:0", 2,
                ),
            )
            df_pid = int(cur.lastrowid)
            cur.execute(
                "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, 1)",
                (df_pid, str(df_a), str(diff_dir), str(df_a), str(diff_dir), "DSC07101.JPG", df_a.stat().st_mtime),
            )
            cur.execute(
                "INSERT INTO photo_links (photo_id, volume_serial, rel_path, rel_dir, file_path, directory_path, file_name, file_mtime, is_primary) VALUES (?, '', ?, ?, ?, ?, ?, ?, 0)",
                (df_pid, str(df_b), str(diff_dir), str(df_b), str(diff_dir), "DSC07102.JPG", df_b.stat().st_mtime),
            )
            conn.commit()

        from server.folder_diff import refresh_folder_diff
        with patch("server.preload_thumbnails.preload_all_thumbnails", return_value=0):
            diff_res = refresh_folder_diff(str(diff_dir))
        self.assertEqual(diff_res["added_or_updated"], 0)
        self.assertEqual(diff_res["burst_repaired"], 1)
        self.assertIn("burst_seq_found", diff_res)
        repaired_diff = get_photos(folder=str(diff_dir), stacked=False, sort_by="date_taken ASC")
        self.assertEqual(len(repaired_diff), 2)
        self.assertEqual([p["burst_seq"] for p in repaired_diff], [1, 2])
        self.assertEqual(repaired_diff[0]["stack_type"], "burst")

        ft_src = (PROJECT_ROOT / "frontend" / "js" / "folder_tree.js").read_text(encoding="utf-8")
        self.assertIn("data.result.burst_repaired", ft_src)
        self.assertIn("誤統合修復", ft_src)
        import time
        time.sleep(0.1)


if __name__ == "__main__":
    unittest.main()
