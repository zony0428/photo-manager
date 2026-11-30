"""
Loome内重複および外部+Loome重複におけるフォルダフィルタ連動（表示順・詳細・フォルダを開く・リネーム・案A）の回帰テスト。
本番の cache/library.db や実 Loome フォルダには一切触れず、一時ディレクトリ上で検証する。
"""

import io
import os
import sys
import tempfile
import unittest
from pathlib import Path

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
    close_all_connections,
    get_connection,
    get_duplicates_for_photo,
    get_photo_by_id,
    initialize_database,
    upsert_photo,
)
from server.database import connection as db_conn_mod  # noqa: E402
from server.database.connection import switch_database_path  # noqa: E402
from server.security import (  # noqa: E402
    configure_security_level,
    initialize_security_state,
    set_instance_file_for_test,
)


def _make_jpeg_bytes(color: tuple[int, int, int]) -> bytes:
    """テスト用の小サイズJPEGバイナリを生成する"""
    buf = io.BytesIO()
    Image.new("RGB", (64, 48), color=color).save(buf, format="JPEG", quality=90)
    return buf.getvalue()


class TestLoomeDuplicateRename(unittest.TestCase):
    """フォルダフィルタ連動の重複表示・案A・単一/一括リネームの整合性テスト"""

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
        storage_manager.invalidate_loome_roots_cache()
        field_log_store.FIELD_LOGS_DIR = cls.tmp_cache / "field_logs"

        cls.test_db_path = cls.tmp_cache / "loome_dup_rename_test.db"
        db_conn_mod.CACHE_DIR = cls.tmp_cache
        set_instance_file_for_test(cls.tmp_root / ".tetheract_instance_loome_dup")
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
        storage_manager.invalidate_loome_roots_cache()
        field_log_store.FIELD_LOGS_DIR = cls._orig["field_logs_dir"]
        cls._temp_dir.cleanup()

    def setUp(self) -> None:
        if security_mod.get_current_security_level() != 0:
            configure_security_level(0, current_password="DupRenamePass99")
        _API_PHOTOS_RESPONSE_CACHE.clear()
        scanner_mod.clear_online_cache()
        storage_manager.invalidate_loome_roots_cache()
        with get_connection() as conn:
            conn.execute("DELETE FROM photo_tags")
            conn.execute("DELETE FROM thumbnails")
            conn.execute("DELETE FROM photo_links")
            conn.execute("DELETE FROM photos")
            conn.commit()

    def _register_dup_pair(self, dir_primary: Path, dir_secondary: Path, filename: str, color: tuple[int, int, int], dt: str, subsec: str) -> int:
        dir_primary.mkdir(parents=True, exist_ok=True)
        dir_secondary.mkdir(parents=True, exist_ok=True)
        raw = _make_jpeg_bytes(color)
        f1 = dir_primary / filename
        f2 = dir_secondary / filename
        f1.write_bytes(raw)
        f2.write_bytes(raw)
        p1 = upsert_photo({
            "file_path": str(f1),
            "file_name": f1.name,
            "directory_path": str(dir_primary),
            "file_size": f1.stat().st_size,
            "date_taken": dt,
            "subsec_time": subsec,
        })
        p2 = upsert_photo({
            "file_path": str(f2),
            "file_name": f2.name,
            "directory_path": str(dir_secondary),
            "file_size": f2.stat().st_size,
            "date_taken": dt,
            "subsec_time": subsec,
        })
        self.assertEqual(p1, p2)
        return p1

    def test_01_loome_duplicate_folder_context_detail_and_single_rename(self) -> None:
        """Loome内2フォルダ重複時、フィルタフォルダ側が先頭表示＆リネーム対象になり代表側は無傷であること"""
        case_dir = self.tmp_loome / "case" / "2025-02-26"
        arch_dir = self.tmp_loome / "2025" / "02"
        pid = self._register_dup_pair(
            case_dir,
            arch_dir,
            "PXL_20250226_101013437.jpg",
            (200, 120, 40),
            "2025:02:26 19:10:13",
            "100",
        )
        dups = get_duplicates_for_photo(pid)
        self.assertEqual(len(dups), 2)
        case_link_id = dups[0]["link_id"]
        arch_link_id = dups[1]["link_id"]

        # 1) フィルタなし GET /api/photo/{pid} では代表(case_dir)が先頭
        r_all = self.local_client.get(f"/api/photo/{pid}")
        self.assertEqual(r_all.status_code, 200)
        d_all = r_all.json()
        self.assertTrue(d_all["is_storage"])
        self.assertEqual(d_all["duplicates"][0]["link_id"], case_link_id)
        self.assertTrue(d_all["duplicates"][0]["is_active_context"])
        self.assertFalse(d_all["duplicates"][1]["is_active_context"])

        # 2) arch_dir でフォルダフィルタ時は arch_dir が先頭＆トップレベル表示も arch_dir になること
        r_arch = self.local_client.get(f"/api/photo/{pid}", params={"folder": str(arch_dir)})
        self.assertEqual(r_arch.status_code, 200)
        d_arch = r_arch.json()
        self.assertTrue(d_arch["is_storage"])
        self.assertEqual(d_arch["matched_link_id"], arch_link_id)
        self.assertEqual(d_arch["duplicates"][0]["link_id"], arch_link_id)
        self.assertTrue(d_arch["duplicates"][0]["is_active_context"])
        self.assertFalse(d_arch["duplicates"][1]["is_active_context"])
        self.assertEqual(
            os.path.normcase(d_arch["directory_path"]).rstrip("\\/"),
            os.path.normcase(str(arch_dir)).rstrip("\\/"),
        )

        # 3) arch_dir コンテキストで単一リネーム → arch_dir 側のみ変更、case_dir 側と photos 代表は無傷
        r_ren = self.local_client.post(
            "/api/storage/rename-photo",
            json={
                "photo_id": pid,
                "new_name": "RENAMED_ARCHIVE.jpg",
                "link_id": arch_link_id,
                "folder_path": str(arch_dir),
            },
        )
        self.assertEqual(r_ren.status_code, 200)
        ren_body = r_ren.json()
        self.assertFalse(ren_body["is_primary"])
        self.assertTrue((arch_dir / "RENAMED_ARCHIVE.jpg").is_file())
        self.assertFalse((arch_dir / "PXL_20250226_101013437.jpg").exists())
        self.assertTrue((case_dir / "PXL_20250226_101013437.jpg").is_file())

        db_photo = get_photo_by_id(pid)
        self.assertEqual(db_photo["file_name"], "PXL_20250226_101013437.jpg")

        # フィルタ付き /api/photos では新ファイル名、非フィルタ詳細では代表名が返ること
        r_list_arch = self.local_client.get("/api/photos", params={"folder": str(arch_dir), "stacked": "false"})
        self.assertEqual(r_list_arch.status_code, 200)
        items_arch = r_list_arch.json()["photos"]
        self.assertEqual(len(items_arch), 1)
        self.assertEqual(items_arch[0]["file_name"], "RENAMED_ARCHIVE.jpg")
        self.assertEqual(items_arch[0]["matched_link_id"], arch_link_id)

        # 4) フィルタなしでリネーム → 代表(case_dir)側が変更され photos も更新されること
        r_ren_pri = self.local_client.post(
            "/api/storage/rename-photo",
            json={"photo_id": pid, "new_name": "RENAMED_CASE.jpg"},
        )
        self.assertEqual(r_ren_pri.status_code, 200)
        self.assertTrue(r_ren_pri.json()["is_primary"])
        self.assertTrue((case_dir / "RENAMED_CASE.jpg").is_file())
        self.assertTrue((arch_dir / "RENAMED_ARCHIVE.jpg").is_file())
        db_photo_after = get_photo_by_id(pid)
        self.assertEqual(db_photo_after["file_name"], "RENAMED_CASE.jpg")

    def test_02_loome_duplicate_batch_rename_scoped_to_filtered_folder(self) -> None:
        """一括連番リネームでもフォルダフィルタ指定時はそのフォルダ配下のリンクのみ連番変更されること"""
        case_dir = self.tmp_loome / "case" / "2025-03-01"
        arch_dir = self.tmp_loome / "2025" / "03"
        pid1 = self._register_dup_pair(
            case_dir, arch_dir, "IMG_B1.jpg", (40, 200, 90), "2025:03:01 10:00:00", "10"
        )
        pid2 = self._register_dup_pair(
            case_dir, arch_dir, "IMG_B2.jpg", (90, 40, 200), "2025:03:01 10:01:00", "20"
        )

        r_batch = self.local_client.post(
            "/api/storage/batch-rename-photos",
            json={
                "photo_ids": [pid1, pid2],
                "naming_rule": "custom_seq",
                "custom_prefix": "ArchiveTrip",
                "start_number": 1,
                "folder_path": str(arch_dir),
            },
        )
        self.assertEqual(r_batch.status_code, 200)
        res = r_batch.json()
        self.assertEqual(res["renamed_count"], 2)

        self.assertTrue((arch_dir / "ArchiveTrip_001.jpg").is_file())
        self.assertTrue((arch_dir / "ArchiveTrip_002.jpg").is_file())
        self.assertFalse((arch_dir / "IMG_B1.jpg").exists())
        self.assertFalse((arch_dir / "IMG_B2.jpg").exists())

        # 代表側(case_dir)の実ファイルおよび photos テーブル代表名は一切変わらないこと
        self.assertTrue((case_dir / "IMG_B1.jpg").is_file())
        self.assertTrue((case_dir / "IMG_B2.jpg").is_file())
        self.assertEqual(get_photo_by_id(pid1)["file_name"], "IMG_B1.jpg")
        self.assertEqual(get_photo_by_id(pid2)["file_name"], "IMG_B2.jpg")

    def test_03_option_a_external_folder_filter_blocks_loome_duplicate_rename(self) -> None:
        """案A: 外部フォルダでフィルタ中にLoome重複写真へリネーム要求しても拒否されLoome側も保護されること"""
        ext_dir = self.tmp_root / "ExternalSD" / "100MEDIA"
        loome_sub = self.tmp_loome / "2025" / "04"
        pid = self._register_dup_pair(
            ext_dir, loome_sub, "EXT_ORIG.jpg", (220, 220, 40), "2025:04:10 08:30:00", "55"
        )
        dups = get_duplicates_for_photo(pid)
        ext_link_id = dups[0]["link_id"]

        # 外部フォルダフィルタ時は is_storage == False かつ先頭は ext_dir
        r_ext = self.local_client.get(f"/api/photo/{pid}", params={"folder": str(ext_dir)})
        self.assertEqual(r_ext.status_code, 200)
        d_ext = r_ext.json()
        self.assertFalse(d_ext["is_storage"])
        self.assertEqual(d_ext["duplicates"][0]["link_id"], ext_link_id)

        # 外部フォルダフィルタ中の単一・一括リネームはどちらも拒否(400)され、両ファイルとも無傷
        r_single_block = self.local_client.post(
            "/api/storage/rename-photo",
            json={
                "photo_id": pid,
                "new_name": "SHOULD_NOT_RENAME.jpg",
                "folder_path": str(ext_dir),
            },
        )
        self.assertEqual(r_single_block.status_code, 400)
        r_link_block = self.local_client.post(
            "/api/storage/rename-photo",
            json={
                "photo_id": pid,
                "new_name": "SHOULD_NOT_RENAME.jpg",
                "link_id": ext_link_id,
            },
        )
        self.assertEqual(r_link_block.status_code, 400)
        r_batch_block = self.local_client.post(
            "/api/storage/batch-rename-photos",
            json={
                "photo_ids": [pid],
                "naming_rule": "custom_seq",
                "custom_prefix": "Bad",
                "start_number": 1,
                "folder_path": str(ext_dir),
            },
        )
        self.assertEqual(r_batch_block.status_code, 400)

        self.assertTrue((ext_dir / "EXT_ORIG.jpg").is_file())
        self.assertTrue((loome_sub / "EXT_ORIG.jpg").is_file())

        # フィルタなし(または Loome フォルダフィルタ)であれば Loome 側が安全にリネームできること
        r_ok = self.local_client.post(
            "/api/storage/rename-photo",
            json={"photo_id": pid, "new_name": "LOOME_OK.jpg"},
        )
        self.assertEqual(r_ok.status_code, 200)
        self.assertFalse(r_ok.json()["is_primary"])
        self.assertTrue((loome_sub / "LOOME_OK.jpg").is_file())
        self.assertTrue((ext_dir / "EXT_ORIG.jpg").is_file())
        self.assertEqual(get_photo_by_id(pid)["file_name"], "EXT_ORIG.jpg")


if __name__ == "__main__":
    unittest.main()
