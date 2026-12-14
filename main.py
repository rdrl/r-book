import asyncio
import base64
import html
import json
import mimetypes
import re
import threading
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, Generator, List, Optional, Tuple
from urllib.parse import quote, unquote

import chardet
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import rbook.constants as C
from azw_parser import (
    KINDLE_EXTENSIONS,
    extract_kindle_cover_bytes,
    load_kindle_text_book,
    prepare_kindle_book,
)
from chm_parser import chm_read_member, chm_web_info, extract_chm_cover_bytes, parse_chm
from rbook.config import (
    get_config,
    get_effective_media_dirs,
    init_config,
    save_config,
)
from rbook.covers import (
    _extract_epub_cover_bytes,
    _find_cached_or_sidecar_cover,
    _save_cover_cache,
    build_cover_url,
    detect_cover_media_type,
)
from rbook.db import get_db_conn, init_db_and_migrate
from rbook.library import (
    SCAN_STATE,
    _scan_library_worker,
    browse_directory_from_db_fallback,
    browse_directory_sync,
    get_recent_reading_books,
    list_host_directories_sync,
    query_library_paginated,
    refresh_folder_sync,
    trigger_background_scan,
)
from rbook.notes import (
    _migrate_notes_directory,
    get_active_notes_dir,
    get_book_notes_markdown,
    list_all_notes_summary,
    load_book_notes_doc,
    mutate_book_annotations,
    refresh_notes_index,
)
from rbook.paths import normalize_rel_key, resolve_existing_media_file
from rbook.security import (
    OptionalAuthMiddleware,
    SecurityHeadersMiddleware,
    parse_cors_origins,
)
from rbook.state import (
    get_single_reading_state,
    load_reading_state,
    mutate_book_bookmarks,
    update_reading_state_entry,
)
from rbook.storage import (
    _cleanup_tmp_files,
    _ensure_sample_docs,
    _prune_cache_dir,
    detect_image_mime,
)
from rbook.sync import merge_sync_states_sync, trigger_peer_sync_sync
from rbook.notes import _merge_sync_annotations_sync, load_all_notes_for_sync
from umd_parser import parse_umd

# ==============================================================================
# TXT / UMD / MD 解析结果 LRU 缓存（上限 5 本）
# ==============================================================================
TEXT_LRU_LOCK = threading.RLock()
TEXT_BOOK_LRU: "OrderedDict[Tuple[str, float], Dict[str, Any]]" = OrderedDict()
_LAST_KINDLE_PRUNE_TS = 0.0

CHAPTER_HEADING_RE = re.compile(
    r"^\s*(?:"
    r"第[零一二三四五六七八九十百千万0-9]+[章节回卷集部篇].*|"
    r"Chapter\s+\d+.*|"
    r"CHAPTER\s+\d+.*|"
    r"[一二三四五六七八九十]+、.{1,40}|"
    r"序[言章幕]?|楔子|引子|尾声|后记|番外.*"
    r")\s*$",
    re.MULTILINE,
)


def _decode_text_deterministic(raw_bytes: bytes) -> Tuple[str, str]:
    head = raw_bytes[:65536]
    for enc in ("utf-8-sig", "utf-8", "gb18030", "big5"):
        try:
            head.decode(enc, errors="strict")
            full_text = raw_bytes.decode(enc, errors="strict")
            return (full_text, enc)
        except UnicodeDecodeError:
            continue

    try:
        detected = chardet.detect(head)
        det_enc = detected.get("encoding") if isinstance(detected, dict) else None
        if det_enc:
            full_text = raw_bytes.decode(det_enc, errors="strict")
            return (full_text, det_enc.lower())
    except Exception:
        pass

    return (raw_bytes.decode("gb18030", errors="replace"), "gb18030-replace")


def _split_txt_into_chapters(full_text: str, default_title: str) -> List[Dict[str, Any]]:
    normalized = full_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return [{"index": 0, "title": default_title, "content": "（文档内容为空）"}]

    matches = list(CHAPTER_HEADING_RE.finditer(normalized))
    chapters: List[Dict[str, Any]] = []

    if matches:
        first_start = matches[0].start()
        if first_start > 60:
            preface = normalized[:first_start].strip()
            if preface:
                chapters.append(
                    {
                        "index": 0,
                        "title": "导读 / 序言",
                        "content": preface,
                    }
                )

        for i, m in enumerate(matches):
            ch_title = m.group(0).strip()
            start_pos = m.end()
            end_pos = matches[i + 1].start() if i + 1 < len(matches) else len(normalized)
            body = normalized[start_pos:end_pos].strip()
            if not body and i + 1 < len(matches):
                body = ch_title
            chapters.append(
                {
                    "index": len(chapters),
                    "title": ch_title[:60] or f"第 {len(chapters) + 1} 章",
                    "content": body or "（本章无正文）",
                }
            )
    else:
        chunk_size = 6000
        if len(normalized) <= chunk_size:
            chapters.append({"index": 0, "title": default_title, "content": normalized})
        else:
            for idx, pos in enumerate(range(0, len(normalized), chunk_size)):
                chapters.append(
                    {
                        "index": idx,
                        "title": f"第 {idx + 1} 节",
                        "content": normalized[pos : pos + chunk_size],
                    }
                )

    return chapters


MD_SPLIT_THRESHOLD = 48_000
MD_CHAPTER_MAX_CHARS = 24_000
MD_FENCE_RE = re.compile(r"^\s*(```|~~~)")
MD_HEADING_RE = re.compile(r"^(#{1,3})\s+(.+)$")


def _split_md_section_by_size(
    title: str,
    text: str,
    max_chars: int = MD_CHAPTER_MAX_CHARS,
    use_section_numbering: bool = False,
) -> List[Dict[str, Any]]:
    """将超长 Markdown 章节按段落边界切分为多个子章，绝不切断代码围栏。"""
    if len(text) <= max_chars:
        return [{"title": title, "content": text}]

    lines = text.split("\n")
    chunks: List[str] = []
    buf: List[str] = []
    buf_len = 0
    in_fence = False
    hard_limit = int(max_chars * 1.45)

    for line in lines:
        if MD_FENCE_RE.match(line):
            in_fence = not in_fence

        line_len = len(line) + 1
        is_blank = line.strip() == ""
        should_break = False
        if not in_fence and buf:
            if is_blank and buf_len >= max_chars:
                should_break = True
            elif buf_len + line_len >= hard_limit:
                should_break = True

        if should_break:
            chunk = "\n".join(buf).strip()
            if chunk:
                chunks.append(chunk)
            buf = []
            buf_len = 0
            if is_blank:
                continue

        buf.append(line)
        buf_len += line_len

    tail = "\n".join(buf).strip()
    if tail:
        # 若尾块很短（小于上限 25%）且已有前块，则合并回前块避免零碎尾巴
        if chunks and len(tail) < max_chars // 4:
            chunks[-1] = chunks[-1] + "\n\n" + tail
        else:
            chunks.append(tail)

    if not chunks:
        return [{"title": title, "content": text}]
    if len(chunks) == 1:
        return [{"title": title, "content": chunks[0]}]

    total_parts = len(chunks)
    out: List[Dict[str, Any]] = []
    for idx, body in enumerate(chunks):
        if use_section_numbering:
            part_title = f"第 {idx + 1} 节"
        else:
            part_title = f"{title}（{idx + 1}/{total_parts}）"
        out.append({"title": part_title, "content": body})
    return out


def _split_markdown_into_chapters(
    normalized: str,
    default_title: str,
    split_threshold: int = MD_SPLIT_THRESHOLD,
    max_chapter_chars: int = MD_CHAPTER_MAX_CHARS,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """解析 Markdown 目录，并在大文档时按标题/段落自动分章，避免移动端单页 DOM 过载。"""
    lines = normalized.split("\n")
    headings: List[Tuple[int, int, str]] = []
    in_fence = False
    for line_idx, line in enumerate(lines):
        if MD_FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m = MD_HEADING_RE.match(line.strip())
        if m:
            headings.append((line_idx, len(m.group(1)), m.group(2).strip()))

    toc_list: List[Dict[str, Any]] = [
        {"level": lvl, "title": htext} for _li, lvl, htext in headings
    ]

    if len(normalized) <= split_threshold:
        return (
            [{"index": 0, "title": default_title, "content": normalized}],
            toc_list,
        )

    # 选择切分标题集合：优先 # / ##，不足 2 个时再退到 # / ## / ###
    split_points = [h for h in headings if h[1] <= 2]
    if len(split_points) < 2:
        split_points = headings

    raw_sections: List[Tuple[str, str, bool]] = []
    if len(split_points) >= 2:
        first_line = split_points[0][0]
        preface = "\n".join(lines[:first_line]).strip()
        if preface:
            raw_sections.append(("前言", preface, False))
        for i, (start_line, _lvl, htext) in enumerate(split_points):
            end_line = split_points[i + 1][0] if i + 1 < len(split_points) else len(lines)
            body = "\n".join(lines[start_line:end_line]).strip()
            if body:
                raw_sections.append((htext[:60] or f"第 {i + 1} 章", body, False))
    else:
        raw_sections.append((default_title, normalized, True))

    chapters: List[Dict[str, Any]] = []
    for sec_title, sec_body, use_sec_num in raw_sections:
        parts = _split_md_section_by_size(
            sec_title,
            sec_body,
            max_chars=max_chapter_chars,
            use_section_numbering=use_sec_num,
        )
        for part in parts:
            chapters.append(
                {
                    "index": len(chapters),
                    "title": part["title"],
                    "content": part["content"],
                }
            )

    if not chapters:
        chapters = [{"index": 0, "title": default_title, "content": normalized}]

    return chapters, toc_list


def _parse_and_cache_text_book(abs_path: Path, rel_key: str = "") -> Dict[str, Any]:
    st = abs_path.stat()
    cache_key = (str(abs_path), st.st_mtime)

    with TEXT_LRU_LOCK:
        if cache_key in TEXT_BOOK_LRU:
            TEXT_BOOK_LRU.move_to_end(cache_key)
            return TEXT_BOOK_LRU[cache_key]

    ext = abs_path.suffix.lower().lstrip(".")
    if ext == "umd":
        parsed = parse_umd(str(abs_path))
        parsed["ext"] = "umd"
    elif ext == "chm":
        parsed = parse_chm(str(abs_path))
        parsed["ext"] = "chm"
    elif ext in ("azw3", "azw", "mobi"):
        parsed = load_kindle_text_book(abs_path, C.KINDLE_CACHE_DIR, rel_key)
        parsed["ext"] = ext
    elif ext == "md":
        raw_bytes = abs_path.read_bytes()
        full_text, enc = _decode_text_deterministic(raw_bytes)
        normalized = full_text.replace("\r\n", "\n").replace("\r", "\n")
        chapters, toc_list = _split_markdown_into_chapters(normalized, abs_path.stem)
        parsed = {
            "title": abs_path.stem,
            "author": "Markdown 文档",
            "encoding": enc,
            "ext": "md",
            "toc": toc_list,
            "chapters": chapters,
        }
    else:
        raw_bytes = abs_path.read_bytes()
        full_text, enc = _decode_text_deterministic(raw_bytes)
        chapters = _split_txt_into_chapters(full_text, abs_path.stem)
        parsed = {
            "title": abs_path.stem,
            "author": "本地藏书",
            "encoding": enc,
            "ext": ext,
            "chapters": chapters,
        }

    with TEXT_LRU_LOCK:
        TEXT_BOOK_LRU[cache_key] = parsed
        TEXT_BOOK_LRU.move_to_end(cache_key)
        while len(TEXT_BOOK_LRU) > C.TEXT_BOOK_LRU_MAX:
            TEXT_BOOK_LRU.popitem(last=False)

    return parsed


# ==============================================================================
# FastAPI 生命周期与中间件
# ==============================================================================
@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        C.DATA_DIR.mkdir(parents=True, exist_ok=True)
        C.COVERS_DIR.mkdir(parents=True, exist_ok=True)
        C.KINDLE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        C.DEFAULT_NOTES_DIR.mkdir(parents=True, exist_ok=True)
        C.STATIC_DIR.mkdir(parents=True, exist_ok=True)
        C.SAMPLE_DIR.mkdir(parents=True, exist_ok=True)

        _ensure_sample_docs()
        cfg = init_config()
        _cleanup_tmp_files((Path(cfg["notes_dir"]),))
        init_db_and_migrate()
        refresh_notes_index(Path(cfg["notes_dir"]))

        conn = get_db_conn()
        cnt_row = conn.execute("SELECT COUNT(*) AS c FROM books").fetchone()
        book_count = int(cnt_row["c"]) if cnt_row else 0
        if book_count == 0:
            effective = get_effective_media_dirs()
            if effective == [C.SAMPLE_DIR.resolve()]:
                _scan_library_worker()
            else:
                trigger_background_scan()

        _prune_cache_dir(C.COVERS_DIR, C.COVERS_CACHE_MAX_BYTES, group_by_stem_prefix=False)
        _prune_cache_dir(C.KINDLE_CACHE_DIR, C.KINDLE_CACHE_MAX_BYTES, group_by_stem_prefix=True)
        C.logger.info("R-Book startup complete (books=%d)", book_count)
    except Exception as exc:
        C.logger.exception("Startup initialization failed: %s", exc)
    yield


app = FastAPI(
    title="R-Book (Apple Books Library Edition)",
    version="1.3.0",
    lifespan=lifespan,
)

app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(OptionalAuthMiddleware)

_cors_origins = parse_cors_origins()
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
    )


# ==============================================================================
# Pydantic 请求模型
# ==============================================================================
class ConfigUpdateRequest(BaseModel):
    media_dirs: Optional[List[str]] = None
    cloud_restricted_mode: Optional[bool] = None
    peer_sync_url: Optional[str] = None
    notes_dir: Optional[str] = None
    migrate_notes: Optional[bool] = False


class StateUpdateRequest(BaseModel):
    path: Optional[str] = None
    rel_key: Optional[str] = None
    progress: Optional[float] = None
    status: Optional[str] = None
    favorite: Optional[bool] = None
    locator: Optional[Any] = None
    bookmarks: Optional[List[Dict[str, Any]]] = None
    updated_at: Optional[float] = None


class BookmarkActionRequest(BaseModel):
    action: Optional[str] = "add"
    path: Optional[str] = None
    rel_key: Optional[str] = None
    id: Optional[str] = None
    bookmark_id: Optional[str] = None
    title: Optional[str] = None
    label: Optional[str] = None
    snippet: Optional[str] = None
    locator: Optional[Any] = None
    progress: Optional[float] = None
    created_at: Optional[float] = None


class AnnotationActionRequest(BaseModel):
    action: Optional[str] = "add"
    path: Optional[str] = None
    rel_key: Optional[str] = None
    book_title: Optional[str] = None
    id: Optional[str] = None
    annotation_id: Optional[str] = None
    color: Optional[str] = None
    quote: Optional[str] = None
    note: Optional[str] = None
    label: Optional[str] = None
    locator: Optional[Any] = None
    progress: Optional[float] = None
    created_at: Optional[float] = None


class CoverExtractRequest(BaseModel):
    path: str


class SyncTriggerRequest(BaseModel):
    peer_sync_url: Optional[str] = None


class FolderRefreshRequest(BaseModel):
    path: Optional[str] = ""
    recursive: Optional[bool] = None


# ==============================================================================
# 配置与宿主机远程目录树浏览接口
# ==============================================================================
@app.get("/api/config")
async def api_get_config():
    return await asyncio.to_thread(get_config)


@app.post("/api/config")
async def api_save_config(req: ConfigUpdateRequest):
    old_notes = str(get_config().get("notes_dir") or "")
    payload = req.model_dump(exclude_none=True)
    try:
        updated, media_changed, migrated_notes = await asyncio.to_thread(
            save_config, payload, _migrate_notes_directory
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc))

    if str(updated.get("notes_dir") or "") != old_notes and not payload.get("migrate_notes"):
        await asyncio.to_thread(refresh_notes_index, Path(updated["notes_dir"]))

    scan_started = False
    if media_changed:
        scan_started = trigger_background_scan()

    return {
        "status": "ok",
        "config": updated,
        "migrated_notes": migrated_notes,
        "scan_started": scan_started,
        "scan_status": dict(SCAN_STATE),
        **updated,
    }


@app.get("/api/fs/dirs")
async def api_fs_dirs(path: str = Query("/")):
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(list_host_directories_sync, path),
            timeout=6.0,
        )
    except asyncio.TimeoutError:
        return {
            "current_path": path,
            "parent_path": "/",
            "shortcuts": ["/", "/srv/oc/gdrive", "/mnt", "/home", str(C.BASE_DIR)],
            "dirs": [],
            "warning": "读取目录超时（已受 6 秒防阻塞熔断保护）",
        }
    except Exception as exc:
        return {
            "current_path": str(C.BASE_DIR),
            "parent_path": str(C.BASE_DIR.parent),
            "shortcuts": ["/", "/srv/oc/gdrive", "/mnt", "/home", str(C.BASE_DIR)],
            "dirs": [],
            "warning": str(exc),
        }


# ==============================================================================
# 书库分页过滤接口、后台扫描状态、最近阅读与目录漫游接口
# ==============================================================================
@app.get("/api/library")
async def api_get_library(
    refresh: int = Query(0),
    page: int = Query(1, ge=1),
    page_size: int = Query(60, ge=1, le=500),
    category: str = Query("all"),
    search: str = Query(""),
    folder: str = Query(""),
    sort: str = Query(""),
):
    cfg = await asyncio.to_thread(get_config)

    if refresh == 1:
        trigger_background_scan()

    return await asyncio.to_thread(
        query_library_paginated,
        page,
        page_size,
        category,
        search,
        folder,
        sort,
        cfg,
    )


@app.get("/api/library/status")
async def api_library_status():
    return dict(SCAN_STATE)


@app.get("/api/recent")
async def api_recent_books(limit: int = Query(12, ge=1, le=50)):
    items = await asyncio.to_thread(get_recent_reading_books, limit)
    return {"status": "ok", "books": items}


@app.get("/api/browse")
async def api_browse(
    path: str = Query(""),
    page: int = Query(1, ge=1),
    page_size: int = Query(120, ge=1, le=500),
):
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(browse_directory_sync, path, page, page_size),
            timeout=5.0,
        )
    except HTTPException:
        raise
    except asyncio.TimeoutError:
        C.logger.warning("Live browse timed out for '%s', using SQLite cache fallback", path)
        return await asyncio.to_thread(browse_directory_from_db_fallback, path, page, page_size)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/library/refresh-folder")
async def api_refresh_folder(req: FolderRefreshRequest):
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(refresh_folder_sync, req.path or "", req.recursive),
            timeout=60.0,
        )
    except HTTPException:
        raise
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="刷新当前目录超时（已受 60 秒保护）")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


# ==============================================================================
# 阅读状态、多书签、笔记中心与跨设备同步接口
# ==============================================================================
@app.get("/api/state")
async def api_get_state(path: str = Query(...)):
    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, path)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 参数")
    entry = await asyncio.to_thread(get_single_reading_state, rel_key)
    return {"status": "ok", "rel_key": rel_key, "state": entry}


@app.post("/api/state")
async def api_update_state(req: StateUpdateRequest):
    raw_key = req.rel_key or req.path or ""
    if not raw_key:
        raise HTTPException(status_code=400, detail="缺少 path 或 rel_key 参数")

    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, raw_key)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 或 rel_key 参数")

    entry = await asyncio.to_thread(
        update_reading_state_entry,
        rel_key,
        req.progress,
        req.status,
        req.locator,
        req.bookmarks,
        req.updated_at,
        req.favorite,
    )
    return {"status": "ok", "rel_key": rel_key, "state": entry}


@app.get("/api/bookmarks")
async def api_get_bookmarks(path: str = Query(...)):
    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, path)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 参数")
    entry = await asyncio.to_thread(get_single_reading_state, rel_key)
    return {
        "status": "ok",
        "rel_key": rel_key,
        "bookmarks": entry.get("bookmarks", []),
    }


@app.post("/api/bookmarks")
async def api_post_bookmarks(req: BookmarkActionRequest):
    raw_key = req.rel_key or req.path or ""
    if not raw_key:
        raise HTTPException(status_code=400, detail="缺少 path 或 rel_key 参数")

    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, raw_key)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 或 rel_key 参数")

    action_str = (req.action or "add").strip().lower()
    payload = req.model_dump(exclude_none=True)
    entry, affected = await asyncio.to_thread(
        mutate_book_bookmarks,
        rel_key,
        action_str,
        payload,
    )
    return {
        "status": "ok",
        "action": action_str,
        "rel_key": rel_key,
        "bookmark": affected,
        "bookmarks": entry.get("bookmarks", []),
        "state": entry,
    }


@app.get("/api/annotations")
async def api_get_annotations(path: str = Query(...), title: str = Query("")):
    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, path)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 参数")
    doc = await asyncio.to_thread(load_book_notes_doc, rel_key, title)
    notes_dir = await asyncio.to_thread(get_active_notes_dir)
    stem = doc.get("_stem") or ""
    md_name = f"{stem}.md" if stem and (notes_dir / f"{stem}.md").exists() else None
    return {
        "status": "ok",
        "rel_key": rel_key,
        "annotations": doc.get("annotations", []),
        "notes_dir": str(notes_dir),
        "md_filename": md_name,
    }


@app.post("/api/annotations")
async def api_post_annotations(req: AnnotationActionRequest):
    raw_key = req.rel_key or req.path or ""
    if not raw_key:
        raise HTTPException(status_code=400, detail="缺少 path 或 rel_key 参数")

    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, raw_key)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 或 rel_key 参数")

    action_str = (req.action or "add").strip().lower()
    payload = req.model_dump(exclude_none=True)
    try:
        doc, affected, md_name = await asyncio.to_thread(
            mutate_book_annotations,
            rel_key,
            action_str,
            payload,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc))

    notes_dir = await asyncio.to_thread(get_active_notes_dir)
    return {
        "status": "ok",
        "action": action_str,
        "rel_key": rel_key,
        "annotation": affected,
        "annotations": doc.get("annotations", []),
        "notes_dir": str(notes_dir),
        "md_filename": md_name,
    }


@app.get("/api/notes")
async def api_list_notes(q: str = Query(""), only_notes: int = Query(0)):
    return await asyncio.to_thread(list_all_notes_summary, q, bool(only_notes))


@app.get("/api/notes/download")
async def api_download_notes_md(path: str = Query(...), title: str = Query("")):
    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, path)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 参数")
    filename, md_text = await asyncio.to_thread(get_book_notes_markdown, rel_key, title)
    if not md_text:
        raise HTTPException(status_code=404, detail="该书籍暂无笔记")
    encoded = quote(filename)
    return Response(
        content=md_text.encode("utf-8"),
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{encoded}"},
    )


@app.get("/api/sync/state")
async def api_sync_get_state():
    state_data = await asyncio.to_thread(load_reading_state)
    notes_data = await asyncio.to_thread(load_all_notes_for_sync)
    return {
        "status": "ok",
        "timestamp": time.time(),
        "state": state_data,
        "annotations": notes_data,
    }


@app.post("/api/sync/merge")
async def api_sync_merge(request: Request):
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}

    merged_state, updated_count = await asyncio.to_thread(merge_sync_states_sync, payload)
    updated_notes = 0
    if isinstance(payload.get("annotations"), dict):
        updated_notes = await asyncio.to_thread(_merge_sync_annotations_sync, payload["annotations"])
    return {
        "status": "ok",
        "updated_count": updated_count + updated_notes,
        "updated_state_count": updated_count,
        "updated_notes_count": updated_notes,
        "total_keys": len(merged_state),
        "state": merged_state,
    }


@app.post("/api/sync/trigger")
async def api_sync_trigger(req: Optional[SyncTriggerRequest] = None):
    override_url = req.peer_sync_url if req else None
    return await asyncio.to_thread(trigger_peer_sync_sync, override_url)


# ==============================================================================
# 封面接口：严格遵守云盘受限模式开关 + 魔数校验 + 上传限流
# ==============================================================================
@app.get("/api/cover")
async def api_get_cover(path: str = Query(...)):
    rel_key, abs_path = await asyncio.to_thread(normalize_rel_key, path)
    if not rel_key:
        raise HTTPException(status_code=404, detail="未找到封面")

    cfg = await asyncio.to_thread(get_config)
    cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))
    cover_file = await asyncio.to_thread(
        _find_cached_or_sidecar_cover,
        rel_key,
        abs_path,
        check_sidecar=not cloud_restricted,
    )
    if cover_file is None or not cover_file.exists():
        raise HTTPException(status_code=404, detail="本地暂无缓存封面")

    media_type = await asyncio.to_thread(detect_cover_media_type, cover_file)
    return FileResponse(
        path=str(cover_file),
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.post("/api/cover/extract")
async def api_extract_cover(req: CoverExtractRequest):
    allowed = {".epub", ".chm", *KINDLE_EXTENSIONS}
    rel_key, abs_path, _mdir = await asyncio.to_thread(
        resolve_existing_media_file, req.path, allowed_exts=allowed
    )
    if not rel_key or abs_path is None:
        raise HTTPException(status_code=404, detail="目标书籍文件不存在")

    cfg = await asyncio.to_thread(get_config)
    cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))
    existing = await asyncio.to_thread(
        _find_cached_or_sidecar_cover,
        rel_key,
        abs_path,
        check_sidecar=not cloud_restricted,
    )
    if existing is not None:
        return {
            "status": "ok",
            "cached": True,
            "has_cover": True,
            "cover_url": build_cover_url(rel_key, existing),
        }

    ext_low = abs_path.suffix.lower()
    try:
        if ext_low == ".epub":
            img_bytes = await asyncio.wait_for(
                asyncio.to_thread(_extract_epub_cover_bytes, abs_path),
                timeout=6.0,
            )
        elif ext_low == ".chm":
            img_bytes = await asyncio.wait_for(
                asyncio.to_thread(extract_chm_cover_bytes, str(abs_path)),
                timeout=6.0,
            )
        else:
            img_bytes = await asyncio.wait_for(
                asyncio.to_thread(
                    extract_kindle_cover_bytes,
                    abs_path,
                    C.KINDLE_CACHE_DIR,
                    rel_key,
                    _extract_epub_cover_bytes,
                ),
                timeout=20.0,
            )
        if img_bytes:
            saved = await asyncio.to_thread(_save_cover_cache, rel_key, img_bytes)
            if saved is not None:
                return {
                    "status": "ok",
                    "cached": False,
                    "has_cover": True,
                    "cover_url": f"/api/cover?path={quote(rel_key)}&v={int(time.time() * 1000)}",
                }
    except asyncio.TimeoutError:
        return {
            "status": "timeout",
            "has_cover": False,
            "message": "提取封面超时，已触发超时熔断保护",
        }
    except Exception as exc:
        C.logger.warning("Cover extract failed for %s: %s", rel_key, exc)
        return {"status": "error", "has_cover": False, "message": str(exc)}

    return {"status": "ok", "has_cover": False}


def _parse_multipart_cover_payload(
    raw_body: bytes, content_type: str
) -> Tuple[Optional[str], Optional[bytes]]:
    m = re.search(r"boundary=([^\s;]+)", content_type)
    if not m:
        return (None, None)
    boundary = m.group(1).strip('"').encode("utf-8", errors="ignore")
    parts = raw_body.split(b"--" + boundary)
    extracted_path: Optional[str] = None
    extracted_bytes: Optional[bytes] = None

    for part in parts:
        if not part or part in (b"--\r\n", b"--", b"\r\n"):
            continue
        if b"\r\n\r\n" not in part:
            continue
        header_block, body_block = part.split(b"\r\n\r\n", 1)
        if body_block.endswith(b"\r\n"):
            body_block = body_block[:-2]
        header_str = header_block.decode("utf-8", errors="ignore")
        if 'name="path"' in header_str:
            extracted_path = body_block.decode("utf-8", errors="ignore").strip()
        elif "filename=" in header_str or 'name="file"' in header_str or "image/" in header_str:
            extracted_bytes = body_block

    return (extracted_path, extracted_bytes)


@app.post("/api/cover/upload")
async def api_upload_cover(
    request: Request,
    path: Optional[str] = Query(None),
):
    content_length_hdr = request.headers.get("content-length")
    if content_length_hdr:
        try:
            if int(content_length_hdr) > C.MAX_COVER_UPLOAD_BYTES * 2:
                raise HTTPException(status_code=413, detail="封面图片过大（最大支持 5MB）")
        except ValueError:
            pass

    target_path_param = path
    img_bytes: Optional[bytes] = None

    content_type = request.headers.get("content-type", "")
    chunks: List[bytes] = []
    total_read = 0
    async for chunk in request.stream():
        total_read += len(chunk)
        if total_read > C.MAX_COVER_UPLOAD_BYTES:
            if total_read <= C.MAX_COVER_UPLOAD_BYTES * 2:
                continue
            raise HTTPException(status_code=413, detail="封面图片过大（最大支持 5MB）")
        chunks.append(chunk)
    if total_read > C.MAX_COVER_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="封面图片过大（最大支持 5MB）")
    raw_body = b"".join(chunks)

    if "multipart/form-data" in content_type:
        mp_path, mp_bytes = _parse_multipart_cover_payload(raw_body, content_type)
        if not target_path_param and mp_path:
            target_path_param = mp_path
        if mp_bytes:
            img_bytes = mp_bytes
    elif "application/json" in content_type:
        try:
            body_json = json.loads(raw_body.decode("utf-8"))
            if not target_path_param:
                target_path_param = body_json.get("path")
            b64_str = body_json.get("image") or body_json.get("data") or ""
            if isinstance(b64_str, str) and b64_str:
                if "," in b64_str:
                    b64_str = b64_str.split(",", 1)[1]
                img_bytes = base64.b64decode(b64_str)
        except Exception:
            pass
    else:
        if raw_body:
            img_bytes = raw_body

    if not target_path_param or not img_bytes:
        raise HTTPException(status_code=400, detail="缺少 path 参数或封面图片数据")

    if len(img_bytes) > C.MAX_COVER_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="封面图片过大（最大支持 5MB）")

    if detect_image_mime(img_bytes) is None:
        raise HTTPException(status_code=400, detail="无效的图片格式，仅支持 JPEG/PNG/WebP/GIF")

    rel_key, _abs_p = await asyncio.to_thread(normalize_rel_key, target_path_param)
    if not rel_key:
        raise HTTPException(status_code=400, detail="无效的 path 参数")

    saved = await asyncio.to_thread(_save_cover_cache, rel_key, img_bytes)
    if saved is None:
        raise HTTPException(status_code=500, detail="保存封面文件失败")

    return {
        "status": "ok",
        "rel_key": rel_key,
        "has_cover": True,
        "cover_url": f"/api/cover?path={quote(rel_key)}&v={int(time.time() * 1000)}",
    }


# ==============================================================================
# TXT / UMD / MD 按章切片阅读接口与 Range (206) 精准 64KB 流式接口
# ==============================================================================
@app.get("/api/read/text")
async def api_read_text(
    path: str = Query(...),
    chapter: int = Query(0, ge=0),
):
    rel_key, abs_path, _mdir = await asyncio.to_thread(
        resolve_existing_media_file, path, allowed_exts=C.SUPPORTED_EXTENSIONS
    )
    if abs_path is None:
        raise HTTPException(status_code=404, detail="目标文档不存在")

    try:
        book_data = await asyncio.wait_for(
            asyncio.to_thread(_parse_and_cache_text_book, abs_path, rel_key),
            timeout=45.0,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="读取文档超时（45秒熔断保护）")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"解析文档失败: {exc}")

    chapters = book_data.get("chapters", [])
    total_chapters = len(chapters)
    if total_chapters == 0:
        return {
            "rel_key": rel_key,
            "title": abs_path.stem,
            "author": "未知",
            "encoding": "utf-8",
            "ext": abs_path.suffix.lower().lstrip("."),
            "total_chapters": 1,
            "current_chapter": 0,
            "chapter_title": abs_path.stem,
            "content": "（文档无内容）",
            "chapters": [{"index": 0, "title": abs_path.stem}],
            "toc": [],
        }

    safe_idx = max(0, min(chapter, total_chapters - 1))
    current_ch = chapters[safe_idx]

    return {
        "rel_key": rel_key,
        "title": book_data.get("title", abs_path.stem),
        "author": book_data.get("author", ""),
        "encoding": book_data.get("encoding", "utf-8"),
        "ext": book_data.get("ext", abs_path.suffix.lower().lstrip(".")),
        "total_chapters": total_chapters,
        "current_chapter": safe_idx,
        "chapter_title": current_ch.get("title", f"第 {safe_idx + 1} 章"),
        "content": current_ch.get("content", ""),
        "chapters": [
            {"index": i, "title": ch.get("title", f"第 {i + 1} 章")}
            for i, ch in enumerate(chapters)
        ],
        "toc": book_data.get("toc", []),
    }


def _guess_mime_type(file_path: Path) -> str:
    ext = file_path.suffix.lower()
    if ext == ".pdf":
        return "application/pdf"
    if ext == ".epub":
        return "application/epub+zip"
    if ext == ".md":
        return "text/markdown; charset=utf-8"
    if ext == ".txt":
        return "text/plain; charset=utf-8"
    if ext == ".chm":
        return "application/vnd.ms-htmlhelp"
    guessed, _enc = mimetypes.guess_type(str(file_path))
    if guessed:
        return guessed
    return "application/octet-stream"


def _stream_file_range(
    file_path: Path, start: int, end: int, chunk_size: int = 65536
) -> Generator[bytes, None, None]:
    remaining = end - start + 1
    with open(file_path, "rb") as f:
        f.seek(start)
        while remaining > 0:
            read_size = min(chunk_size, remaining)
            chunk = f.read(read_size)
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@app.get("/api/kindle/prepare")
async def api_kindle_prepare(path: str = Query(...)):
    global _LAST_KINDLE_PRUNE_TS
    rel_key, abs_path, _mdir = await asyncio.to_thread(
        resolve_existing_media_file, path, allowed_exts=set(KINDLE_EXTENSIONS)
    )
    if abs_path is None:
        raise HTTPException(status_code=404, detail="目标文件不存在")

    try:
        meta = await asyncio.wait_for(
            asyncio.to_thread(prepare_kindle_book, abs_path, C.KINDLE_CACHE_DIR, rel_key),
            timeout=45.0,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="Kindle 电子书解包超时，请稍后重试")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Kindle 电子书解析失败: {exc}")

    try:
        cfg = await asyncio.to_thread(get_config)
        cloud_restricted = bool(cfg.get("cloud_restricted_mode", True))
        if (
            await asyncio.to_thread(
                _find_cached_or_sidecar_cover,
                rel_key,
                abs_path,
                check_sidecar=not cloud_restricted,
            )
            is None
        ):
            img_bytes = await asyncio.to_thread(
                extract_kindle_cover_bytes,
                abs_path,
                C.KINDLE_CACHE_DIR,
                rel_key,
                _extract_epub_cover_bytes,
            )
            if img_bytes:
                await asyncio.to_thread(_save_cover_cache, rel_key, img_bytes)
        now = time.time()
        if now - _LAST_KINDLE_PRUNE_TS > 600:
            _LAST_KINDLE_PRUNE_TS = now
            await asyncio.to_thread(
                _prune_cache_dir, C.KINDLE_CACHE_DIR, C.KINDLE_CACHE_MAX_BYTES, True
            )
    except Exception:
        pass

    return {
        "status": "ok",
        "kind": meta.get("kind", "epub"),
        "title": meta.get("title") or abs_path.stem,
        "author": meta.get("author") or "",
    }


@app.get("/api/raw")
async def api_get_raw(request: Request, path: str = Query(...)):
    rel_key, abs_path, _mdir = await asyncio.to_thread(
        resolve_existing_media_file, path, allowed_exts=C.RAW_ALLOWED_EXTENSIONS
    )
    if abs_path is None:
        raise HTTPException(status_code=404, detail="目标文件不存在")

    if abs_path.suffix.lower() in KINDLE_EXTENSIONS:
        try:
            meta = await asyncio.wait_for(
                asyncio.to_thread(prepare_kindle_book, abs_path, C.KINDLE_CACHE_DIR, rel_key),
                timeout=45.0,
            )
            if meta.get("kind") in ("epub", "pdf"):
                abs_path = Path(meta["artifact_path"])
            else:
                raise HTTPException(status_code=415, detail="该 Kindle 文件为纯文本模式，请使用文本接口阅读")
        except HTTPException:
            raise
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Kindle 文件转换失败: {exc}")

    file_size = abs_path.stat().st_size
    media_type = _guess_mime_type(abs_path)
    encoded_filename = quote(abs_path.name)

    range_header = request.headers.get("range") or request.headers.get("Range")
    common_headers = {
        "Accept-Ranges": "bytes",
        "Content-Disposition": f"inline; filename*=UTF-8''{encoded_filename}",
    }

    if range_header:
        m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
        if m:
            start_str, end_str = m.group(1), m.group(2)
            if start_str == "" and end_str != "":
                suffix_len = int(end_str)
                start = max(0, file_size - suffix_len)
                end = file_size - 1
            else:
                start = int(start_str) if start_str else 0
                end = int(end_str) if end_str else file_size - 1

            if start >= file_size or start < 0:
                return Response(
                    status_code=416,
                    headers={"Content-Range": f"bytes */{file_size}", **common_headers},
                )

            end = min(end, file_size - 1)
            content_length = end - start + 1
            headers = {
                **common_headers,
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Content-Length": str(content_length),
            }
            return StreamingResponse(
                _stream_file_range(abs_path, start, end, 65536),
                status_code=206,
                media_type=media_type,
                headers=headers,
            )

    if file_size == 0:
        return Response(content=b"", status_code=200, media_type=media_type, headers=common_headers)

    headers = {
        **common_headers,
        "Content-Length": str(file_size),
    }
    return StreamingResponse(
        _stream_file_range(abs_path, 0, file_size - 1, 65536),
        status_code=200,
        media_type=media_type,
        headers=headers,
    )


# ==============================================================================
# 静态文件服务与首页入口
# ==============================================================================
@app.get("/")
async def serve_index():
    index_file = C.STATIC_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file), media_type="text/html; charset=utf-8")
    return JSONResponse(
        {
            "app": "R-Book",
            "status": "running",
            "message": "Backend API ready on port 8001.",
        }
    )


# ==============================================================================
# CHM「原版网页模式」
# ==============================================================================
CHM_VIEW_PREFIX = "/api/chm/view/"


def _chm_token_encode(rel_key: str) -> str:
    return base64.urlsafe_b64encode(rel_key.encode("utf-8")).decode("ascii").rstrip("=")


def _chm_token_decode(token: str) -> str:
    pad = "=" * (-len(token) % 4)
    return base64.urlsafe_b64decode((token + pad).encode("ascii")).decode("utf-8")


def _resolve_chm_abs_path(path_param: str) -> Tuple[str, Path]:
    rel_key, abs_path, _mdir = resolve_existing_media_file(path_param, allowed_exts={".chm"})
    if abs_path is None:
        raise HTTPException(status_code=404, detail="目标 CHM 文件不存在")
    return rel_key, abs_path


@app.get("/api/chm/info")
async def api_chm_info(path: str = Query(...)):
    rel_key, abs_path = await asyncio.to_thread(_resolve_chm_abs_path, path)
    try:
        info = await asyncio.wait_for(asyncio.to_thread(chm_web_info, str(abs_path)), timeout=60.0)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="打开 CHM 超时（云盘文件较大时请稍后重试）")
    if not info or not info.get("home"):
        raise HTTPException(status_code=422, detail="该 CHM 未找到可浏览的网页首页")

    is_garbage_toc = bool(info.get("is_garbage_toc"))
    html_count = int(info.get("html_count") or 0)
    toc_count = int(info.get("toc_count") or 0)

    chapter_map: Dict[str, int] = {}
    try:
        cached_book = None
        with TEXT_LRU_LOCK:
            cached_book = TEXT_BOOK_LRU.get((str(abs_path), abs_path.stat().st_mtime))
        if cached_book is not None:
            for ch in cached_book.get("chapters", []):
                src = ch.get("src")
                if src and src not in chapter_map:
                    chapter_map[src] = int(ch.get("index", 0))
        elif not is_garbage_toc:
            book_data = await asyncio.wait_for(
                asyncio.to_thread(_parse_and_cache_text_book, abs_path), timeout=3.0
            )
            for ch in book_data.get("chapters", []):
                src = ch.get("src")
                if src and src not in chapter_map:
                    chapter_map[src] = int(ch.get("index", 0))
    except Exception:
        pass

    covered = max(len(chapter_map), toc_count)
    recommend_web = (html_count >= 4 and covered < html_count * 0.7) or is_garbage_toc

    token = _chm_token_encode(rel_key)
    return {
        "rel_key": rel_key,
        "base": CHM_VIEW_PREFIX + token,
        "home": info["home"],
        "toc": info.get("toc", []),
        "html_count": html_count,
        "image_count": int(info.get("image_count") or 0),
        "chapter_map": chapter_map,
        "recommend_web": recommend_web,
    }


@app.get("/api/chm/view/{token}/{inner:path}")
async def api_chm_view(request: Request, token: str, inner: str = ""):
    try:
        rel_key = _chm_token_decode(token)
    except Exception:
        raise HTTPException(status_code=400, detail="无效的 CHM 令牌")
    _rk, abs_path = await asyncio.to_thread(_resolve_chm_abs_path, rel_key)

    inner_ref = "/" + inner.lstrip("/")
    try:
        raw_path = request.scope.get("raw_path") or b""
        raw_str = raw_path.decode("latin-1")
        marker = CHM_VIEW_PREFIX + token + "/"
        pos = raw_str.find(marker)
        if pos >= 0:
            raw_inner = raw_str[pos + len(marker) :].split("?", 1)[0]
            if "%" in raw_inner:
                try:
                    inner_ref = "/" + unquote(raw_inner, encoding="utf-8", errors="strict").lstrip("/")
                except Exception:
                    inner_ref = "/" + raw_inner.lstrip("/")
    except Exception:
        pass

    base_prefix = CHM_VIEW_PREFIX + token
    try:
        result = await asyncio.wait_for(
            asyncio.to_thread(chm_read_member, str(abs_path), inner_ref, base_prefix), timeout=60.0
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="读取 CHM 页面超时")
    if result is None:
        safe_ref = html.escape(inner_ref)
        return Response(
            content=(
                "<html><head><meta charset='utf-8'></head>"
                "<body style='font-family:sans-serif;padding:2em;color:#888'>"
                f"CHM 内未找到页面：{safe_ref}</body></html>"
            ).encode("utf-8"),
            status_code=404,
            media_type="text/html; charset=utf-8",
        )
    body, ctype = result
    return Response(content=body, media_type=ctype, headers={"Cache-Control": "private, max-age=3600"})


@app.get("/favicon.ico", include_in_schema=False)
def serve_favicon():
    ico_file = C.STATIC_DIR / "img" / "favicon.ico"
    if ico_file.exists() and ico_file.is_file():
        return FileResponse(str(ico_file), media_type="image/x-icon")
    return Response(status_code=404)


@app.get("/apple-touch-icon.png", include_in_schema=False)
@app.get("/apple-touch-icon-precomposed.png", include_in_schema=False)
def serve_apple_touch_icon():
    icon_file = C.STATIC_DIR / "img" / "apple-touch-icon.png"
    if icon_file.exists() and icon_file.is_file():
        return FileResponse(str(icon_file), media_type="image/png")
    return Response(status_code=404)


app.mount("/static", StaticFiles(directory=str(C.STATIC_DIR)), name="static")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=8001, reload=False)
