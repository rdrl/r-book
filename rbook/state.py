import hashlib
import json
import os
import time
from typing import Any, Dict, List, Optional, Tuple

import rbook.constants as C
from rbook.db import DB_WRITE_LOCK, get_db_conn


def _format_progress(val: float) -> Any:
    p_val = max(0.0, min(100.0, float(val)))
    return round(p_val, 1) if p_val % 1 != 0 else int(p_val)


def _normalize_bookmarks_list(raw_list: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw_list, list):
        return []
    cleaned: List[Dict[str, Any]] = []
    seen_ids = set()
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        bm_id = str(item.get("id") or "").strip()
        if not bm_id:
            bm_id = hashlib.md5(
                json.dumps(item, sort_keys=True, ensure_ascii=False).encode("utf-8", errors="ignore")
            ).hexdigest()[:12]
        if bm_id in seen_ids:
            continue
        seen_ids.add(bm_id)
        created_at = float(item.get("created_at") or time.time())
        progress_val = float(item.get("progress") or 0.0)
        cleaned.append(
            {
                "id": bm_id,
                "title": str(item.get("title") or item.get("label") or "书签"),
                "label": str(item.get("label") or item.get("title") or "书签"),
                "snippet": str(item.get("snippet") or "")[:160],
                "locator": item.get("locator") if item.get("locator") is not None else {},
                "progress": round(progress_val, 1),
                "created_at": created_at,
            }
        )
    cleaned.sort(key=lambda x: float(x.get("created_at", 0.0)), reverse=True)
    return cleaned


def _normalize_deleted_ids(raw_map: Any) -> Dict[str, float]:
    out: Dict[str, float] = {}
    if not isinstance(raw_map, dict):
        return out
    for k, v in raw_map.items():
        if isinstance(k, str) and k.strip():
            try:
                out[k.strip()] = float(v or 0.0)
            except Exception:
                pass
    if len(out) > 500:
        cutoff = time.time() - 180 * 86400
        out = {k: ts for k, ts in out.items() if ts >= cutoff}
    return out


def _safe_json_loads(raw: str, default_val: Any) -> Any:
    if not raw:
        return default_val
    try:
        return json.loads(raw)
    except Exception:
        return default_val


def _row_to_state_entry(row: Any) -> Dict[str, Any]:
    return {
        "progress": _format_progress(float(row["progress"] or 0.0)),
        "status": str(row["status"] or "new"),
        "favorite": bool(row["favorite"]),
        "locator": _safe_json_loads(row["locator_json"], ""),
        "bookmarks": _normalize_bookmarks_list(_safe_json_loads(row["bookmarks_json"], [])),
        "bookmark_deleted_ids": _normalize_deleted_ids(
            _safe_json_loads(row["bookmark_deleted_ids_json"], {})
        ),
        "updated_at": float(row["updated_at"] or 0.0),
    }


def get_single_reading_state(rel_key: str) -> Dict[str, Any]:
    conn = get_db_conn()
    row = conn.execute(
        """
        SELECT progress, status, favorite, locator_json, bookmarks_json,
               bookmark_deleted_ids_json, updated_at
        FROM reading_state
        WHERE rel_key = ?
        """,
        (rel_key,),
    ).fetchone()
    if row is None:
        return {
            "progress": 0,
            "status": "new",
            "favorite": False,
            "locator": "",
            "bookmarks": [],
            "bookmark_deleted_ids": {},
            "updated_at": 0.0,
        }
    return _row_to_state_entry(row)


def load_reading_state() -> Dict[str, Dict[str, Any]]:
    conn = get_db_conn()
    rows = conn.execute(
        """
        SELECT rel_key, progress, status, favorite, locator_json, bookmarks_json,
               bookmark_deleted_ids_json, updated_at
        FROM reading_state
        """
    ).fetchall()
    return {str(row["rel_key"]): _row_to_state_entry(row) for row in rows}


def _upsert_state_row(conn: Any, rel_key: str, entry: Dict[str, Any]) -> None:
    conn.execute(
        """
        INSERT INTO reading_state(
            rel_key, progress, status, favorite, locator_json,
            bookmarks_json, bookmark_deleted_ids_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(rel_key) DO UPDATE SET
            progress = excluded.progress,
            status = excluded.status,
            favorite = excluded.favorite,
            locator_json = excluded.locator_json,
            bookmarks_json = excluded.bookmarks_json,
            bookmark_deleted_ids_json = excluded.bookmark_deleted_ids_json,
            updated_at = excluded.updated_at
        """,
        (
            rel_key,
            float(entry.get("progress") or 0.0),
            str(entry.get("status") or "new"),
            1 if entry.get("favorite") else 0,
            json.dumps(entry.get("locator", ""), ensure_ascii=False),
            json.dumps(entry.get("bookmarks", []), ensure_ascii=False),
            json.dumps(entry.get("bookmark_deleted_ids", {}), ensure_ascii=False),
            float(entry.get("updated_at") or time.time()),
        ),
    )


def update_reading_state_entry(
    rel_key: str,
    progress: Optional[float] = None,
    status: Optional[str] = None,
    locator: Optional[Any] = None,
    bookmarks: Optional[List[Dict[str, Any]]] = None,
    updated_at: Optional[float] = None,
    favorite: Optional[bool] = None,
) -> Dict[str, Any]:
    with DB_WRITE_LOCK:
        conn = get_db_conn()
        entry = get_single_reading_state(rel_key)

        if progress is not None:
            p_val = max(0.0, min(100.0, float(progress)))
            entry["progress"] = _format_progress(p_val)
            if status is None:
                if p_val >= 99.5:
                    entry["status"] = "finished"
                elif p_val > 0 and entry.get("status", "new") == "new":
                    entry["status"] = "reading"

        if status is not None and status in ("new", "reading", "want", "finished"):
            entry["status"] = status
            if status == "new" and progress is None:
                entry["progress"] = 0
                entry["locator"] = ""
            elif status == "finished" and progress is None:
                entry["progress"] = 100

        if favorite is not None:
            entry["favorite"] = bool(favorite)

        if locator is not None:
            entry["locator"] = locator

        if bookmarks is not None:
            entry["bookmarks"] = _normalize_bookmarks_list(bookmarks)
        else:
            entry["bookmarks"] = _normalize_bookmarks_list(entry.get("bookmarks", []))

        entry["bookmark_deleted_ids"] = _normalize_deleted_ids(entry.get("bookmark_deleted_ids", {}))
        entry["updated_at"] = float(updated_at) if updated_at is not None else time.time()

        with conn:
            _upsert_state_row(conn, rel_key, entry)
        return entry


def mutate_book_bookmarks(
    rel_key: str,
    action: str,
    bookmark_payload: Dict[str, Any],
) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
    """
    对指定 rel_key 的书籍执行书签增删改操作，持久化至 SQLite 并维护删除墓碑 (bookmark_deleted_ids)。
    """
    act = (action or "add").strip().lower()
    with DB_WRITE_LOCK:
        conn = get_db_conn()
        entry = get_single_reading_state(rel_key)
        bookmarks = _normalize_bookmarks_list(entry.get("bookmarks", []))
        deleted_ids = _normalize_deleted_ids(entry.get("bookmark_deleted_ids", {}))

        target_id = str(
            bookmark_payload.get("id") or bookmark_payload.get("bookmark_id") or ""
        ).strip()
        affected: Optional[Dict[str, Any]] = None
        now_ts = time.time()
        changed = False

        if act in ("remove", "delete"):
            new_list: List[Dict[str, Any]] = []
            for bm in bookmarks:
                if target_id and bm.get("id") == target_id:
                    affected = bm
                    changed = True
                    continue
                new_list.append(bm)
            if target_id and (affected is not None or target_id not in deleted_ids):
                deleted_ids[target_id] = now_ts
                changed = True
            bookmarks = new_list
        elif act == "clear":
            for bm in bookmarks:
                bid = str(bm.get("id") or "")
                if bid:
                    deleted_ids[bid] = now_ts
            if bookmarks:
                changed = True
            bookmarks = []
        else:
            now_ts = float(bookmark_payload.get("created_at") or now_ts)
            if not target_id:
                raw_seed = f"{rel_key}:{now_ts}:{os.urandom(4).hex()}"
                target_id = hashlib.md5(raw_seed.encode("utf-8", errors="ignore")).hexdigest()[:12]

            label_str = str(
                bookmark_payload.get("label") or bookmark_payload.get("title") or "书签"
            ).strip()
            title_str = str(
                bookmark_payload.get("title") or label_str or "书签"
            ).strip()
            snippet_str = str(bookmark_payload.get("snippet") or "").strip()[:160]
            locator_val = (
                bookmark_payload.get("locator")
                if bookmark_payload.get("locator") is not None
                else {}
            )
            prog_val = float(bookmark_payload.get("progress") or entry.get("progress") or 0.0)
            prog_val = max(0.0, min(100.0, prog_val))

            new_bm = {
                "id": target_id,
                "title": title_str,
                "label": label_str,
                "snippet": snippet_str,
                "locator": locator_val,
                "progress": round(prog_val, 1),
                "created_at": now_ts,
            }
            affected = new_bm
            bookmarks = [b for b in bookmarks if b.get("id") != target_id]
            bookmarks.insert(0, new_bm)
            bookmarks.sort(key=lambda x: float(x.get("created_at", 0.0)), reverse=True)
            deleted_ids.pop(target_id, None)
            changed = True

        entry["bookmarks"] = bookmarks
        entry["bookmark_deleted_ids"] = _normalize_deleted_ids(deleted_ids)
        if changed:
            entry["updated_at"] = time.time()
            with conn:
                _upsert_state_row(conn, rel_key, entry)
        return (entry, affected)
