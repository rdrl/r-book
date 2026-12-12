import hashlib
import json
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import rbook.constants as C
from rbook.config import get_config
from rbook.storage import _atomic_write_json, _atomic_write_text, _safe_read_json

NOTES_LOCK = threading.RLock()
NOTES_COUNT_MAP: Dict[str, int] = {}

_INVALID_FILENAME_CHARS_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')
_COLOR_EMOJI_MAP = {
    "red": "🔴",
    "yellow": "🟡",
    "green": "🟢",
    "blue": "🔵",
    "purple": "🟣",
    "underline": "🖍️",
}


def get_active_notes_dir() -> Path:
    cfg = get_config()
    notes_dir = Path(cfg.get("notes_dir") or str(C.DEFAULT_NOTES_DIR.resolve()))
    try:
        notes_dir.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        C.logger.warning("Cannot access notes_dir %s (%s), using default", notes_dir, exc)
        C.DEFAULT_NOTES_DIR.mkdir(parents=True, exist_ok=True)
        return C.DEFAULT_NOTES_DIR.resolve()
    return notes_dir


def _rel_key_short_hash(rel_key: str) -> str:
    return hashlib.md5(rel_key.encode("utf-8", errors="ignore")).hexdigest()[:6]


def _sanitize_note_title(title: str) -> str:
    cleaned = _INVALID_FILENAME_CHARS_RE.sub("_", (title or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" ._")
    if len(cleaned) > 48:
        cleaned = cleaned[:48].rstrip(" ._")
    return cleaned or "未命名书籍"


def _find_or_build_note_stem(rel_key: str, book_title: str, notes_dir: Path) -> str:
    h6 = _rel_key_short_hash(rel_key)
    suffix = f"_{h6}.json"
    try:
        if notes_dir.exists():
            with os.scandir(str(notes_dir)) as it:
                for entry in it:
                    if entry.is_file() and entry.name.endswith(suffix):
                        existing, ok = _safe_read_json(Path(entry.path), None)
                        if ok and isinstance(existing, dict) and existing.get("rel_key") == rel_key:
                            return entry.name[:-5]
    except Exception as exc:
        C.logger.warning("Error scanning note stem in %s: %s", notes_dir, exc)
    fallback_title = book_title.strip() if book_title else Path(rel_key).stem
    return f"{_sanitize_note_title(fallback_title)}_{h6}"


def _normalize_annotation_color(raw_color: Any) -> str:
    c = str(raw_color or "red").strip().lower()
    if c == "pink":
        return "red"
    return c if c in C.ANNOTATION_COLORS else "red"


def _normalize_annotations_list(raw_list: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw_list, list):
        return []
    cleaned: List[Dict[str, Any]] = []
    seen_ids = set()
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        anno_id = str(item.get("id") or "").strip()
        if not anno_id:
            anno_id = hashlib.md5(
                json.dumps(item, sort_keys=True, ensure_ascii=False).encode("utf-8", errors="ignore")
            ).hexdigest()[:12]
        if anno_id in seen_ids:
            continue
        seen_ids.add(anno_id)
        created_at = float(item.get("created_at") or time.time())
        updated_at = float(item.get("updated_at") or created_at)
        progress_val = max(0.0, min(100.0, float(item.get("progress") or 0.0)))
        quote_str = str(item.get("quote") or "").strip()[:4000]
        note_str = str(item.get("note") or "").strip()[:10000]
        label_str = str(item.get("label") or "").strip()[:160]
        locator_val = item.get("locator") if isinstance(item.get("locator"), dict) else {}
        cleaned.append(
            {
                "id": anno_id,
                "color": _normalize_annotation_color(item.get("color")),
                "quote": quote_str,
                "note": note_str,
                "label": label_str,
                "locator": locator_val,
                "progress": round(progress_val, 1),
                "created_at": created_at,
                "updated_at": updated_at,
            }
        )
    cleaned.sort(key=lambda x: float(x.get("created_at", 0.0)), reverse=True)
    return cleaned


def _format_note_ts(ts: float) -> str:
    try:
        return datetime.fromtimestamp(float(ts)).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return ""


def _annotation_reading_sort_key(item: Dict[str, Any]) -> Tuple[int, int, float]:
    loc = item.get("locator") if isinstance(item.get("locator"), dict) else {}
    t = str(loc.get("type") or "")
    if t == "pdf":
        return (
            int(loc.get("page") or 0),
            int(round(float(loc.get("top") or 0.0) * 10000)),
            float(item.get("created_at") or 0.0),
        )
    if t == "text":
        return (
            int(loc.get("chapter") or 0),
            int(loc.get("startPara") or loc.get("block") or 0),
            float(loc.get("startOffset") or 0.0),
        )
    if t == "md":
        return (0, int(loc.get("start") or loc.get("block") or 0), float(item.get("created_at") or 0.0))
    return (0, int(round(float(item.get("progress") or 0.0) * 100)), float(item.get("created_at") or 0.0))


def _safe_md_inline_code(text: str) -> str:
    if "`" not in text:
        return f"`{text}`"
    return f"`` {text.replace('``', '` `')} ``"


def _render_notes_markdown(doc: Dict[str, Any]) -> str:
    book_title = str(doc.get("book_title") or Path(str(doc.get("rel_key") or "未命名书籍")).stem)
    rel_key = str(doc.get("rel_key") or "")
    annos = list(doc.get("annotations") or [])
    annos_ordered = sorted(annos, key=_annotation_reading_sort_key)
    note_count = sum(1 for a in annos_ordered if str(a.get("note") or "").strip())
    updated_str = _format_note_ts(float(doc.get("updated_at") or time.time()))

    lines: List[str] = [
        f"# 《{book_title}》阅读笔记",
        "",
        f"- **书籍路径**：{_safe_md_inline_code(rel_key)}",
        f"- **更新时间**：{updated_str}",
        f"- **标注统计**：共 {len(annos_ordered)} 条标记（其中 {note_count} 条含笔记）",
        "",
        "---",
        "",
    ]

    for idx, item in enumerate(annos_ordered, start=1):
        color = _normalize_annotation_color(item.get("color"))
        emoji = _COLOR_EMOJI_MAP.get(color, "🔴")
        color_label = C.ANNOTATION_COLOR_LABELS.get(color, "粉红标记")
        label = str(item.get("label") or "").strip()
        prog = item.get("progress")
        prog_text = f" · {round(float(prog))}%" if prog is not None else ""
        ts_str = _format_note_ts(float(item.get("updated_at") or item.get("created_at") or time.time()))
        header_parts = [f"### {idx}. {emoji} {label or color_label}"]
        if label:
            header_parts.append(f"（{color_label}{prog_text} · {ts_str}）")
        else:
            header_parts.append(f"（{ts_str}{prog_text}）")
        lines.append("".join(header_parts))
        lines.append("")

        quote_text = str(item.get("quote") or "").strip()
        if quote_text:
            for qline in quote_text.splitlines():
                lines.append(f"> {qline}")
            lines.append("")

        note_text = str(item.get("note") or "").strip()
        if note_text:
            if "\n" in note_text:
                lines.append("**笔记**：")
                lines.append("")
                lines.append(note_text)
            else:
                lines.append(f"**笔记**：{note_text}")
            lines.append("")

        lines.append("---")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def _set_note_count_unlocked(rel_key: str, count: int) -> None:
    if count > 0:
        NOTES_COUNT_MAP[rel_key] = count
    else:
        NOTES_COUNT_MAP.pop(rel_key, None)


def get_note_count(rel_key: str) -> int:
    return NOTES_COUNT_MAP.get(rel_key, 0)


def get_total_noted_books_count() -> int:
    return len(NOTES_COUNT_MAP)


def refresh_notes_index(notes_dir: Optional[Path] = None) -> None:
    target_dir = notes_dir or get_active_notes_dir()
    new_map: Dict[str, int] = {}
    with NOTES_LOCK:
        if target_dir.exists() and target_dir.is_dir():
            try:
                with os.scandir(str(target_dir)) as it:
                    for entry in it:
                        if not entry.is_file() or not entry.name.endswith(".json"):
                            continue
                        raw, ok = _safe_read_json(Path(entry.path), None)
                        if not ok or not isinstance(raw, dict):
                            continue
                        rk = str(raw.get("rel_key") or "").strip()
                        annos = raw.get("annotations")
                        if rk and isinstance(annos, list) and len(annos) > 0:
                            new_map[rk] = len(annos)
            except Exception as exc:
                C.logger.warning("Failed to scan notes_dir %s: %s", target_dir, exc)
        NOTES_COUNT_MAP.clear()
        NOTES_COUNT_MAP.update(new_map)


def load_book_notes_doc(
    rel_key: str,
    book_title: str = "",
    notes_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    target_dir = notes_dir or get_active_notes_dir()
    with NOTES_LOCK:
        stem = _find_or_build_note_stem(rel_key, book_title, target_dir)
        json_path = target_dir / f"{stem}.json"
        raw, ok = _safe_read_json(json_path, None)
        if not ok or not isinstance(raw, dict):
            return {
                "version": 1,
                "rel_key": rel_key,
                "book_title": book_title or Path(rel_key).stem,
                "updated_at": 0.0,
                "annotations": [],
                "deleted_ids": {},
                "_stem": stem,
            }
        deleted_raw = raw.get("deleted_ids")
        deleted_ids: Dict[str, float] = {}
        if isinstance(deleted_raw, dict):
            for k, v in deleted_raw.items():
                if isinstance(k, str) and k.strip():
                    try:
                        deleted_ids[k.strip()] = float(v or 0.0)
                    except Exception:
                        pass
        return {
            "version": 1,
            "rel_key": str(raw.get("rel_key") or rel_key),
            "book_title": str(raw.get("book_title") or book_title or Path(rel_key).stem),
            "updated_at": float(raw.get("updated_at") or 0.0),
            "annotations": _normalize_annotations_list(raw.get("annotations", [])),
            "deleted_ids": deleted_ids,
            "_stem": stem,
        }


def _save_book_notes_doc(
    rel_key: str,
    doc: Dict[str, Any],
    notes_dir: Optional[Path] = None,
    update_index: bool = True,
) -> Tuple[Path, Optional[Path]]:
    target_dir = notes_dir or get_active_notes_dir()
    with NOTES_LOCK:
        target_dir.mkdir(parents=True, exist_ok=True)
        book_title = str(doc.get("book_title") or Path(rel_key).stem)
        stem = doc.get("_stem") or _find_or_build_note_stem(rel_key, book_title, target_dir)
        json_path = target_dir / f"{stem}.json"
        md_path = target_dir / f"{stem}.md"

        annos = _normalize_annotations_list(doc.get("annotations", []))
        deleted_ids = doc.get("deleted_ids") if isinstance(doc.get("deleted_ids"), dict) else {}
        now_ts = float(doc.get("updated_at") or time.time())

        if not annos:
            if md_path.exists():
                try:
                    md_path.unlink()
                except Exception as exc:
                    C.logger.warning("Failed to remove empty md %s: %s", md_path, exc)
            if not deleted_ids:
                if json_path.exists():
                    try:
                        json_path.unlink()
                    except Exception as exc:
                        C.logger.warning("Failed to remove empty json %s: %s", json_path, exc)
                if update_index:
                    _set_note_count_unlocked(rel_key, 0)
                return (json_path, None)

        payload = {
            "version": 1,
            "rel_key": rel_key,
            "book_title": book_title,
            "updated_at": now_ts,
            "annotations": annos,
            "deleted_ids": deleted_ids,
        }
        if not _atomic_write_json(json_path, payload, mode=0o644):
            raise RuntimeError("写入笔记 JSON 文件失败，请检查目录写入权限")

        if update_index:
            _set_note_count_unlocked(rel_key, len(annos))

        if annos:
            md_content = _render_notes_markdown(payload)
            if not _atomic_write_text(md_path, md_content, mode=0o644):
                raise RuntimeError("写入笔记 Markdown 文件失败，请检查目录写入权限")
            return (json_path, md_path)
        return (json_path, None)


def mutate_book_annotations(
    rel_key: str,
    action: str,
    payload: Dict[str, Any],
) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]], Optional[str]]:
    act = (action or "add").strip().lower()
    notes_dir = get_active_notes_dir()
    with NOTES_LOCK:
        book_title = str(payload.get("book_title") or "").strip()
        doc = load_book_notes_doc(rel_key, book_title=book_title, notes_dir=notes_dir)
        if book_title:
            doc["book_title"] = book_title

        annos = list(doc.get("annotations", []))
        deleted_ids = dict(doc.get("deleted_ids", {}))
        target_id = str(payload.get("id") or payload.get("annotation_id") or "").strip()
        affected: Optional[Dict[str, Any]] = None
        now_ts = time.time()
        changed = False

        if act in ("remove", "delete"):
            new_list: List[Dict[str, Any]] = []
            for a in annos:
                if target_id and a.get("id") == target_id:
                    affected = a
                    changed = True
                    continue
                new_list.append(a)
            if target_id and (affected is not None or target_id not in deleted_ids):
                deleted_ids[target_id] = now_ts
                changed = True
            annos = new_list
        elif act == "clear":
            for a in annos:
                if a.get("id"):
                    deleted_ids[str(a["id"])] = now_ts
            if annos:
                changed = True
            annos = []
        elif act == "update":
            for a in annos:
                if target_id and a.get("id") == target_id:
                    if "color" in payload and payload["color"] is not None:
                        a["color"] = _normalize_annotation_color(payload["color"])
                    if "note" in payload and payload["note"] is not None:
                        a["note"] = str(payload["note"]).strip()[:10000]
                    if "label" in payload and payload["label"] is not None:
                        a["label"] = str(payload["label"]).strip()[:160]
                    a["updated_at"] = now_ts
                    affected = a
                    changed = True
                    break
            if not changed:
                stem = doc.get("_stem") or ""
                md_exists = bool(stem and (notes_dir / f"{stem}.md").exists())
                return (doc, None, f"{stem}.md" if md_exists else None)
        else:
            existing = next((a for a in annos if target_id and a.get("id") == target_id), None)
            if existing is not None:
                if "color" in payload and payload["color"] is not None:
                    existing["color"] = _normalize_annotation_color(payload["color"])
                if "note" in payload and payload["note"] is not None:
                    existing["note"] = str(payload["note"]).strip()[:10000]
                if "quote" in payload and payload["quote"]:
                    existing["quote"] = str(payload["quote"]).strip()[:4000]
                if "label" in payload and payload["label"] is not None:
                    existing["label"] = str(payload["label"]).strip()[:160]
                if isinstance(payload.get("locator"), dict) and payload["locator"]:
                    existing["locator"] = payload["locator"]
                if payload.get("progress") is not None:
                    existing["progress"] = round(
                        max(0.0, min(100.0, float(payload["progress"]))), 1
                    )
                existing["updated_at"] = now_ts
                deleted_ids.pop(existing["id"], None)
                affected = existing
                changed = True
            else:
                if not target_id:
                    raw_seed = f"{rel_key}:{now_ts}:{os.urandom(4).hex()}"
                    target_id = hashlib.md5(raw_seed.encode("utf-8", errors="ignore")).hexdigest()[:12]
                created_ts = float(payload.get("created_at") or now_ts)
                prog_val = max(0.0, min(100.0, float(payload.get("progress") or 0.0)))
                new_anno = {
                    "id": target_id,
                    "color": _normalize_annotation_color(payload.get("color")),
                    "quote": str(payload.get("quote") or "").strip()[:4000],
                    "note": str(payload.get("note") or "").strip()[:10000],
                    "label": str(payload.get("label") or "").strip()[:160],
                    "locator": payload.get("locator") if isinstance(payload.get("locator"), dict) else {},
                    "progress": round(prog_val, 1),
                    "created_at": created_ts,
                    "updated_at": now_ts,
                }
                annos.insert(0, new_anno)
                deleted_ids.pop(target_id, None)
                affected = new_anno
                changed = True

        doc["annotations"] = _normalize_annotations_list(annos)
        doc["deleted_ids"] = deleted_ids
        if changed:
            doc["updated_at"] = now_ts
        _json_p, md_p = _save_book_notes_doc(rel_key, doc, notes_dir=notes_dir, update_index=True)
        return (doc, affected, md_p.name if md_p else None)


def load_all_notes_for_sync(notes_dir: Optional[Path] = None) -> Dict[str, Dict[str, Any]]:
    target_dir = notes_dir or get_active_notes_dir()
    result: Dict[str, Dict[str, Any]] = {}
    with NOTES_LOCK:
        if not target_dir.exists():
            return result
        try:
            with os.scandir(str(target_dir)) as it:
                for entry in it:
                    if not entry.is_file() or not entry.name.endswith(".json"):
                        continue
                    raw, ok = _safe_read_json(Path(entry.path), None)
                    if not ok or not isinstance(raw, dict):
                        continue
                    rk = str(raw.get("rel_key") or "").strip()
                    if not rk:
                        continue
                    deleted_raw = raw.get("deleted_ids")
                    deleted_ids = {}
                    if isinstance(deleted_raw, dict):
                        for k, v in deleted_raw.items():
                            if isinstance(k, str) and k.strip():
                                try:
                                    deleted_ids[k.strip()] = float(v or 0.0)
                                except Exception:
                                    pass
                    result[rk] = {
                        "version": 1,
                        "rel_key": rk,
                        "book_title": str(raw.get("book_title") or Path(rk).stem),
                        "updated_at": float(raw.get("updated_at") or 0.0),
                        "annotations": _normalize_annotations_list(raw.get("annotations", [])),
                        "deleted_ids": deleted_ids,
                    }
        except Exception as exc:
            C.logger.warning("Failed to load notes from %s: %s", target_dir, exc)
    return result


def _merge_single_book_notes_docs(
    local_doc: Dict[str, Any], remote_doc: Dict[str, Any]
) -> Tuple[Dict[str, Any], bool]:
    changed = False
    loc_annos = {a["id"]: dict(a) for a in _normalize_annotations_list(local_doc.get("annotations", []))}
    rem_annos = {a["id"]: dict(a) for a in _normalize_annotations_list(remote_doc.get("annotations", []))}
    loc_del = dict(local_doc.get("deleted_ids") or {})
    rem_del = dict(remote_doc.get("deleted_ids") or {})

    merged_del: Dict[str, float] = dict(loc_del)
    for k, ts in rem_del.items():
        if float(ts or 0.0) > float(merged_del.get(k, 0.0)):
            merged_del[k] = float(ts or 0.0)
            changed = True

    all_ids = set(loc_annos.keys()) | set(rem_annos.keys())
    merged_annos: List[Dict[str, Any]] = []
    for aid in all_ids:
        la = loc_annos.get(aid)
        ra = rem_annos.get(aid)
        del_ts = float(merged_del.get(aid, 0.0))

        chosen = None
        if la and ra:
            la_ts = float(la.get("updated_at") or la.get("created_at") or 0.0)
            ra_ts = float(ra.get("updated_at") or ra.get("created_at") or 0.0)
            if ra_ts > la_ts:
                chosen = ra
                changed = True
            else:
                chosen = la
        elif ra:
            chosen = ra
            if float(ra.get("updated_at") or ra.get("created_at") or 0.0) > del_ts:
                changed = True
        elif la:
            chosen = la

        if chosen is not None:
            c_ts = float(chosen.get("updated_at") or chosen.get("created_at") or 0.0)
            if del_ts > c_ts:
                if la is not None:
                    changed = True
                continue
            merged_annos.append(chosen)

    merged_annos = _normalize_annotations_list(merged_annos)
    book_title = str(
        local_doc.get("book_title")
        or remote_doc.get("book_title")
        or Path(str(local_doc.get("rel_key") or "")).stem
    )
    out_doc = {
        "version": 1,
        "rel_key": str(local_doc.get("rel_key") or remote_doc.get("rel_key") or ""),
        "book_title": book_title,
        "updated_at": max(
            float(local_doc.get("updated_at") or 0.0),
            float(remote_doc.get("updated_at") or 0.0),
            time.time() if changed else 0.0,
        ),
        "annotations": merged_annos,
        "deleted_ids": merged_del,
    }
    return (out_doc, changed)


def _merge_sync_annotations_sync(
    incoming_notes: Any,
    target_dir: Optional[Path] = None,
    count_non_empty_only: bool = False,
    update_index: bool = True,
) -> int:
    if not isinstance(incoming_notes, dict):
        return 0
    notes_dir = target_dir or get_active_notes_dir()
    updated_books = 0
    with NOTES_LOCK:
        for rk, rem_doc in incoming_notes.items():
            if not isinstance(rk, str) or not rk.strip() or not isinstance(rem_doc, dict):
                continue
            local_doc = load_book_notes_doc(
                rk, book_title=str(rem_doc.get("book_title") or ""), notes_dir=notes_dir
            )
            merged_doc, changed = _merge_single_book_notes_docs(local_doc, rem_doc)
            if changed:
                merged_doc["_stem"] = local_doc.get("_stem")
                _save_book_notes_doc(rk, merged_doc, notes_dir=notes_dir, update_index=update_index)
                if not count_non_empty_only or len(merged_doc.get("annotations") or []) > 0:
                    updated_books += 1
    return updated_books


def _migrate_notes_directory(old_dir: Path, new_dir: Path) -> int:
    """将原目录中的已有笔记安全合并/复制到新目录，仅统计实际含标注的书籍数量。"""
    if old_dir.resolve() == new_dir.resolve():
        refresh_notes_index(new_dir)
        return 0
    if not old_dir.exists() or not old_dir.is_dir():
        refresh_notes_index(new_dir)
        return 0
    old_map = load_all_notes_for_sync(notes_dir=old_dir)
    if not old_map:
        refresh_notes_index(new_dir)
        return 0
    migrated = _merge_sync_annotations_sync(
        old_map,
        target_dir=new_dir,
        count_non_empty_only=True,
        update_index=False,
    )
    refresh_notes_index(new_dir)
    return migrated


def list_all_notes_summary(query: str = "", only_notes: bool = False) -> Dict[str, Any]:
    """返回全局笔记中心列表（按书籍分组及汇总统计）。"""
    notes_dir = get_active_notes_dir()
    q_low = (query or "").strip().lower()
    books_out: List[Dict[str, Any]] = []
    total_annotations = 0
    total_with_notes = 0

    with NOTES_LOCK:
        if notes_dir.exists() and notes_dir.is_dir():
            try:
                with os.scandir(str(notes_dir)) as it:
                    for entry in it:
                        if not entry.is_file() or not entry.name.endswith(".json"):
                            continue
                        raw, ok = _safe_read_json(Path(entry.path), None)
                        if not ok or not isinstance(raw, dict):
                            continue
                        rk = str(raw.get("rel_key") or "").strip()
                        if not rk:
                            continue
                        book_title = str(raw.get("book_title") or Path(rk).stem)
                        annos = _normalize_annotations_list(raw.get("annotations", []))
                        if not annos:
                            continue

                        filtered_annos = []
                        for a in annos:
                            note_text = str(a.get("note") or "").strip()
                            if only_notes and not note_text:
                                continue
                            if q_low:
                                hay = f"{book_title} {rk} {a.get('quote', '')} {note_text} {a.get('label', '')}".lower()
                                if q_low not in hay:
                                    continue
                            filtered_annos.append(a)

                        if not filtered_annos:
                            continue

                        filtered_annos.sort(
                            key=lambda x: float(x.get("updated_at") or x.get("created_at") or 0.0),
                            reverse=True,
                        )
                        note_cnt = sum(1 for a in filtered_annos if str(a.get("note") or "").strip())
                        total_annotations += len(filtered_annos)
                        total_with_notes += note_cnt
                        stem = entry.name[:-5]
                        books_out.append(
                            {
                                "rel_key": rk,
                                "book_title": book_title,
                                "ext": Path(rk).suffix.lower().lstrip("."),
                                "md_filename": f"{stem}.md",
                                "updated_at": float(raw.get("updated_at") or 0.0),
                                "annotation_count": len(filtered_annos),
                                "note_count": note_cnt,
                                "annotations": filtered_annos,
                            }
                        )
            except Exception as exc:
                C.logger.warning("Failed to list notes summary: %s", exc)

    books_out.sort(key=lambda b: float(b.get("updated_at") or 0.0), reverse=True)
    return {
        "status": "ok",
        "notes_dir": str(notes_dir),
        "total_books": len(books_out),
        "total_annotations": total_annotations,
        "total_with_notes": total_with_notes,
        "books": books_out,
    }


def get_book_notes_markdown(rel_key: str, book_title: str = "") -> Tuple[str, str]:
    notes_dir = get_active_notes_dir()
    with NOTES_LOCK:
        doc = load_book_notes_doc(rel_key, book_title=book_title, notes_dir=notes_dir)
        stem = str(doc.get("_stem") or _find_or_build_note_stem(rel_key, book_title, notes_dir))
        md_path = notes_dir / f"{stem}.md"
        if md_path.exists() and md_path.is_file():
            try:
                return (f"{stem}.md", md_path.read_text(encoding="utf-8"))
            except Exception:
                pass
        annos = doc.get("annotations") or []
        if not annos:
            return (f"{stem}.md", "")
        return (f"{stem}.md", _render_notes_markdown(doc))
