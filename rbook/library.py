import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import unquote

from fastapi import HTTPException

import rbook.constants as C
from rbook.config import get_config, get_effective_media_dirs
from rbook.covers import (
    _cover_md5_for_rel_key,
    _find_cached_or_sidecar_cover,
    build_cover_url,
    start_cover_warmer_if_needed,
)
from rbook.db import (
    DB_WRITE_LOCK,
    build_search_haystack,
    escape_like,
    get_db_conn,
    get_meta,
    normalize_search_text,
    set_meta,
)
from rbook.notes import get_note_count, get_total_noted_books_count
from rbook.paths import dir_hash6
from rbook.state import _format_progress, _normalize_bookmarks_list, _safe_json_loads

SCAN_STATE: Dict[str, Any] = {
    "scanning": False,
    "scanned_dirs": 0,
    "found_books": 0,
    "last_scan_time": 0.0,
    "warmer_running": False,
    "error": None,
}
SCAN_THREAD_LOCK = threading.Lock()


def _is_cloud_sync_process_active() -> bool:
    """检测系统是否存在 flush_gdrive.sh 或 rclone move 进程。"""
    try:
        res = subprocess.run(
            ["ps", "-eo", "args"],
            capture_output=True,
            text=True,
            timeout=1.5,
        )
        out = res.stdout or ""
        if "flush_gdrive.sh" in out or "rclone move" in out:
            return True
    except Exception:
        pass
    return False


def _record_to_sql_row(rec: Dict[str, Any]) -> Tuple[Any, ...]:
    rk = rec["rel_key"]
    search_hay = build_search_haystack(rec["title"], rec["name"], rk, rec["category"])
    return (
        rk,
        rec["id"],
        rec["title"],
        rec["title"].lower(),
        rec["name"],
        rec["ext"],
        rec["category"],
        rec["folder"],
        rec["abs_path"],
        rec["media_dir"],
        rec["size"],
        rec["mtime"],
        1 if rec["has_cover"] else 0,
        search_hay,
    )


def _call_rclone_vfs_refresh(
    rc_url: str, rc_dir: str, is_recursive: bool, timeout_sec: float
) -> Tuple[bool, str]:
    payload: Dict[str, str] = {"recursive": "true" if is_recursive else "false"}
    if rc_dir:
        payload["dir"] = rc_dir
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"{rc_url}/vfs/refresh",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    parsed = json.loads(raw) if raw else {}
    res_map = parsed.get("result") if isinstance(parsed, dict) else None
    if isinstance(res_map, dict):
        if rc_dir in res_map:
            status_val = str(res_map[rc_dir])
            return (status_val == "OK", status_val)
        if not rc_dir and "" in res_map:
            status_val = str(res_map[""])
            return (status_val == "OK", status_val)
        if len(res_map) == 1:
            only_val = str(next(iter(res_map.values())))
            return (only_val == "OK", only_val)
    return (False, str(parsed))


def refresh_rclone_vfs_path(
    target_abs: Path,
    recursive: bool = False,
    timeout: float = 15.0,
    stop_at_abs: Optional[Path] = None,
) -> bool:
    """
    通过 Rclone 本机 RC 接口精确刷新目标目录在 VFS 中的目录缓存（best-effort，失败仅记录警告）。
    """
    rc_url = (getattr(C, "RCLONE_RC_URL", "") or "").strip().rstrip("/")
    mount_raw = (getattr(C, "RCLONE_MOUNT_DIR", "") or "").strip()
    if not rc_url or not mount_raw:
        return False

    mount_norm = os.path.normpath(mount_raw)
    target_norm = os.path.normpath(str(target_abs))
    try:
        if os.path.commonpath([mount_norm, target_norm]) != mount_norm:
            return False
    except ValueError:
        return False

    def _to_rc_dir(abs_norm: str) -> str:
        rel = os.path.relpath(abs_norm, mount_norm)
        if rel == ".":
            return ""
        return PurePosixPath(*Path(rel).parts).as_posix()

    rc_dir = _to_rc_dir(target_norm)
    use_recursive = False if not rc_dir else bool(recursive)

    try:
        ok, detail = _call_rclone_vfs_refresh(rc_url, rc_dir, use_recursive, timeout)
        if ok:
            return True

        detail_low = (detail or "").lower()
        if ("not exist" in detail_low or "not found" in detail_low) and rc_dir:
            start_norm = mount_norm
            if stop_at_abs is not None:
                stop_norm = os.path.normpath(str(stop_at_abs))
                try:
                    if (
                        os.path.commonpath([mount_norm, stop_norm]) == mount_norm
                        and os.path.commonpath([stop_norm, target_norm]) == stop_norm
                        and stop_norm != target_norm
                    ):
                        start_norm = stop_norm
                except ValueError:
                    pass

            if start_norm != target_norm:
                parent_norm = os.path.dirname(target_norm)
                ancestors: List[str] = [_to_rc_dir(start_norm)]
                if parent_norm != start_norm and os.path.commonpath([start_norm, parent_norm]) == start_norm:
                    rel_parent = os.path.relpath(parent_norm, start_norm)
                    if rel_parent != ".":
                        cur = start_norm
                        for seg in Path(rel_parent).parts:
                            cur = os.path.join(cur, seg)
                            ancestors.append(_to_rc_dir(cur))
                for anc_dir in ancestors:
                    try:
                        _call_rclone_vfs_refresh(rc_url, anc_dir, False, min(timeout, 15.0))
                    except Exception:
                        break
                ok_retry, detail_retry = _call_rclone_vfs_refresh(rc_url, rc_dir, use_recursive, timeout)
                if ok_retry:
                    return True
                C.logger.warning("Rclone vfs/refresh retry not OK for '%s': %s", rc_dir, detail_retry)
                return False

        C.logger.warning("Rclone vfs/refresh returned non-OK for '%s': %s", rc_dir, detail)
        return False
    except Exception as exc:
        C.logger.warning("Rclone vfs/refresh failed for '%s': %s", target_abs, exc)
        return False


def _query_global_counts(conn: Any) -> Dict[str, int]:
    book_exts_sql = ", ".join(f"'{e}'" for e in C.BOOK_CATEGORY_EXTS)
    agg_row = conn.execute(
        f"""
        SELECT
            COUNT(*) AS total_all,
            COALESCE(SUM(CASE WHEN COALESCE(rs.favorite, 0) = 1 THEN 1 ELSE 0 END), 0) AS favorites,
            COALESCE(SUM(CASE WHEN COALESCE(rs.status, 'new') = 'want' THEN 1 ELSE 0 END), 0) AS want,
            COALESCE(SUM(CASE WHEN COALESCE(rs.status, 'new') = 'finished' THEN 1 ELSE 0 END), 0) AS finished,
            COALESCE(SUM(CASE WHEN b.ext IN ({book_exts_sql}) THEN 1 ELSE 0 END), 0) AS books,
            COALESCE(SUM(CASE WHEN b.ext = 'pdf' THEN 1 ELSE 0 END), 0) AS pdfs,
            COALESCE(SUM(CASE WHEN b.ext = 'md' THEN 1 ELSE 0 END), 0) AS markdown
        FROM books b
        LEFT JOIN reading_state rs ON b.rel_key = rs.rel_key
        """
    ).fetchone()

    return {
        "favorites": int(agg_row["favorites"]) if agg_row else 0,
        "all": int(agg_row["total_all"]) if agg_row else 0,
        "want": int(agg_row["want"]) if agg_row else 0,
        "finished": int(agg_row["finished"]) if agg_row else 0,
        "books": int(agg_row["books"]) if agg_row else 0,
        "pdfs": int(agg_row["pdfs"]) if agg_row else 0,
        "markdown": int(agg_row["markdown"]) if agg_row else 0,
        "noted_books": get_total_noted_books_count(),
    }


def _build_book_record(
    entry_path: Path,
    stat_res: os.stat_result,
    media_dir: Path,
    cloud_restricted: bool = True,
    check_cover: bool = False,
    rel_key_override: Optional[str] = None,
) -> Dict[str, Any]:
    rel_path = entry_path.relative_to(media_dir)
    rel_key = rel_key_override or rel_path.as_posix()
    parts = rel_path.parts
    category = parts[0] if len(parts) > 1 else "根目录"
    folder = rel_path.parent.as_posix()
    if folder == ".":
        folder = ""

    ext = entry_path.suffix.lower().lstrip(".")
    cov_path = (
        _find_cached_or_sidecar_cover(
            rel_key,
            entry_path,
            check_sidecar=not cloud_restricted,
        )
        if check_cover
        else None
    )
    has_cover = cov_path is not None

    return {
        "id": _cover_md5_for_rel_key(rel_key),
        "rel_key": rel_key,
        "path": rel_key,
        "abs_path": str(entry_path),
        "media_dir": str(media_dir),
        "name": entry_path.name,
        "title": entry_path.stem,
        "ext": ext,
        "format": ext.upper(),
        "category": category,
        "folder": folder,
        "size": stat_res.st_size,
        "mtime": stat_res.st_mtime,
        "has_cover": has_cover,
        "cover_url": build_cover_url(rel_key, cov_path),
    }


def _row_to_library_book(
    row: Any,
    cloud_restricted: bool,
    verify_cover: bool = True,
) -> Dict[str, Any]:
    rk = str(row["rel_key"])
    abs_str = str(row["abs_path"] or "")
    abs_p = Path(abs_str) if abs_str else None
    if verify_cover:
        cov_file = _find_cached_or_sidecar_cover(
            rk,
            abs_p,
            check_sidecar=not cloud_restricted,
        )
        has_cover = cov_file is not None
        cover_url = build_cover_url(rk, cov_file)
    else:
        has_cover = bool(row["has_cover"])
        cover_url = build_cover_url(rk, None)

    progress_val = row["rs_progress"] if "rs_progress" in row.keys() else 0
    status_val = row["rs_status"] if "rs_status" in row.keys() else "new"
    fav_val = row["rs_favorite"] if "rs_favorite" in row.keys() else 0
    locator_raw = row["rs_locator_json"] if "rs_locator_json" in row.keys() else ""
    bms_raw = row["rs_bookmarks_json"] if "rs_bookmarks_json" in row.keys() else "[]"
    updated_raw = row["rs_updated_at"] if "rs_updated_at" in row.keys() else 0.0

    return {
        "id": str(row["id"] or _cover_md5_for_rel_key(rk)),
        "rel_key": rk,
        "path": rk,
        "abs_path": abs_str,
        "media_dir": str(row["media_dir"] or ""),
        "name": str(row["name"]),
        "title": str(row["title"]),
        "ext": str(row["ext"]),
        "format": str(row["ext"]).upper(),
        "category": str(row["category"]),
        "folder": str(row["folder"]),
        "size": int(row["size"] or 0),
        "mtime": float(row["mtime"] or 0.0),
        "has_cover": has_cover,
        "cover_url": cover_url,
        "progress": _format_progress(float(progress_val or 0.0)),
        "status": str(status_val or "new"),
        "favorite": bool(fav_val),
        "locator": _safe_json_loads(locator_raw, ""),
        "bookmarks": _normalize_bookmarks_list(_safe_json_loads(bms_raw, [])),
        "updated_at": float(updated_raw or 0.0),
        "cloud_restricted_mode": cloud_restricted,
        "annotation_count": get_note_count(rk),
    }


def get_recent_reading_books(limit: int = 12, cfg: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    conf = cfg or get_config()
    cloud_restricted = bool(conf.get("cloud_restricted_mode", True))
    conn = get_db_conn()
    rows = conn.execute(
        """
        SELECT
            b.*,
            rs.progress AS rs_progress,
            rs.status AS rs_status,
            rs.favorite AS rs_favorite,
            rs.locator_json AS rs_locator_json,
            rs.bookmarks_json AS rs_bookmarks_json,
            rs.updated_at AS rs_updated_at
        FROM reading_state rs
        JOIN books b ON rs.rel_key = b.rel_key
        WHERE rs.updated_at > 0
          AND rs.status IN ('reading', 'want')
          AND rs.progress > 0
          AND rs.progress < 99.5
        ORDER BY rs.updated_at DESC
        LIMIT ?
        """,
        (max(1, min(50, int(limit))),),
    ).fetchall()
    return [_row_to_library_book(r, cloud_restricted, verify_cover=True) for r in rows]


def query_library_paginated(
    page: int,
    page_size: int,
    category: str,
    search: str,
    folder: str,
    sort_by: str,
    cfg: Dict[str, Any],
) -> Dict[str, Any]:
    """
    在 SQLite 索引表上毫秒级完成 2.6 万册书库的统计计数、过滤、排序与分页切片。
    """
    conn = get_db_conn()
    cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))

    collections_raw = get_meta("collections", "[]")
    collections = _safe_json_loads(collections_raw or "[]", [])
    if not isinstance(collections, list):
        collections = []
    updated_at = float(get_meta("library_updated_at", "0") or 0.0)
    if updated_at and not SCAN_STATE["last_scan_time"]:
        SCAN_STATE["last_scan_time"] = updated_at

    # 1) 单次聚合 SQL 获取全局分类计数
    book_exts_sql = ", ".join(f"'{e}'" for e in C.BOOK_CATEGORY_EXTS)
    counts = _query_global_counts(conn)

    # 2) 构建参数化过滤条件
    where_clauses: List[str] = []
    params: List[Any] = []

    cat_key = (category or "all").strip()
    cat_lower = cat_key.lower()
    if cat_lower in ("all", ""):
        pass
    elif cat_lower == "favorites":
        where_clauses.append("COALESCE(rs.favorite, 0) = 1")
    elif cat_lower == "want":
        where_clauses.append("COALESCE(rs.status, 'new') = 'want'")
    elif cat_lower == "finished":
        where_clauses.append("COALESCE(rs.status, 'new') = 'finished'")
    elif cat_lower == "books":
        where_clauses.append(f"b.ext IN ({book_exts_sql})")
    elif cat_lower in ("pdfs", "pdf"):
        where_clauses.append("b.ext = 'pdf'")
    elif cat_lower in ("markdown", "md"):
        where_clauses.append("b.ext = 'md'")
    else:
        where_clauses.append("(b.category = ? OR b.folder = ? OR b.folder LIKE ? ESCAPE '\\')")
        params.extend([cat_key, cat_key, f"{escape_like(cat_key)}/%"])

    folder_clean = (folder or "").strip().strip("/")
    if folder_clean:
        where_clauses.append("(b.folder = ? OR b.folder LIKE ? ESCAPE '\\')")
        params.extend([folder_clean, f"{escape_like(folder_clean)}/%"])

    q_tokens = [tok for tok in normalize_search_text(search or "").split() if tok]
    for tok in q_tokens:
        where_clauses.append("b.search_hay LIKE ? ESCAPE '\\'")
        params.append(f"%{escape_like(tok)}%")

    where_sql = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""

    # 3) 排序与分页
    sort_mode = (sort_by or "").strip().lower()
    if sort_mode == "title":
        order_sql = "ORDER BY b.title_lower ASC, b.rel_key ASC"
    elif sort_mode == "mtime":
        order_sql = "ORDER BY b.mtime DESC, b.title_lower ASC"
    elif sort_mode == "size":
        order_sql = "ORDER BY b.size DESC, b.title_lower ASC"
    else:
        order_sql = "ORDER BY COALESCE(rs.updated_at, 0.0) DESC, b.title_lower ASC"

    total_row = conn.execute(
        f"""
        SELECT COUNT(*) AS cnt
        FROM books b
        LEFT JOIN reading_state rs ON b.rel_key = rs.rel_key
        {where_sql}
        """,
        params,
    ).fetchone()
    total_matched = int(total_row["cnt"]) if total_row else 0

    safe_page = max(1, int(page or 1))
    safe_page_size = max(1, min(500, int(page_size or 60)))
    start_idx = (safe_page - 1) * safe_page_size
    end_idx = start_idx + safe_page_size

    rows = conn.execute(
        f"""
        SELECT
            b.*,
            rs.progress AS rs_progress,
            rs.status AS rs_status,
            rs.favorite AS rs_favorite,
            rs.locator_json AS rs_locator_json,
            rs.bookmarks_json AS rs_bookmarks_json,
            rs.updated_at AS rs_updated_at
        FROM books b
        LEFT JOIN reading_state rs ON b.rel_key = rs.rel_key
        {where_sql}
        {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*params, safe_page_size, start_idx],
    ).fetchall()

    page_slice = [_row_to_library_book(r, cloud_restricted, verify_cover=True) for r in rows]
    total_pages = max(1, (total_matched + safe_page_size - 1) // safe_page_size)

    recent_books: List[Dict[str, Any]] = []
    if safe_page == 1 and not q_tokens and not folder_clean and cat_lower in ("all", "favorites", ""):
        recent_books = get_recent_reading_books(10, cfg=cfg)

    return {
        "books": page_slice,
        "recent_books": recent_books,
        "collections": collections,
        "total": total_matched,
        "page": safe_page,
        "page_size": safe_page_size,
        "total_pages": total_pages,
        "has_more": end_idx < total_matched,
        "counts": counts,
        "updated_at": updated_at,
        "config": cfg,
        "scan_status": dict(SCAN_STATE),
    }


_BOOKS_INSERT_SQL = """
INSERT OR REPLACE INTO books(
    rel_key, id, title, title_lower, name, ext, category, folder,
    abs_path, media_dir, size, mtime, has_cover, search_hay
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
"""


def _scan_library_worker() -> None:
    if not SCAN_THREAD_LOCK.acquire(blocking=False):
        return
    try:
        SCAN_STATE["scanning"] = True
        SCAN_STATE["scanned_dirs"] = 0
        SCAN_STATE["found_books"] = 0
        SCAN_STATE["error"] = None

        cfg = get_config()
        media_dirs = get_effective_media_dirs()
        cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))
        avoid_cloud = _is_cloud_sync_process_active()

        sql_rows: List[Tuple[Any, ...]] = []
        books_for_warmer: List[Dict[str, Any]] = []
        collections_set: List[str] = []
        seen_rel_keys: Set[str] = set()

        for mdir in media_dirs:
            mdir_tag = dir_hash6(mdir)
            refresh_rclone_vfs_path(mdir, recursive=True, timeout=60.0, stop_at_abs=mdir)

            try:
                with os.scandir(str(mdir)) as it:
                    for top_entry in sorted(it, key=lambda e: e.name.lower()):
                        if top_entry.name.startswith("."):
                            continue
                        try:
                            if top_entry.is_dir(follow_symlinks=False):
                                if top_entry.name not in collections_set:
                                    collections_set.append(top_entry.name)
                        except Exception:
                            continue
            except Exception as exc:
                C.logger.warning("Failed listing collections in %s: %s", mdir, exc)

            stack = [mdir]
            while stack:
                curr_dir = stack.pop()
                SCAN_STATE["scanned_dirs"] += 1
                if avoid_cloud:
                    time.sleep(0.05)

                try:
                    with os.scandir(str(curr_dir)) as it:
                        entries = sorted(list(it), key=lambda e: e.name.lower())
                except Exception as exc:
                    C.logger.warning("Failed scanning dir %s: %s", curr_dir, exc)
                    continue

                subdirs: List[Path] = []
                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            subdirs.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            suffix = Path(entry.name).suffix.lower()
                            if suffix in C.SUPPORTED_EXTENSIONS:
                                st = entry.stat(follow_symlinks=False)
                                entry_p = Path(entry.path)
                                rel_posix = entry_p.relative_to(mdir).as_posix()
                                rk = rel_posix
                                if rk in seen_rel_keys:
                                    rk = f"@{mdir_tag}/{rel_posix}"
                                if rk in seen_rel_keys:
                                    continue
                                seen_rel_keys.add(rk)

                                rec = _build_book_record(
                                    entry_p,
                                    st,
                                    mdir,
                                    cloud_restricted=cloud_restricted,
                                    check_cover=True,
                                    rel_key_override=rk,
                                )
                                sql_rows.append(_record_to_sql_row(rec))
                                books_for_warmer.append(rec)
                                SCAN_STATE["found_books"] = len(sql_rows)
                    except Exception:
                        continue

                for sd in reversed(subdirs):
                    stack.append(sd)

        now_ts = time.time()
        with DB_WRITE_LOCK:
            conn = get_db_conn()
            with conn:
                conn.execute("DELETE FROM books")
                if sql_rows:
                    conn.executemany(_BOOKS_INSERT_SQL, sql_rows)
                set_meta(conn, "collections", json.dumps(collections_set, ensure_ascii=False))
                set_meta(conn, "library_updated_at", str(now_ts))

        SCAN_STATE["last_scan_time"] = now_ts
        C.logger.info("Library scan finished: %d books across %d dirs", len(sql_rows), SCAN_STATE["scanned_dirs"])

        if not cloud_restricted and books_for_warmer:
            start_cover_warmer_if_needed(books_for_warmer, SCAN_STATE)

    except Exception as exc:
        SCAN_STATE["error"] = str(exc)
        C.logger.exception("Library scan failed: %s", exc)
    finally:
        SCAN_STATE["scanning"] = False
        SCAN_THREAD_LOCK.release()


def trigger_background_scan() -> bool:
    if SCAN_STATE.get("scanning") or SCAN_THREAD_LOCK.locked():
        return False
    SCAN_STATE["scanning"] = True
    try:
        t = threading.Thread(target=_scan_library_worker, daemon=True)
        t.start()
        return True
    except Exception as exc:
        SCAN_STATE["scanning"] = False
        C.logger.exception("Failed to start background scan thread: %s", exc)
        return False


def _normalize_refresh_target_rel(path_param: str, media_dirs: List[Path]) -> str:
    raw_param = unquote(path_param or "").strip()
    if "\x00" in raw_param or "\\" in raw_param:
        raise HTTPException(status_code=400, detail="非法的目录路径")
    if any(seg == ".." for seg in PurePosixPath(raw_param).parts):
        raise HTTPException(status_code=400, detail="非法的目录路径")

    cleaned = raw_param.strip("/")
    if not cleaned:
        return ""

    cand_abs = Path(raw_param)
    if cand_abs.is_absolute():
        cand_norm = Path(os.path.normpath(str(cand_abs)))
        matched_rel: Optional[str] = None
        for mdir in media_dirs:
            try:
                rel = cand_norm.relative_to(mdir)
                matched_rel = "" if rel.as_posix() == "." else rel.as_posix()
                break
            except ValueError:
                continue
        if matched_rel is None:
            try:
                cand_res = cand_abs.resolve()
                for mdir in media_dirs:
                    try:
                        rel = cand_res.relative_to(mdir)
                        matched_rel = "" if rel.as_posix() == "." else rel.as_posix()
                        break
                    except ValueError:
                        continue
            except Exception:
                pass
        if matched_rel is None:
            raise HTTPException(status_code=404, detail="目标目录不在已授权的媒体目录中")
        return matched_rel

    parts = [seg for seg in PurePosixPath(cleaned).parts if seg and seg not in ("/", ".")]
    return "/".join(parts)


def refresh_folder_sync(path_param: str, recursive: Optional[bool] = None) -> Dict[str, Any]:
    """
    对指定目录（或其子树）执行增量扫描，并在同一 SQLite 事务内局部更新 books 索引，
    完全保留原有 reading_state、bookmarks 与 notes。
    """
    if not SCAN_THREAD_LOCK.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="当前已有扫描任务正在运行，请稍候重试")

    try:
        if SCAN_STATE.get("scanning"):
            raise HTTPException(status_code=409, detail="当前已有全库扫描任务正在运行，请稍候重试")

        cfg = get_config()
        media_dirs = get_effective_media_dirs()
        cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))
        avoid_cloud = _is_cloud_sync_process_active()

        cleaned = _normalize_refresh_target_rel(path_param, media_dirs)
        sql_rows: List[Tuple[Any, ...]] = []
        new_meta: Dict[str, Tuple[int, float]] = {}
        seen_rk: Set[str] = set()
        scanned_dirs = 0
        vfs_refreshed = False

        if not cleaned:
            use_recursive = False
            collections_set: List[str] = []

            for mdir in media_dirs:
                if refresh_rclone_vfs_path(mdir, recursive=False, timeout=15.0, stop_at_abs=mdir):
                    vfs_refreshed = True
                scanned_dirs += 1
                mdir_tag = dir_hash6(mdir)
                try:
                    with os.scandir(str(mdir)) as it:
                        entries = sorted(list(it), key=lambda e: e.name.lower())
                except Exception as exc:
                    C.logger.warning("Folder refresh scandir failed for %s: %s", mdir, exc)
                    continue

                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if entry.name not in collections_set:
                                collections_set.append(entry.name)
                        elif entry.is_file(follow_symlinks=False):
                            if Path(entry.name).suffix.lower() in C.SUPPORTED_EXTENSIONS:
                                st = entry.stat(follow_symlinks=False)
                                entry_p = Path(entry.path)
                                rel_posix = entry_p.relative_to(mdir).as_posix()
                                rk = rel_posix if rel_posix not in seen_rk else f"@{mdir_tag}/{rel_posix}"
                                if rk in seen_rk:
                                    continue
                                seen_rk.add(rk)

                                rec = _build_book_record(
                                    entry_p,
                                    st,
                                    mdir,
                                    cloud_restricted=cloud_restricted,
                                    check_cover=True,
                                    rel_key_override=rk,
                                )
                                sql_rows.append(_record_to_sql_row(rec))
                                new_meta[rk] = (int(rec["size"]), float(rec["mtime"]))
                    except Exception:
                        continue

            collections_set.sort(key=lambda s: s.lower())
            now_ts = time.time()
            with DB_WRITE_LOCK:
                conn = get_db_conn()
                with conn:
                    old_rows = conn.execute(
                        "SELECT rel_key, size, mtime FROM books WHERE folder = ''"
                    ).fetchall()
                    old_map = {
                        str(r["rel_key"]): (int(r["size"] or 0), float(r["mtime"] or 0.0))
                        for r in old_rows
                    }
                    added = sum(1 for rk in new_meta if rk not in old_map)
                    updated = sum(1 for rk, meta in new_meta.items() if rk in old_map and old_map[rk] != meta)
                    removed = sum(1 for rk in old_map if rk not in new_meta)

                    conn.execute("DELETE FROM books WHERE folder = ''")
                    if sql_rows:
                        conn.executemany(_BOOKS_INSERT_SQL, sql_rows)
                    set_meta(conn, "collections", json.dumps(collections_set, ensure_ascii=False))
                    set_meta(conn, "library_updated_at", str(now_ts))
                    counts = _query_global_counts(conn)

            SCAN_STATE["last_scan_time"] = now_ts
            C.logger.info(
                "Root folder refresh done: found=%d added=%d updated=%d removed=%d",
                len(sql_rows), added, updated, removed,
            )
            return {
                "status": "ok",
                "path": "",
                "recursive": False,
                "scanned_dirs": scanned_dirs,
                "found_books": len(sql_rows),
                "added": added,
                "updated": updated,
                "removed": removed,
                "total_books": counts["all"],
                "vfs_refreshed": vfs_refreshed,
                "counts": counts,
                "collections": collections_set,
            }

        use_recursive = True if recursive is None else bool(recursive)
        matched_targets: List[Tuple[Path, Path]] = []

        for mdir in media_dirs:
            cand_norm = Path(os.path.normpath(str(mdir / cleaned)))
            try:
                cand_norm.relative_to(mdir)
            except ValueError:
                continue

            if refresh_rclone_vfs_path(cand_norm, recursive=use_recursive, timeout=25.0, stop_at_abs=mdir):
                vfs_refreshed = True

            try:
                if cand_norm.exists() and cand_norm.is_dir() and not cand_norm.is_symlink():
                    cand_res = cand_norm.resolve()
                    cand_res.relative_to(mdir)
                    matched_targets.append((mdir, cand_norm))
            except Exception:
                continue

        for matched_mdir, target_dir in matched_targets:
            mdir_tag = dir_hash6(matched_mdir)
            stack = [target_dir]
            while stack:
                curr_dir = stack.pop()
                scanned_dirs += 1
                if avoid_cloud:
                    time.sleep(0.05)

                try:
                    with os.scandir(str(curr_dir)) as it:
                        entries = sorted(list(it), key=lambda e: e.name.lower())
                except Exception as exc:
                    C.logger.warning("Folder refresh scandir failed for %s: %s", curr_dir, exc)
                    continue

                subdirs: List[Path] = []
                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if use_recursive:
                                subdirs.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            if Path(entry.name).suffix.lower() in C.SUPPORTED_EXTENSIONS:
                                st = entry.stat(follow_symlinks=False)
                                entry_p = Path(entry.path)
                                rel_posix = entry_p.relative_to(matched_mdir).as_posix()
                                rk = rel_posix if rel_posix not in seen_rk else f"@{mdir_tag}/{rel_posix}"
                                if rk in seen_rk:
                                    continue
                                seen_rk.add(rk)

                                rec = _build_book_record(
                                    entry_p,
                                    st,
                                    matched_mdir,
                                    cloud_restricted=cloud_restricted,
                                    check_cover=True,
                                    rel_key_override=rk,
                                )
                                sql_rows.append(_record_to_sql_row(rec))
                                new_meta[rk] = (int(rec["size"]), float(rec["mtime"]))
                    except Exception:
                        continue

                if use_recursive:
                    for sd in reversed(subdirs):
                        stack.append(sd)

        if use_recursive:
            scope_where = "folder = ? OR folder LIKE ? ESCAPE '\\'"
            scope_params: Tuple[Any, ...] = (cleaned, f"{escape_like(cleaned)}/%")
        else:
            scope_where = "folder = ?"
            scope_params = (cleaned,)

        now_ts = time.time()
        with DB_WRITE_LOCK:
            conn = get_db_conn()
            old_rows = conn.execute(
                f"SELECT rel_key, size, mtime FROM books WHERE {scope_where}",
                scope_params,
            ).fetchall()

            if not matched_targets and not old_rows:
                raise HTTPException(status_code=404, detail="目标目录不存在或不在已授权的媒体目录中")

            old_map = {
                str(r["rel_key"]): (int(r["size"] or 0), float(r["mtime"] or 0.0))
                for r in old_rows
            }
            added = sum(1 for rk in new_meta if rk not in old_map)
            updated = sum(1 for rk, meta in new_meta.items() if rk in old_map and old_map[rk] != meta)
            removed = sum(1 for rk in old_map if rk not in new_meta)

            existing_row = conn.execute("SELECT value FROM meta WHERE key = 'collections'").fetchone()
            existing_collections = _safe_json_loads(
                str(existing_row["value"]) if existing_row else "[]", []
            )
            if not isinstance(existing_collections, list):
                existing_collections = []
            collections_out = [str(c) for c in existing_collections if isinstance(c, str) and c]

            top_cat = cleaned.split("/", 1)[0]
            if matched_targets:
                if top_cat and top_cat not in collections_out:
                    collections_out.append(top_cat)
                    collections_out.sort(key=lambda s: s.lower())
            elif cleaned == top_cat and top_cat in collections_out:
                collections_out = [c for c in collections_out if c != top_cat]

            with conn:
                conn.execute(f"DELETE FROM books WHERE {scope_where}", scope_params)
                if sql_rows:
                    conn.executemany(_BOOKS_INSERT_SQL, sql_rows)
                set_meta(conn, "collections", json.dumps(collections_out, ensure_ascii=False))
                set_meta(conn, "library_updated_at", str(now_ts))
                counts = _query_global_counts(conn)

        SCAN_STATE["last_scan_time"] = now_ts
        C.logger.info(
            "Folder refresh done (%s, rec=%s): dirs=%d found=%d added=%d updated=%d removed=%d",
            cleaned, use_recursive, scanned_dirs, len(sql_rows), added, updated, removed,
        )
        return {
            "status": "ok",
            "path": cleaned,
            "recursive": use_recursive,
            "scanned_dirs": scanned_dirs,
            "found_books": len(sql_rows),
            "added": added,
            "updated": updated,
            "removed": removed,
            "total_books": counts["all"],
            "vfs_refreshed": vfs_refreshed,
            "counts": counts,
            "collections": collections_out,
        }
    finally:
        SCAN_THREAD_LOCK.release()


def _merge_books_with_state(
    books: List[Dict[str, Any]],
    reading_state: Dict[str, Dict[str, Any]],
    cloud_restricted: bool,
    verify_cover_on_disk: bool = True,
) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for b in books:
        item = dict(b)
        rk = item.get("rel_key", "")
        st = reading_state.get(rk, {})
        if not isinstance(st, dict):
            st = {}
        item["progress"] = st.get("progress", 0)
        item["status"] = st.get("status", "new")
        item["favorite"] = bool(st.get("favorite", False))
        item["locator"] = st.get("locator", "")
        item["bookmarks"] = _normalize_bookmarks_list(st.get("bookmarks", []))
        item["updated_at"] = st.get("updated_at", 0)
        item["cloud_restricted_mode"] = cloud_restricted
        item["annotation_count"] = get_note_count(rk)
        if verify_cover_on_disk:
            abs_p = Path(item["abs_path"]) if item.get("abs_path") else None
            cov_file = _find_cached_or_sidecar_cover(
                rk,
                abs_p,
                check_sidecar=not cloud_restricted,
            )
            item["has_cover"] = cov_file is not None
            item["cover_url"] = build_cover_url(rk, cov_file)
        else:
            item["has_cover"] = bool(item.get("has_cover", False))
        out.append(item)
    return out


def _build_breadcrumbs(rel_path_str: str) -> Tuple[List[Dict[str, str]], Optional[str]]:
    parts = [p for p in rel_path_str.split("/") if p]
    breadcrumbs = [{"name": "全部文件夹", "path": ""}]
    acc: List[str] = []
    for p in parts:
        acc.append(p)
        breadcrumbs.append({"name": p, "path": "/".join(acc)})
    parent_rel = "/".join(parts[:-1]) if parts else None
    return (breadcrumbs, parent_rel)


def browse_directory_sync(path_param: str, page: int = 1, page_size: int = 120) -> Dict[str, Any]:
    from rbook.state import load_reading_state

    cfg = get_config()
    media_dirs = get_effective_media_dirs()
    reading_state = load_reading_state()
    cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))

    cleaned = unquote(path_param or "").strip().strip("/")
    safe_page = max(1, int(page or 1))
    safe_page_size = max(1, min(500, int(page_size or 120)))

    if not cleaned:
        subdirs_map: Dict[str, Dict[str, Any]] = {}
        root_books: List[Dict[str, Any]] = []
        seen_rk: Set[str] = set()

        for mdir in media_dirs:
            mdir_tag = dir_hash6(mdir)
            try:
                with os.scandir(str(mdir)) as it:
                    entries = sorted(list(it), key=lambda e: e.name.lower())
                for entry in entries:
                    if entry.name.startswith("."):
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if entry.name not in subdirs_map:
                                subdirs_map[entry.name] = {
                                    "name": entry.name,
                                    "path": entry.name,
                                    "rel_path": entry.name,
                                }
                        elif entry.is_file(follow_symlinks=False):
                            if Path(entry.name).suffix.lower() in C.SUPPORTED_EXTENSIONS:
                                st = entry.stat(follow_symlinks=False)
                                entry_p = Path(entry.path)
                                rel_posix = entry_p.relative_to(mdir).as_posix()
                                rk = rel_posix if rel_posix not in seen_rk else f"@{mdir_tag}/{rel_posix}"
                                if rk in seen_rk:
                                    continue
                                seen_rk.add(rk)
                                rec = _build_book_record(
                                    entry_p,
                                    st,
                                    mdir,
                                    cloud_restricted=cloud_restricted,
                                    check_cover=False,
                                    rel_key_override=rk,
                                )
                                root_books.append(rec)
                    except Exception:
                        continue
            except Exception as exc:
                C.logger.warning("Browse root failed for %s: %s", mdir, exc)

        total_books = len(root_books)
        start_idx = (safe_page - 1) * safe_page_size
        end_idx = start_idx + safe_page_size
        page_books = root_books[start_idx:end_idx]

        return {
            "current_path": "",
            "rel_path": "",
            "parent_path": None,
            "breadcrumbs": [{"name": "全部文件夹", "path": ""}],
            "dirs": sorted(subdirs_map.values(), key=lambda d: d["name"].lower()),
            "books": _merge_books_with_state(page_books, reading_state, cloud_restricted, verify_cover_on_disk=True),
            "total": total_books,
            "page": safe_page,
            "page_size": safe_page_size,
            "has_more": end_idx < total_books,
            "from_cache": False,
        }

    # 检查路径安全段
    if "\x00" in cleaned or any(seg == ".." for seg in PurePosixPath(cleaned.replace("\\", "/")).parts):
        raise HTTPException(status_code=400, detail="非法的目录路径")

    matched_targets: List[Tuple[Path, Path]] = []
    rel_path_str = cleaned

    cand_abs = Path(unquote(path_param).strip())
    if cand_abs.is_absolute():
        try:
            res_abs = cand_abs.resolve()
            for mdir in media_dirs:
                try:
                    rel = res_abs.relative_to(mdir)
                    if res_abs.exists() and res_abs.is_dir():
                        matched_targets.append((mdir, res_abs))
                        rel_path_str = "" if rel.as_posix() == "." else rel.as_posix()
                except ValueError:
                    continue
        except Exception:
            pass

    if not matched_targets:
        for mdir in media_dirs:
            try:
                cand = (mdir / cleaned).resolve()
                rel = cand.relative_to(mdir)
                if cand.exists() and cand.is_dir():
                    matched_targets.append((mdir, cand))
                    rel_path_str = "" if rel.as_posix() == "." else rel.as_posix()
            except Exception:
                continue

    if not matched_targets:
        raise HTTPException(status_code=404, detail="目标目录不存在或不在已授权的媒体目录中")

    dirs_map: Dict[str, Dict[str, Any]] = {}
    books_list: List[Dict[str, Any]] = []
    seen_rk: Set[str] = set()

    for matched_mdir, target_dir in matched_targets:
        mdir_tag = dir_hash6(matched_mdir)
        try:
            with os.scandir(str(target_dir)) as it:
                entries = sorted(list(it), key=lambda e: e.name.lower())
            for entry in entries:
                if entry.name.startswith("."):
                    continue
                try:
                    if entry.is_dir(follow_symlinks=False):
                        sub_rel = Path(entry.path).resolve().relative_to(matched_mdir).as_posix()
                        if sub_rel not in dirs_map:
                            dirs_map[sub_rel] = {
                                "name": entry.name,
                                "path": sub_rel,
                                "rel_path": sub_rel,
                            }
                    elif entry.is_file(follow_symlinks=False):
                        if Path(entry.name).suffix.lower() in C.SUPPORTED_EXTENSIONS:
                            st = entry.stat(follow_symlinks=False)
                            entry_p = Path(entry.path).resolve()
                            rel_posix = entry_p.relative_to(matched_mdir).as_posix()
                            rk = rel_posix if rel_posix not in seen_rk else f"@{mdir_tag}/{rel_posix}"
                            if rk in seen_rk:
                                continue
                            seen_rk.add(rk)
                            rec = _build_book_record(
                                entry_p,
                                st,
                                matched_mdir,
                                cloud_restricted=cloud_restricted,
                                check_cover=False,
                                rel_key_override=rk,
                            )
                            books_list.append(rec)
                except Exception:
                    continue
        except Exception as exc:
            C.logger.warning("Failed reading dir %s: %s", target_dir, exc)

    breadcrumbs, parent_rel = _build_breadcrumbs(rel_path_str)
    total_books = len(books_list)
    start_idx = (safe_page - 1) * safe_page_size
    end_idx = start_idx + safe_page_size
    page_books = books_list[start_idx:end_idx]

    return {
        "current_path": rel_path_str,
        "rel_path": rel_path_str,
        "parent_path": parent_rel,
        "breadcrumbs": breadcrumbs,
        "dirs": sorted(dirs_map.values(), key=lambda d: d["name"].lower()),
        "books": _merge_books_with_state(page_books, reading_state, cloud_restricted, verify_cover_on_disk=True),
        "total": total_books,
        "page": safe_page,
        "page_size": safe_page_size,
        "has_more": end_idx < total_books,
        "from_cache": False,
    }


def browse_directory_from_db_fallback(path_param: str, page: int = 1, page_size: int = 120) -> Dict[str, Any]:
    """当实时扫描云盘目录超时时，从 SQLite 索引无缝兜底返回当前目录树与书籍分页。"""
    cfg = get_config()
    cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))
    cleaned = unquote(path_param or "").strip().strip("/")
    conn = get_db_conn()

    safe_page = max(1, int(page or 1))
    safe_page_size = max(1, min(500, int(page_size or 120)))
    start_idx = (safe_page - 1) * safe_page_size

    # 直接子目录集合
    dirs_map: Dict[str, Dict[str, Any]] = {}
    if not cleaned:
        sub_rows = conn.execute(
            "SELECT DISTINCT folder FROM books WHERE folder != ''"
        ).fetchall()
        for r in sub_rows:
            top = str(r["folder"]).split("/", 1)[0]
            if top and top not in dirs_map:
                dirs_map[top] = {"name": top, "path": top, "rel_path": top}
    else:
        prefix = escape_like(cleaned) + "/%"
        sub_rows = conn.execute(
            "SELECT DISTINCT folder FROM books WHERE folder LIKE ? ESCAPE '\\'",
            (prefix,),
        ).fetchall()
        for r in sub_rows:
            rest = str(r["folder"])[len(cleaned) + 1 :]
            if rest:
                child = rest.split("/", 1)[0]
                child_path = f"{cleaned}/{child}"
                if child_path not in dirs_map:
                    dirs_map[child_path] = {"name": child, "path": child_path, "rel_path": child_path}

    total_row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM books WHERE folder = ?",
        (cleaned,),
    ).fetchone()
    total_books = int(total_row["cnt"]) if total_row else 0

    book_rows = conn.execute(
        """
        SELECT
            b.*,
            rs.progress AS rs_progress,
            rs.status AS rs_status,
            rs.favorite AS rs_favorite,
            rs.locator_json AS rs_locator_json,
            rs.bookmarks_json AS rs_bookmarks_json,
            rs.updated_at AS rs_updated_at
        FROM books b
        LEFT JOIN reading_state rs ON b.rel_key = rs.rel_key
        WHERE b.folder = ?
        ORDER BY b.name ASC
        LIMIT ? OFFSET ?
        """,
        (cleaned, safe_page_size, start_idx),
    ).fetchall()

    breadcrumbs, parent_rel = _build_breadcrumbs(cleaned)
    return {
        "current_path": cleaned,
        "rel_path": cleaned,
        "parent_path": parent_rel,
        "breadcrumbs": breadcrumbs,
        "dirs": sorted(dirs_map.values(), key=lambda d: d["name"].lower()),
        "books": [_row_to_library_book(r, cloud_restricted, verify_cover=True) for r in book_rows],
        "total": total_books,
        "page": safe_page,
        "page_size": safe_page_size,
        "has_more": (start_idx + safe_page_size) < total_books,
        "from_cache": True,
    }


def list_host_directories_sync(target_path_str: str) -> Dict[str, Any]:
    raw_shortcuts = ["/", "/srv/oc/gdrive", "/mnt", "/home", str(C.BASE_DIR)]
    shortcuts: List[str] = []
    for sc in raw_shortcuts:
        if sc in ("/", str(C.BASE_DIR)):
            shortcuts.append(sc)
        else:
            try:
                p = Path(sc)
                if p.exists() and p.is_dir() and os.access(sc, os.R_OK | os.X_OK):
                    shortcuts.append(sc)
            except Exception:
                pass

    raw_path = (target_path_str or "/").strip()
    try:
        target = Path(raw_path).resolve()
        if not target.exists() or not target.is_dir():
            target = C.BASE_DIR
    except Exception:
        target = C.BASE_DIR

    current_str = str(target)
    parent_str = str(target.parent) if target != target.parent else None

    is_fuse_path = current_str.startswith("/srv/oc/gdrive")
    dir_entries: List[Tuple[str, str]] = []
    try:
        with os.scandir(current_str) as it:
            for entry in it:
                name = entry.name
                if name.startswith("."):
                    continue
                full_p = os.path.join(current_str, name) if current_str != "/" else f"/{name}"
                if full_p in C.VIRTUAL_SYSTEM_DIRS:
                    continue
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                    if not os.access(full_p, os.R_OK | os.X_OK):
                        continue
                    dir_entries.append((name, full_p))
                except (PermissionError, OSError):
                    continue
    except (PermissionError, OSError):
        pass

    # 云盘路径或目录项较多时避免 N 次嵌套 scandir 探测导致 6 秒超时
    probe_subdirs = (not is_fuse_path) and len(dir_entries) <= 15
    dirs: List[Dict[str, Any]] = []
    for name, full_p in dir_entries:
        has_subdirs = True
        if probe_subdirs:
            has_subdirs = False
            try:
                with os.scandir(full_p) as sub_it:
                    for sub_e in sub_it:
                        if not sub_e.name.startswith(".") and sub_e.is_dir(follow_symlinks=False):
                            has_subdirs = True
                            break
            except Exception:
                has_subdirs = False
        dirs.append({"name": name, "path": full_p, "has_subdirs": has_subdirs})

    dirs.sort(key=lambda d: d["name"].lower())
    return {
        "current_path": current_str,
        "parent_path": parent_str,
        "shortcuts": shortcuts,
        "dirs": dirs,
    }
