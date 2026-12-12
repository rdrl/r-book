import json
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

import rbook.constants as C
from rbook.config import get_config
from rbook.db import DB_WRITE_LOCK, get_db_conn
from rbook.notes import _merge_sync_annotations_sync, load_all_notes_for_sync
from rbook.security import validate_peer_sync_url
from rbook.state import (
    _normalize_bookmarks_list,
    _normalize_deleted_ids,
    _upsert_state_row,
    load_reading_state,
)


def _merge_bookmark_lists_with_tombstones(
    loc_bms: List[Dict[str, Any]],
    rem_bms: List[Dict[str, Any]],
    merged_del: Dict[str, float],
) -> List[Dict[str, Any]]:
    loc_map = {str(b.get("id")): b for b in loc_bms if b.get("id")}
    rem_map = {str(b.get("id")): b for b in rem_bms if b.get("id")}
    all_ids = set(loc_map.keys()) | set(rem_map.keys())
    kept: List[Dict[str, Any]] = []
    for bid in all_ids:
        la = loc_map.get(bid)
        ra = rem_map.get(bid)
        chosen = ra if ra is not None else la
        if la is not None and ra is not None:
            chosen = ra if float(ra.get("created_at") or 0.0) >= float(la.get("created_at") or 0.0) else la
        if chosen is None:
            continue
        c_ts = float(chosen.get("created_at") or 0.0)
        del_ts = float(merged_del.get(bid, 0.0))
        if del_ts > c_ts:
            continue
        kept.append(chosen)
    return _normalize_bookmarks_list(kept)


def _looks_like_state_entry(val: Any) -> bool:
    if not isinstance(val, dict):
        return False
    expected_keys = {
        "progress",
        "status",
        "favorite",
        "locator",
        "bookmarks",
        "bookmark_deleted_ids",
        "updated_at",
    }
    return any(k in val for k in expected_keys)


def merge_sync_states_sync(incoming_payload: Dict[str, Any]) -> Tuple[Dict[str, Any], int]:
    if "state" in incoming_payload:
        incoming_map = incoming_payload.get("state")
    elif "annotations" in incoming_payload:
        incoming_map = {}
    else:
        incoming_map = incoming_payload

    if not isinstance(incoming_map, dict):
        return (load_reading_state(), 0)

    updated_count = 0
    with DB_WRITE_LOCK:
        conn = get_db_conn()
        local_state = load_reading_state()
        to_upsert: List[Tuple[str, Dict[str, Any]]] = []

        for rk, rem_val in incoming_map.items():
            if not isinstance(rk, str) or not rk.strip() or not _looks_like_state_entry(rem_val):
                continue

            rem_ts = float(rem_val.get("updated_at", 0.0) or 0.0)
            loc_val = local_state.get(rk)
            loc_ts = (
                float(loc_val.get("updated_at", 0.0) or 0.0)
                if isinstance(loc_val, dict)
                else -1.0
            )
            loc_bms = (
                _normalize_bookmarks_list(loc_val.get("bookmarks", []))
                if isinstance(loc_val, dict)
                else []
            )
            rem_bms = _normalize_bookmarks_list(rem_val.get("bookmarks", []))
            loc_del = (
                _normalize_deleted_ids(loc_val.get("bookmark_deleted_ids", {}))
                if isinstance(loc_val, dict)
                else {}
            )
            rem_del = _normalize_deleted_ids(rem_val.get("bookmark_deleted_ids", {}))

            merged_del = dict(loc_del)
            del_changed = False
            for bid, ts in rem_del.items():
                if ts > float(merged_del.get(bid, 0.0)):
                    merged_del[bid] = ts
                    del_changed = True
            merged_del = _normalize_deleted_ids(merged_del)

            merged_bms = _merge_bookmark_lists_with_tombstones(loc_bms, rem_bms, merged_del)

            if rem_ts > loc_ts:
                fav_val = (
                    bool(rem_val["favorite"])
                    if "favorite" in rem_val
                    else (bool(loc_val.get("favorite", False)) if isinstance(loc_val, dict) else False)
                )
                new_entry = {
                    "progress": rem_val.get("progress", 0),
                    "status": rem_val.get("status", "new"),
                    "favorite": fav_val,
                    "locator": rem_val.get("locator", ""),
                    "bookmarks": merged_bms,
                    "bookmark_deleted_ids": merged_del,
                    "updated_at": rem_ts,
                }
                local_state[rk] = new_entry
                to_upsert.append((rk, new_entry))
                updated_count += 1
            elif isinstance(loc_val, dict):
                old_ids = [b.get("id") for b in loc_bms]
                new_ids = [b.get("id") for b in merged_bms]
                if del_changed or old_ids != new_ids:
                    loc_val["bookmarks"] = merged_bms
                    loc_val["bookmark_deleted_ids"] = merged_del
                    local_state[rk] = loc_val
                    to_upsert.append((rk, loc_val))
                    updated_count += 1

        if to_upsert:
            with conn:
                for rk, entry in to_upsert:
                    _upsert_state_row(conn, rk, entry)

        return (local_state, updated_count)


def trigger_peer_sync_sync(override_url: Optional[str] = None) -> Dict[str, Any]:
    cfg = get_config()
    raw_url = (override_url or cfg.get("peer_sync_url") or "").strip().rstrip("/")
    if not raw_url:
        return {
            "status": "skipped",
            "message": "未配置对端同步服务器 URL (peer_sync_url)",
            "updated_local": 0,
        }

    try:
        peer_url = validate_peer_sync_url(raw_url)
    except ValueError as exc:
        return {
            "status": "error",
            "peer_url": raw_url,
            "message": str(exc),
        }

    try:
        req_get = urllib.request.Request(
            f"{peer_url}/api/sync/state",
            headers={"Accept": "application/json"},
            method="GET",
        )
        with urllib.request.urlopen(req_get, timeout=5.0) as resp:
            peer_data = json.loads(resp.read().decode("utf-8"))

        merged_state, updated_local = merge_sync_states_sync(peer_data)
        updated_local_notes = 0
        if isinstance(peer_data.get("annotations"), dict):
            updated_local_notes = _merge_sync_annotations_sync(peer_data["annotations"])
        merged_notes = load_all_notes_for_sync()

        push_body = json.dumps(
            {"state": merged_state, "annotations": merged_notes},
            ensure_ascii=False,
        ).encode("utf-8")
        req_post = urllib.request.Request(
            f"{peer_url}/api/sync/merge",
            data=push_body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_post, timeout=5.0) as resp_post:
            peer_merge_res = json.loads(resp_post.read().decode("utf-8"))

        return {
            "status": "ok",
            "peer_url": peer_url,
            "updated_local": updated_local + updated_local_notes,
            "updated_remote": peer_merge_res.get("updated_count", 0),
            "total_synced_keys": len(merged_state),
        }
    except Exception as exc:
        C.logger.warning("Peer sync failed (%s): %s", peer_url, exc)
        return {
            "status": "error",
            "peer_url": peer_url,
            "message": f"连接对端服务器失败: {exc}",
        }
