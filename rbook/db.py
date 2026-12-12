import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    import zhconv
except ImportError:
    zhconv = None

import rbook.constants as C
from rbook.storage import _safe_read_json

DB_WRITE_LOCK = threading.RLock()
_THREAD_LOCAL = threading.local()


def normalize_search_text(text: str) -> str:
    low = (text or "").lower()
    if zhconv is not None and low:
        try:
            return zhconv.convert(low, "zh-hans")
        except Exception:
            return low
    return low


def build_search_haystack(title: str, name: str, rel_key: str, category: str) -> str:
    return normalize_search_text(f"{title} {name} {rel_key} {category}")


def escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def get_db_conn() -> sqlite3.Connection:
    db_path = str(C.DB_FILE.resolve())
    conns: Optional[Dict[str, sqlite3.Connection]] = getattr(_THREAD_LOCAL, "conns", None)
    if conns is None:
        conns = {}
        _THREAD_LOCAL.conns = conns
    conn = conns.get(db_path)
    if conn is None:
        C.DATA_DIR.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(db_path, check_same_thread=False, timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=15000")
        conn.execute("PRAGMA temp_store=MEMORY")
        conns[db_path] = conn
    return conn


def reset_db_connections() -> None:
    conns: Optional[Dict[str, sqlite3.Connection]] = getattr(_THREAD_LOCAL, "conns", None)
    if conns:
        for conn in conns.values():
            try:
                conn.close()
            except Exception:
                pass
        conns.clear()


def _create_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS books (
            rel_key TEXT PRIMARY KEY,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            title_lower TEXT NOT NULL,
            name TEXT NOT NULL,
            ext TEXT NOT NULL,
            category TEXT NOT NULL,
            folder TEXT NOT NULL,
            abs_path TEXT NOT NULL,
            media_dir TEXT NOT NULL,
            size INTEGER NOT NULL DEFAULT 0,
            mtime REAL NOT NULL DEFAULT 0,
            has_cover INTEGER NOT NULL DEFAULT 0,
            search_hay TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_books_ext ON books(ext);
        CREATE INDEX IF NOT EXISTS idx_books_category ON books(category);
        CREATE INDEX IF NOT EXISTS idx_books_folder ON books(folder);
        CREATE INDEX IF NOT EXISTS idx_books_title_lower ON books(title_lower);
        CREATE INDEX IF NOT EXISTS idx_books_mtime ON books(mtime DESC);
        CREATE INDEX IF NOT EXISTS idx_books_size ON books(size DESC);

        CREATE TABLE IF NOT EXISTS reading_state (
            rel_key TEXT PRIMARY KEY,
            progress REAL NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'new',
            favorite INTEGER NOT NULL DEFAULT 0,
            locator_json TEXT NOT NULL DEFAULT '""',
            bookmarks_json TEXT NOT NULL DEFAULT '[]',
            bookmark_deleted_ids_json TEXT NOT NULL DEFAULT '{}',
            updated_at REAL NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_rs_updated_at ON reading_state(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_rs_status ON reading_state(status);
        CREATE INDEX IF NOT EXISTS idx_rs_favorite ON reading_state(favorite);
        """
    )


def get_meta(key: str, default: Optional[str] = None) -> Optional[str]:
    conn = get_db_conn()
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return row["value"] if row is not None else default


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO meta(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def _migrate_legacy_library_cache(conn: sqlite3.Connection) -> int:
    cnt_row = conn.execute("SELECT COUNT(*) AS c FROM books").fetchone()
    if cnt_row is not None and int(cnt_row["c"]) > 0:
        return 0
    if not C.LIBRARY_CACHE_FILE.exists():
        return 0

    t0 = time.time()
    cache_data, ok = _safe_read_json(C.LIBRARY_CACHE_FILE, {})
    if not ok or not isinstance(cache_data, dict):
        return 0

    raw_books = cache_data.get("books")
    if not isinstance(raw_books, list) or not raw_books:
        return 0

    collections = cache_data.get("collections")
    if not isinstance(collections, list):
        collections = []
    updated_at = float(cache_data.get("updated_at") or time.time())

    rows: List[Tuple[Any, ...]] = []
    seen = set()
    for b in raw_books:
        if not isinstance(b, dict):
            continue
        rk = str(b.get("rel_key") or "").strip()
        if not rk or rk in seen:
            continue
        seen.add(rk)
        title = str(b.get("title") or Path(rk).stem)
        name = str(b.get("name") or Path(rk).name)
        ext = str(b.get("ext") or Path(rk).suffix.lstrip(".")).lower()
        category = str(b.get("category") or "根目录")
        folder = str(b.get("folder") or "")
        abs_path = str(b.get("abs_path") or "")
        media_dir = str(b.get("media_dir") or "")
        book_id = str(b.get("id") or "")
        size_val = int(b.get("size") or 0)
        mtime_val = float(b.get("mtime") or 0.0)
        has_cover = 1 if b.get("has_cover") else 0
        search_hay = build_search_haystack(title, name, rk, category)
        rows.append(
            (
                rk,
                book_id,
                title,
                title.lower(),
                name,
                ext,
                category,
                folder,
                abs_path,
                media_dir,
                size_val,
                mtime_val,
                has_cover,
                search_hay,
            )
        )

    if not rows:
        return 0

    with conn:
        conn.executemany(
            """
            INSERT OR REPLACE INTO books(
                rel_key, id, title, title_lower, name, ext, category, folder,
                abs_path, media_dir, size, mtime, has_cover, search_hay
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        set_meta(conn, "collections", json.dumps(collections, ensure_ascii=False))
        set_meta(conn, "library_updated_at", str(updated_at))

    C.logger.info(
        "Migrated %d books from library_cache.json into SQLite in %.2fs",
        len(rows),
        time.time() - t0,
    )
    return len(rows)


def _migrate_legacy_reading_state(conn: sqlite3.Connection) -> int:
    cnt_row = conn.execute("SELECT COUNT(*) AS c FROM reading_state").fetchone()
    if cnt_row is not None and int(cnt_row["c"]) > 0:
        return 0
    if not C.STATE_FILE.exists():
        return 0

    raw_state, ok = _safe_read_json(C.STATE_FILE, {})
    if not ok or not isinstance(raw_state, dict) or not raw_state:
        return 0

    rows: List[Tuple[Any, ...]] = []
    for rk, val in raw_state.items():
        if not isinstance(rk, str) or not rk.strip() or not isinstance(val, dict):
            continue
        progress = float(val.get("progress") or 0.0)
        status = str(val.get("status") or "new")
        if status not in ("new", "reading", "want", "finished"):
            status = "new"
        favorite = 1 if val.get("favorite") else 0
        locator_json = json.dumps(val.get("locator", ""), ensure_ascii=False)
        bookmarks_json = json.dumps(val.get("bookmarks", []), ensure_ascii=False)
        del_ids = val.get("bookmark_deleted_ids")
        del_ids_json = json.dumps(del_ids if isinstance(del_ids, dict) else {}, ensure_ascii=False)
        updated_at = float(val.get("updated_at") or 0.0)
        rows.append(
            (
                rk,
                progress,
                status,
                favorite,
                locator_json,
                bookmarks_json,
                del_ids_json,
                updated_at,
            )
        )

    if not rows:
        return 0

    with conn:
        conn.executemany(
            """
            INSERT OR REPLACE INTO reading_state(
                rel_key, progress, status, favorite, locator_json,
                bookmarks_json, bookmark_deleted_ids_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )

    C.logger.info("Migrated %d reading_state entries into SQLite", len(rows))
    return len(rows)


def init_db_and_migrate() -> None:
    with DB_WRITE_LOCK:
        conn = get_db_conn()
        _create_schema(conn)
        set_meta(conn, "schema_version", "1")
        conn.commit()
        _migrate_legacy_library_cache(conn)
        _migrate_legacy_reading_state(conn)
