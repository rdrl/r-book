import base64
import http.server
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Dict, List, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import rbook.constants as C
from rbook.config import get_effective_media_dirs, init_config, reset_config_cache, save_config
from rbook.db import init_db_and_migrate, reset_db_connections
from rbook.notes import _migrate_notes_directory, load_all_notes_for_sync, mutate_book_annotations, refresh_notes_index
from rbook.security import validate_peer_sync_url
from rbook.storage import _ensure_sample_docs


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _point_constants_to(base_tmp: Path) -> Dict[str, Path]:
    saved = {
        "DATA_DIR": C.DATA_DIR,
        "COVERS_DIR": C.COVERS_DIR,
        "KINDLE_CACHE_DIR": C.KINDLE_CACHE_DIR,
        "DEFAULT_NOTES_DIR": C.DEFAULT_NOTES_DIR,
        "SAMPLE_DIR": C.SAMPLE_DIR,
        "CONFIG_FILE": C.CONFIG_FILE,
        "STATE_FILE": C.STATE_FILE,
        "LIBRARY_CACHE_FILE": C.LIBRARY_CACHE_FILE,
        "DB_FILE": C.DB_FILE,
    }
    C.DATA_DIR = base_tmp / "data"
    C.COVERS_DIR = C.DATA_DIR / "covers"
    C.KINDLE_CACHE_DIR = C.DATA_DIR / "kindle_cache"
    C.DEFAULT_NOTES_DIR = base_tmp / "notes"
    C.SAMPLE_DIR = base_tmp / "sample_docs"
    C.CONFIG_FILE = C.DATA_DIR / "config.json"
    C.STATE_FILE = C.DATA_DIR / "reading_state.json"
    C.LIBRARY_CACHE_FILE = C.DATA_DIR / "library_cache.json"
    C.DB_FILE = C.DATA_DIR / "rbook.db"
    C.DATA_DIR.mkdir(parents=True, exist_ok=True)
    C.COVERS_DIR.mkdir(parents=True, exist_ok=True)
    C.KINDLE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    C.DEFAULT_NOTES_DIR.mkdir(parents=True, exist_ok=True)
    C.SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
    return saved


def _restore_constants(saved: Dict[str, Path]) -> None:
    for k, v in saved.items():
        setattr(C, k, v)


class TestRBookUnit(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.saved = _point_constants_to(self.tmp_path)
        reset_config_cache()
        reset_db_connections()

    def tearDown(self) -> None:
        reset_config_cache()
        reset_db_connections()
        _restore_constants(self.saved)
        self.tmp.cleanup()

    def test_ssrf_validation(self) -> None:
        self.assertEqual(validate_peer_sync_url(""), "")
        self.assertEqual(
            validate_peer_sync_url("http://100.98.229.9:8001/"),
            "http://100.98.229.9:8001",
        )
        for bad in (
            "file:///etc/passwd",
            "ftp://example.com/a",
            "http://169.254.169.254/latest/meta-data",
            "http://127.0.0.1:6379",
            "http://localhost:8001",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    validate_peer_sync_url(bad)

    def test_missing_media_dir_does_not_overwrite_config(self) -> None:
        missing_dir = str(self.tmp_path / "unmounted_gdrive_docs")
        C.CONFIG_FILE.write_text(
            json.dumps(
                {
                    "media_dirs": [missing_dir],
                    "cloud_restricted_mode": True,
                    "peer_sync_url": "",
                    "notes_dir": str(C.DEFAULT_NOTES_DIR),
                }
            ),
            encoding="utf-8",
        )
        _ensure_sample_docs()
        cfg = init_config()
        self.assertEqual(cfg["media_dirs"], [missing_dir])
        disk_cfg = json.loads(C.CONFIG_FILE.read_text(encoding="utf-8"))
        self.assertEqual(disk_cfg["media_dirs"], [missing_dir])
        eff = get_effective_media_dirs()
        self.assertEqual(eff, [C.SAMPLE_DIR.resolve()])

    def test_sqlite_migration_from_legacy_json(self) -> None:
        C.LIBRARY_CACHE_FILE.write_text(
            json.dumps(
                {
                    "updated_at": 1700000000.0,
                    "collections": ["古典文学"],
                    "books": [
                        {
                            "id": "abc123",
                            "rel_key": "古典文学/紅樓夢.txt",
                            "abs_path": str(C.SAMPLE_DIR / "古典文学/紅樓夢.txt"),
                            "media_dir": str(C.SAMPLE_DIR),
                            "name": "紅樓夢.txt",
                            "title": "紅樓夢",
                            "ext": "txt",
                            "category": "古典文学",
                            "folder": "古典文学",
                            "size": 12345,
                            "mtime": 1700000000.0,
                            "has_cover": False,
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        C.STATE_FILE.write_text(
            json.dumps(
                {
                    "古典文学/紅樓夢.txt": {
                        "progress": 42.5,
                        "status": "reading",
                        "favorite": True,
                        "locator": {"type": "text", "chapter": 3},
                        "bookmarks": [{"id": "bm1", "label": "第4回", "created_at": 100.0}],
                        "updated_at": 1700000100.0,
                    }
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        init_db_and_migrate()
        from rbook.library import query_library_paginated

        res = query_library_paginated(1, 20, "all", "红楼梦", "", "recent", {"cloud_restricted_mode": True})
        self.assertEqual(res["total"], 1)
        self.assertEqual(res["books"][0]["title"], "紅樓夢")
        self.assertEqual(res["books"][0]["progress"], 42.5)
        self.assertTrue(res["books"][0]["favorite"])
        self.assertEqual(len(res["books"][0]["bookmarks"]), 1)

    def test_no_config_notes_deadlock_under_concurrency(self) -> None:
        dir_a = self.tmp_path / "notes_a"
        dir_b = self.tmp_path / "notes_b"
        dir_a.mkdir()
        dir_b.mkdir()
        init_config()
        refresh_notes_index()

        errors = []

        def config_worker() -> None:
            try:
                for i in range(25):
                    target = dir_a if i % 2 == 0 else dir_b
                    save_config(
                        {"notes_dir": str(target), "migrate_notes": True},
                        migrate_fn=_migrate_notes_directory,
                    )
            except Exception as exc:
                errors.append(exc)

        def notes_worker(worker_id: int) -> None:
            try:
                for i in range(25):
                    mutate_book_annotations(
                        f"book_{worker_id}.txt",
                        "add",
                        {
                            "book_title": f"Book {worker_id}",
                            "quote": f"quote {i}",
                            "note": f"note {i}",
                            "color": "yellow",
                        },
                    )
                    load_all_notes_for_sync()
            except Exception as exc:
                errors.append(exc)

        threads = [
            threading.Thread(target=config_worker),
            threading.Thread(target=config_worker),
            threading.Thread(target=notes_worker, args=(1,)),
            threading.Thread(target=notes_worker, args=(2,)),
            threading.Thread(target=notes_worker, args=(3,)),
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=8.0)
            self.assertFalse(t.is_alive(), "Deadlock detected between CONFIG_LOCK and NOTES_LOCK")
        self.assertEqual(errors, [])

    def test_14_rclone_vfs_refresh_helper(self) -> None:
        from rbook.library import refresh_rclone_vfs_path

        calls: List[Tuple[str, str]] = []
        known_dirs = {"", "documents", "documents/books"}
        lock = threading.Lock()

        class MockRcHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_POST(self) -> None:
                if self.path != "/vfs/refresh":
                    self.send_response(404)
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else b"{}"
                payload = json.loads(raw.decode("utf-8"))
                rc_dir = str(payload.get("dir", ""))
                rec = str(payload.get("recursive", "false"))
                with lock:
                    calls.append((rc_dir, rec))
                    if rc_dir in known_dirs:
                        status_txt = "OK"
                        if rc_dir == "documents/books" and rec == "false":
                            known_dirs.add("documents/books/新分类")
                        elif rc_dir == "documents/books/新分类" and rec == "false":
                            known_dirs.add("documents/books/新分类/新子目录")
                    elif rc_dir == "documents/books/小说":
                        status_txt = "OK"
                    else:
                        status_txt = "file does not exist"

                resp_bytes = json.dumps({"result": {rc_dir: status_txt}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp_bytes)))
                self.end_headers()
                self.wfile.write(resp_bytes)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockRcHandler)
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()

        old_mount = C.RCLONE_MOUNT_DIR
        old_rc = C.RCLONE_RC_URL
        try:
            mount_dir = self.tmp_path / "gdrive_mock"
            C.RCLONE_MOUNT_DIR = str(mount_dir)
            C.RCLONE_RC_URL = f"http://127.0.0.1:{server.server_address[1]}"

            # 1) Direct hit on existing subfolder
            ok1 = refresh_rclone_vfs_path(
                mount_dir / "documents/books/小说",
                recursive=True,
                stop_at_abs=mount_dir / "documents/books",
            )
            self.assertTrue(ok1)
            self.assertEqual(calls, [("documents/books/小说", "true")])

            # 2) Outside mount_dir -> short-circuit without HTTP call
            calls.clear()
            ok2 = refresh_rclone_vfs_path(self.tmp_path / "local_books/小说", recursive=True)
            self.assertFalse(ok2)
            self.assertEqual(calls, [])

            # 3) Missing nested folder triggers non-recursive ancestor chain + retry
            known_dirs.clear()
            known_dirs.update({"", "documents", "documents/books"})
            calls.clear()

            ok3 = refresh_rclone_vfs_path(
                mount_dir / "documents/books/新分类/新子目录",
                recursive=True,
                stop_at_abs=mount_dir / "documents/books",
            )
            self.assertTrue(ok3)
            self.assertEqual(
                calls,
                [
                    ("documents/books/新分类/新子目录", "true"),
                    ("documents/books", "false"),
                    ("documents/books/新分类", "false"),
                    ("documents/books/新分类/新子目录", "true"),
                ],
            )
        finally:
            C.RCLONE_MOUNT_DIR = old_mount
            C.RCLONE_RC_URL = old_rc
            server.shutdown()
            server.server_close()


class TestRBookHTTP(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        cls.tmp_path = Path(cls.tmp.name)
        cls.port = _find_free_port()
        cls.base_url = f"http://127.0.0.1:{cls.port}"

        # Launcher script that isolates all DATA/NOTES/SAMPLE paths into cls.tmp_path
        cls.launcher = cls.tmp_path / "run_test_server.py"
        cls.launcher.write_text(
            f"""
import sys
from pathlib import Path
sys.path.insert(0, {str(ROOT_DIR)!r})
import rbook.constants as C
tmp_root = Path({str(cls.tmp_path)!r})
C.DATA_DIR = tmp_root / "data"
C.COVERS_DIR = C.DATA_DIR / "covers"
C.KINDLE_CACHE_DIR = C.DATA_DIR / "kindle_cache"
C.DEFAULT_NOTES_DIR = tmp_root / "notes"
C.SAMPLE_DIR = tmp_root / "sample_docs"
C.CONFIG_FILE = C.DATA_DIR / "config.json"
C.STATE_FILE = C.DATA_DIR / "reading_state.json"
C.LIBRARY_CACHE_FILE = C.DATA_DIR / "library_cache.json"
C.DB_FILE = C.DATA_DIR / "rbook.db"

import main
import uvicorn
uvicorn.run(main.app, host="127.0.0.1", port={cls.port}, log_level="warning")
""",
            encoding="utf-8",
        )

        # Prepare sidecar jpg in sample_docs/人文历史 before startup (.jpg is not a book ext)
        sample = cls.tmp_path / "sample_docs"
        (sample / "人文历史").mkdir(parents=True, exist_ok=True)
        (sample / "人文历史" / "唐诗三百首.jpg").write_bytes(
            b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
        )

        cls.proc = subprocess.Popen(
            [str(ROOT_DIR / "venv/bin/python"), str(cls.launcher)],
            cwd=str(ROOT_DIR),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        deadline = time.time() + 15.0
        ready = False
        while time.time() < deadline:
            if cls.proc.poll() is not None:
                break
            try:
                with urllib.request.urlopen(f"{cls.base_url}/api/config", timeout=1.0) as r:
                    if r.status == 200:
                        ready = True
                        break
            except Exception:
                time.sleep(0.15)

        if not ready:
            out, err = cls.proc.communicate(timeout=3)
            raise RuntimeError(f"Test server failed to start:\n{out.decode()}\n{err.decode()}")

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "proc", None) is not None:
            cls.proc.terminate()
            try:
                cls.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.proc.kill()
                cls.proc.wait(timeout=2)
        cls.tmp.cleanup()

    def _req(
        self,
        path: str,
        method: str = "GET",
        json_body: object = None,
        raw_body: bytes = None,
        headers: Dict[str, str] = None,
    ):
        hdrs = dict(headers or {})
        data = raw_body
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=8.0) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read()

    def test_01_path_traversal_and_symlink_blocked(self) -> None:
        esc = self.tmp_path / "sample_docs" / "escape.txt"
        esc.symlink_to("/etc/hostname")
        try:
            for url in (
                "/api/raw?path=" + urllib.parse.quote("人文历史/../../../../../../etc/hostname"),
                "/api/raw?path=" + urllib.parse.quote("/etc/hostname"),
                "/api/raw?path=escape.txt",
                "/api/read/text?path=" + urllib.parse.quote("人文历史/../../../../../../etc/hostname"),
                "/api/cover?path=" + urllib.parse.quote("人文历史/../../../../../../etc/hostname"),
            ):
                with self.subTest(url=url):
                    status, _hdrs, _body = self._req(url)
                    self.assertEqual(status, 404)
        finally:
            esc.unlink(missing_ok=True)

    def test_02_security_headers_and_cors_default(self) -> None:
        status, hdrs, body = self._req("/", headers={"Origin": "https://evil.example.com"})
        self.assertEqual(status, 200)
        low_hdrs = {k.lower(): v for k, v in hdrs.items()}
        self.assertEqual(low_hdrs.get("x-content-type-options"), "nosniff")
        self.assertEqual(low_hdrs.get("x-frame-options"), "SAMEORIGIN")
        self.assertNotIn("access-control-allow-origin", low_hdrs)
        html_text = body.decode("utf-8")
        self.assertIn("/static/vendor/vue.global.prod.js", html_text)
        self.assertNotIn("unpkg.com", html_text)
        self.assertNotIn("jsdelivr.net", html_text)
        self.assertNotIn("cdnjs.cloudflare.com", html_text)

    def test_03_chm_404_escapes_xss(self) -> None:
        dummy = self.tmp_path / "sample_docs" / "dummy.chm"
        dummy.write_bytes(b"ITSF\x03\x00\x00\x00")
        try:
            tok = base64.urlsafe_b64encode(b"dummy.chm").decode("ascii").rstrip("=")
            xss_path = urllib.parse.quote("<img src=x onerror=alert(1)>")
            status, _hdrs, body = self._req(f"/api/chm/view/{tok}/{xss_path}")
            self.assertEqual(status, 404)
            text = body.decode("utf-8")
            self.assertNotIn("<img src=x", text)
            self.assertIn("&lt;img src=x onerror=alert(1)&gt;", text)
        finally:
            dummy.unlink(missing_ok=True)

    def test_04_cover_upload_validation_and_sidecar_cloud_mode(self) -> None:
        # Cloud mode ON: sidecar .jpg must NOT be served
        st_cloud, _, _ = self._req("/api/cover?path=" + urllib.parse.quote("人文历史/唐诗三百首.txt"))
        self.assertEqual(st_cloud, 404)

        # Reject > 5MB upload
        big_payload = b"\x89PNG\r\n\x1a\n" + b"0" * (5 * 1024 * 1024 + 10)
        st_big, _, _ = self._req(
            "/api/cover/upload?path=" + urllib.parse.quote("人文历史/中国为什么有前途.txt"),
            method="POST",
            raw_body=big_payload,
            headers={"Content-Type": "image/png"},
        )
        self.assertEqual(st_big, 413)

        # Reject non-image bytes
        st_bad, _, _ = self._req(
            "/api/cover/upload?path=" + urllib.parse.quote("人文历史/唐诗三百首.txt"),
            method="POST",
            raw_body=b"<script>alert(1)</script>",
            headers={"Content-Type": "image/png"},
        )
        self.assertEqual(st_bad, 400)

        # Accept valid PNG and return matching Content-Type
        png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
        st_ok, _, _ = self._req(
            "/api/cover/upload?path=" + urllib.parse.quote("投资经典/中国为什么有前途.txt"),
            method="POST",
            raw_body=png_bytes,
            headers={"Content-Type": "image/png"},
        )
        self.assertEqual(st_ok, 200)
        st_get, hdrs_get, _ = self._req(
            "/api/cover?path=" + urllib.parse.quote("投资经典/中国为什么有前途.txt")
        )
        self.assertEqual(st_get, 200)
        self.assertEqual({k.lower(): v for k, v in hdrs_get.items()}.get("content-type"), "image/png")

    def test_05_library_pagination_sorting_search_and_async_refresh(self) -> None:
        t0 = time.time()
        st_lib, _, body = self._req("/api/library?refresh=1&page=1&page_size=2&sort=title")
        elapsed = time.time() - t0
        self.assertEqual(st_lib, 200)
        self.assertLess(elapsed, 2.0)
        # Wait briefly for async scan to finish if still scanning
        for _ in range(25):
            _, _, st_body = self._req("/api/library/status")
            if not json.loads(st_body.decode("utf-8")).get("scanning"):
                break
            time.sleep(0.1)
        st_lib, _, body = self._req("/api/library?page=1&page_size=2&sort=title")
        self.assertEqual(st_lib, 200)
        data = json.loads(body.decode("utf-8"))
        self.assertEqual(data["counts"]["all"], 4)
        self.assertEqual(len(data["books"]), 2)
        self.assertTrue(data["has_more"])

        # Traditional Chinese search matches Simplified title
        st_q, _, body_q = self._req("/api/library?search=" + urllib.parse.quote("唐詩三百首"))
        self.assertEqual(st_q, 200)
        dq = json.loads(body_q.decode("utf-8"))
        self.assertEqual(dq["total"], 1)
        self.assertEqual(dq["books"][0]["title"], "唐诗三百首")

    def test_06_state_and_bookmark_tombstone_sync(self) -> None:
        rk = "人文历史/唐诗三百首.txt"
        st_u, _, _ = self._req(
            "/api/state",
            method="POST",
            json_body={"rel_key": rk, "progress": 35.5, "locator": {"type": "text", "chapter": 1}},
        )
        self.assertEqual(st_u, 200)

        st_g, _, body_g = self._req("/api/state?path=" + urllib.parse.quote(rk))
        self.assertEqual(st_g, 200)
        sg = json.loads(body_g.decode("utf-8"))
        self.assertEqual(sg["state"]["progress"], 35.5)

        # Add two bookmarks then delete bm1
        self._req(
            "/api/bookmarks",
            method="POST",
            json_body={"action": "add", "rel_key": rk, "id": "bm1", "label": "C1", "created_at": 1000.0},
        )
        self._req(
            "/api/bookmarks",
            method="POST",
            json_body={"action": "add", "rel_key": rk, "id": "bm2", "label": "C2", "created_at": 1005.0},
        )
        self._req(
            "/api/bookmarks",
            method="POST",
            json_body={"action": "remove", "rel_key": rk, "id": "bm1"},
        )

        # Peer sync still has bm1 & bm2 with older/equal timestamp -> bm1 must NOT resurrect!
        st_m, _, body_m = self._req(
            "/api/sync/merge",
            method="POST",
            json_body={
                "state": {
                    rk: {
                        "progress": 20,
                        "status": "reading",
                        "bookmarks": [
                            {"id": "bm1", "label": "C1", "created_at": 1000.0},
                            {"id": "bm2", "label": "C2", "created_at": 1005.0},
                        ],
                        "updated_at": 1006.0,
                    }
                }
            },
        )
        self.assertEqual(st_m, 200)
        dm = json.loads(body_m.decode("utf-8"))
        bm_ids = [b["id"] for b in dm["state"][rk]["bookmarks"]]
        self.assertEqual(bm_ids, ["bm2"])

        # Importing {"annotations": {...}} without "state" must NOT create a ghost "annotations" book
        st_imp, _, _ = self._req(
            "/api/sync/merge",
            method="POST",
            json_body={"annotations": {rk: {"book_title": "唐诗三百首", "annotations": []}}},
        )
        self.assertEqual(st_imp, 200)
        _, _, sync_body = self._req("/api/sync/state")
        sync_state = json.loads(sync_body.decode("utf-8"))["state"]
        self.assertNotIn("annotations", sync_state)

    def test_07_notes_dual_write_permissions_and_global_center(self) -> None:
        rk = "人文历史/唐诗三百首.txt"
        st_a, _, body_a = self._req(
            "/api/annotations",
            method="POST",
            json_body={
                "action": "add",
                "rel_key": rk,
                "book_title": "唐诗三百首",
                "color": "yellow",
                "quote": "孤鸿海上来，池潢不敢顾。",
                "note": "第一行批注\n第二行延展",
                "label": "第一章",
                "progress": 12.0,
            },
        )
        self.assertEqual(st_a, 200)
        da = json.loads(body_a.decode("utf-8"))
        md_name = da["md_filename"]
        self.assertIsNotNone(md_name)

        md_path = self.tmp_path / "notes" / md_name
        self.assertTrue(md_path.exists())
        mode = stat.S_IMODE(md_path.stat().st_mode)
        self.assertEqual(mode, 0o644)
        md_text = md_path.read_text(encoding="utf-8")
        self.assertIn("**笔记**：\n\n第一行批注\n第二行延展", md_text)

        st_list, _, body_list = self._req("/api/notes?q=" + urllib.parse.quote("第一行") + "&only_notes=1")
        self.assertEqual(st_list, 200)
        dl = json.loads(body_list.decode("utf-8"))
        self.assertEqual(dl["total_books"], 1)
        self.assertEqual(dl["total_with_notes"], 1)

        st_dl, hdrs_dl, body_dl = self._req("/api/notes/download?path=" + urllib.parse.quote(rk))
        self.assertEqual(st_dl, 200)
        self.assertIn("text/markdown", {k.lower(): v for k, v in hdrs_dl.items()}.get("content-type", ""))
        self.assertIn("第一行批注", body_dl.decode("utf-8"))

    def test_08_config_rejects_ssrf_url(self) -> None:
        st_bad, _, _ = self._req(
            "/api/config",
            method="POST",
            json_body={"peer_sync_url": "http://169.254.169.254"},
        )
        self.assertEqual(st_bad, 400)

    def test_13_refresh_folder_incremental_add_update_remove(self) -> None:
        sample = self.tmp_path / "sample_docs"
        extra_book = sample / "人文历史" / "唐诗外传.txt"
        new_dir = sample / "新书测试"
        poem_file = sample / "人文历史" / "唐诗三百首.txt"
        orig_poem_bytes = poem_file.read_bytes()

        try:
            # Save reading progress on an existing book to ensure incremental refresh preserves it
            st_p, _, _ = self._req(
                "/api/state",
                method="POST",
                json_body={"rel_key": "人文历史/唐诗三百首.txt", "progress": 67.5, "status": "reading"},
            )
            self.assertEqual(st_p, 200)

            # Create new top-level folder with nested subdir + add/modify files in existing folder
            (new_dir / "子卷").mkdir(parents=True, exist_ok=True)
            (new_dir / "卷一.txt").write_text("第一章 测试内容", encoding="utf-8")
            (new_dir / "子卷" / "增量新书.md").write_text("# 增量新书\n内容", encoding="utf-8")
            extra_book.write_text("外传正文", encoding="utf-8")
            poem_file.write_bytes(orig_poem_bytes + "\n新增一行补注".encode("utf-8"))
            st_stat = poem_file.stat()
            os.utime(poem_file, (st_stat.st_atime, st_stat.st_mtime + 2.0))

            # 1) Root refresh updates top-level collections without recursing into subdirs
            st_root, _, body_root = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "", "recursive": False},
            )
            self.assertEqual(st_root, 200)
            dr = json.loads(body_root.decode("utf-8"))
            self.assertEqual(dr["status"], "ok")
            self.assertFalse(dr["recursive"])
            self.assertIn("新书测试", dr["collections"])

            # 2) Subtree refresh on 新书测试 indexes all 2 new books and makes them searchable
            st_new, _, body_new = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "新书测试", "recursive": True},
            )
            self.assertEqual(st_new, 200)
            dn = json.loads(body_new.decode("utf-8"))
            self.assertEqual(dn["added"], 2)
            self.assertEqual(dn["found_books"], 2)
            self.assertEqual(dn["removed"], 0)
            self.assertEqual(dn["total_books"], 6)

            st_search, _, body_search = self._req("/api/library?search=" + urllib.parse.quote("增量新书"))
            self.assertEqual(st_search, 200)
            ds = json.loads(body_search.decode("utf-8"))
            self.assertEqual(ds["total"], 1)
            self.assertEqual(ds["books"][0]["rel_key"], "新书测试/子卷/增量新书.md")

            # 3) Refresh 人文历史 -> detects 1 added + 1 updated and preserves progress
            st_hum, _, body_hum = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "人文历史", "recursive": True},
            )
            self.assertEqual(st_hum, 200)
            dh = json.loads(body_hum.decode("utf-8"))
            self.assertEqual(dh["added"], 1)
            self.assertEqual(dh["updated"], 1)
            self.assertEqual(dh["removed"], 0)
            self.assertEqual(dh["total_books"], 7)

            st_state, _, body_state = self._req("/api/state?path=" + urllib.parse.quote("人文历史/唐诗三百首.txt"))
            self.assertEqual(st_state, 200)
            self.assertEqual(json.loads(body_state.decode("utf-8"))["state"]["progress"], 67.5)

            # 4) Delete one file and refresh
            (new_dir / "子卷" / "增量新书.md").unlink()
            st_del1, _, body_del1 = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "新书测试", "recursive": True},
            )
            self.assertEqual(st_del1, 200)
            dd1 = json.loads(body_del1.decode("utf-8"))
            self.assertEqual(dd1["removed"], 1)
            self.assertEqual(dd1["found_books"], 1)

            # 5) Delete whole folder -> self-heals stale rows & removes from collections
            shutil.rmtree(new_dir)
            st_del2, _, body_del2 = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "新书测试", "recursive": True},
            )
            self.assertEqual(st_del2, 200)
            dd2 = json.loads(body_del2.decode("utf-8"))
            self.assertEqual(dd2["removed"], 1)
            self.assertEqual(dd2["found_books"], 0)
            self.assertNotIn("新书测试", dd2["collections"])

            # 6) Refresh missing folder not in SQLite -> 404
            st_miss, _, _ = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "新书测试", "recursive": True},
            )
            self.assertEqual(st_miss, 404)

            # 7) Path traversal / outside media_dirs blocked
            st_trav, _, _ = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "../etc", "recursive": True},
            )
            self.assertEqual(st_trav, 400)
            st_abs, _, _ = self._req(
                "/api/library/refresh-folder",
                method="POST",
                json_body={"path": "/etc", "recursive": True},
            )
            self.assertEqual(st_abs, 404)
        finally:
            poem_file.write_bytes(orig_poem_bytes)
            extra_book.unlink(missing_ok=True)
            shutil.rmtree(new_dir, ignore_errors=True)
            self._req("/api/library/refresh-folder", method="POST", json_body={"path": "人文历史", "recursive": True})
            self._req("/api/library/refresh-folder", method="POST", json_body={"path": "", "recursive": False})


class TestMarkdownChapterSplitting(unittest.TestCase):
    def test_small_markdown_stays_single_chapter(self):
        import main as rbook_main

        md = "# 标题一\n\n第一段正文。\n\n## 标题二\n\n第二段正文。\n"
        chapters, toc = rbook_main._split_markdown_into_chapters(md, "短文档")
        self.assertEqual(len(chapters), 1)
        self.assertEqual(chapters[0]["title"], "短文档")
        self.assertEqual(chapters[0]["content"], md)
        self.assertEqual(len(toc), 2)

    def test_large_markdown_splits_by_headings_and_size(self):
        import main as rbook_main

        para = ("这是一段用于测试大 Markdown 自动分章的正文段落，包含足够长度以触发切分。" * 6) + "\n\n"
        # 构造含前言、两章（其中第二章超长且含代码围栏）的大文档
        code_block = "```python\n# 代码里的注释不应被当成标题\nx = 1\n```\n\n"
        md = (
            "前言内容。\n\n"
            + "## 第一章 开端\n\n"
            + (para * 30)
            + "## 第二章 漫长旅途\n\n"
            + (para * 120)
            + code_block
            + (para * 120)
        )
        chapters, toc = rbook_main._split_markdown_into_chapters(
            md, "长篇小说", split_threshold=1000, max_chapter_chars=12000
        )
        # 代码块里的 # 注释不能出现在 toc 中
        self.assertEqual([t["title"] for t in toc], ["第一章 开端", "第二章 漫长旅途"])
        self.assertGreaterEqual(len(chapters), 4)
        self.assertEqual(chapters[0]["title"], "前言")
        self.assertEqual(chapters[1]["title"], "第一章 开端")
        # 第二章超长应被二次切块，且所有章内代码围栏成对闭合
        self.assertTrue(chapters[2]["title"].startswith("第二章 漫长旅途（1/"))
        for idx, ch in enumerate(chapters):
            self.assertEqual(ch["index"], idx)
            self.assertEqual(ch["content"].count("```") % 2, 0)


if __name__ == "__main__":
    unittest.main()
