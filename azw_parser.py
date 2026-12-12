"""
Kindle 格式（AZW3 / AZW / MOBI）按需解包与本地缓存模块

- AZW3 / 双格式 MOBI：通过纯 Python mobi (KindleUnpack) 无损提取原生 EPUB 并缓存至 data/kindle_cache/，
  前端直接复用 epub.js 渲染（完整保留目录、样式、插图、书签与 OLED 主题）。
- 老式 AZW / MOBI7：提取 mobi7/book.html，清洗 HTML 并按章节切分，复用纯文本阅读器接口。
- Print Replica AZW4：提取 PDF 并缓存至 data/kindle_cache/，复用 PDF.js 阅读器。
"""

from __future__ import annotations

import hashlib
import html as html_lib
import json
import os
import posixpath
import re
import shutil
import threading
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import unquote

import mobi

KINDLE_EXTENSIONS = {".azw3", ".azw", ".mobi"}
CACHE_VERSION = 2

_LOCKS_GUARD = threading.Lock()
_BOOK_LOCKS: Dict[str, threading.Lock] = {}

_RE_SCRIPT_STYLE = re.compile(r"<(script|style|head)[^>]*>.*?</\1>", re.I | re.S)
_RE_BLOCK_BREAK = re.compile(r"</?(?:p|div|br|h[1-6]|li|tr|blockquote|hr|mbp:pagebreak)[^>]*>", re.I)
_RE_TAG = re.compile(r"<[^>]+>")
_RE_PAGEBREAK = re.compile(r"<mbp:pagebreak\b[^>]*/?>", re.I)
_RE_CHAPTER_TITLE = re.compile(
    r"^\s*(?:第[0-9零一二三四五六七八九十百千万两]+[章节回卷部集篇]|Chapter\s+\d+|CHAPTER\s+\d+|序章|楔子|尾声|后记|番外)[^\n]{0,40}$"
)
_RE_HAS_VIEWPORT = re.compile(r'<meta\b[^>]*\bname\s*=\s*["\']viewport["\']', re.I)
_RE_HEAD_CLOSE = re.compile(r"</head>", re.I)
_RE_RESOLUTION = re.compile(r"^\s*(\d+)\s*[x×,]\s*(\d+)\s*$", re.I)
_RE_VIEWPORT_DIM = re.compile(r"width\s*=\s*(\d+).*?height\s*=\s*(\d+)", re.I | re.S)
_RE_CSS_PX = {
    k: re.compile(rf"\b{k}\s*:\s*(\d+)px", re.I)
    for k in ("width", "height", "margin-left", "margin-right", "margin-top", "margin-bottom")
}
_STORE_MEDIA_EXTS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif",
    ".woff", ".woff2", ".mp3", ".mp4", ".m4a", ".ogg",
}


def _get_lock(key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _BOOK_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _BOOK_LOCKS[key] = lock
        return lock


def _cache_id(abs_path: Path, rel_key: str = "") -> str:
    seed = rel_key or str(abs_path)
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _atomic_copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f"{dst.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        shutil.copyfile(str(src), str(tmp))
        os.replace(tmp, dst)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _parse_opf_metadata(temp_root: Path) -> Tuple[Optional[str], Optional[str], Optional[Path]]:
    """从解包目录中的 content.opf 提取书名、作者与封面图片路径（若有）。"""
    for opf in temp_root.rglob("*.opf"):
        try:
            tree = ET.parse(str(opf))
            root = tree.getroot()
        except Exception:
            continue
        title = None
        author = None
        cover_id = None
        href_map: Dict[str, str] = {}
        cover_href = None

        for elem in root.iter():
            tag = elem.tag.split("}")[-1].lower()
            if tag == "title" and not title and elem.text:
                title = elem.text.strip()
            elif tag == "creator" and not author and elem.text:
                author = elem.text.strip()
            elif tag == "meta" and (elem.attrib.get("name") or "").lower() == "cover":
                cover_id = elem.attrib.get("content")
            elif tag == "item":
                iid = elem.attrib.get("id", "")
                href = elem.attrib.get("href", "")
                props = elem.attrib.get("properties", "")
                if iid and href:
                    href_map[iid] = href
                if "cover-image" in props and href:
                    cover_href = href

        if not cover_href and cover_id and cover_id in href_map:
            cover_href = href_map[cover_id]

        cover_path = None
        if cover_href:
            cand = (opf.parent / cover_href).resolve()
            if cand.exists() and cand.is_file():
                cover_path = cand
        return title, author, cover_path
    return None, None, None


def _html_fragment_to_text(frag: str) -> str:
    cleaned = _RE_SCRIPT_STYLE.sub("", frag)
    cleaned = _RE_BLOCK_BREAK.sub("\n", cleaned)
    cleaned = _RE_TAG.sub("", cleaned)
    cleaned = html_lib.unescape(cleaned)
    lines = [line.strip() for line in cleaned.splitlines()]
    out_lines: List[str] = []
    blank = False
    for line in lines:
        if not line:
            if not blank and out_lines:
                out_lines.append("")
            blank = True
        else:
            out_lines.append(line)
            blank = False
    return "\n".join(out_lines).strip()


def _split_mobi7_html_to_chapters(raw_html: str, fallback_title: str) -> List[Dict[str, Any]]:
    # 1) 优先按 <mbp:pagebreak> 切分，但合并过短的碎片页
    raw_parts = _RE_PAGEBREAK.split(raw_html)
    sections = [p for p in (_html_fragment_to_text(part) for part in raw_parts) if p]

    if len(sections) > 1:
        merged: List[str] = []
        buf = ""
        for sec in sections:
            if len(buf) < 400:
                buf = f"{buf}\n\n{sec}".strip() if buf else sec
            else:
                merged.append(buf)
                buf = sec
        if buf:
            merged.append(buf)

        if len(merged) > 1:
            chapters: List[Dict[str, Any]] = []
            for idx, body in enumerate(merged):
                first_line = body.split("\n", 1)[0].strip()
                ch_title = first_line[:40] if len(first_line) <= 42 else f"第 {idx + 1} 节"
                chapters.append({"index": idx, "title": ch_title, "content": body})
            return chapters

    # 2) 回退：合并为全文后按中文章节标题或固定字数切片
    full_text = "\n\n".join(sections) if sections else _html_fragment_to_text(raw_html)
    if not full_text:
        return [{"index": 0, "title": fallback_title, "content": "（文档无可读文本内容）"}]

    lines = full_text.split("\n")
    chapters = []
    cur_title = fallback_title
    cur_lines: List[str] = []
    for line in lines:
        if _RE_CHAPTER_TITLE.match(line) and len("\n".join(cur_lines)) >= 200:
            chapters.append({"index": len(chapters), "title": cur_title, "content": "\n".join(cur_lines).strip()})
            cur_title = line.strip()
            cur_lines = [line]
        else:
            cur_lines.append(line)
    if cur_lines:
        chapters.append({"index": len(chapters), "title": cur_title, "content": "\n".join(cur_lines).strip()})

    # 3) 若未匹配到章节标题且篇幅较长，按约 6000 字切章以保证阅读流畅度
    if len(chapters) == 1 and len(chapters[0]["content"]) > 9000:
        text = chapters[0]["content"]
        chunked: List[Dict[str, Any]] = []
        pos = 0
        while pos < len(text):
            end = min(len(text), pos + 6000)
            if end < len(text):
                nl = text.rfind("\n", pos + 3000, end)
                if nl > pos:
                    end = nl + 1
            chunk = text[pos:end].strip()
            if chunk:
                chunked.append({"index": len(chunked), "title": f"第 {len(chunked) + 1} 节", "content": chunk})
            pos = end
        return chunked

    return chapters


def _parse_fixed_layout_opf(opf_bytes: bytes, opf_dir: str) -> Tuple[bool, Optional[Tuple[int, int]], set[str]]:
    """解析 OPF 判断是否为固定版式，并返回 (is_fixed_layout, (width, height), spine_zip_paths)。"""
    try:
        root = ET.fromstring(opf_bytes)
    except Exception:
        return False, None, set()

    is_fixed = False
    viewport: Optional[Tuple[int, int]] = None
    id_to_href: Dict[str, str] = {}
    spine_paths: set[str] = set()

    for elem in root.iter():
        tag = elem.tag.split("}")[-1].lower()
        if tag == "meta":
            name = (elem.attrib.get("name") or "").strip().lower()
            prop = (elem.attrib.get("property") or "").strip().lower()
            content = (elem.attrib.get("content") or "").strip()
            text = (elem.text or "").strip()
            if prop == "rendition:layout" and text.lower() == "pre-paginated":
                is_fixed = True
            elif name == "fixed-layout" and content.lower() == "true":
                is_fixed = True
            elif name == "original-resolution" and viewport is None:
                m = _RE_RESOLUTION.match(content)
                if m:
                    w, h = int(m.group(1)), int(m.group(2))
                    if w > 0 and h > 0:
                        viewport = (w, h)
            elif prop == "rendition:viewport" and viewport is None:
                m = _RE_VIEWPORT_DIM.search(text or content)
                if m:
                    w, h = int(m.group(1)), int(m.group(2))
                    if w > 0 and h > 0:
                        viewport = (w, h)
        elif tag == "item":
            iid = elem.attrib.get("id", "")
            href = unquote(elem.attrib.get("href", ""))
            mtype = (elem.attrib.get("media-type") or "").lower()
            if iid and href and ("html" in mtype or href.lower().endswith((".xhtml", ".html", ".htm"))):
                joined = posixpath.normpath(posixpath.join(opf_dir, href)) if opf_dir else posixpath.normpath(href)
                id_to_href[iid] = joined
        elif tag == "itemref":
            idref = elem.attrib.get("idref", "")
            if idref and idref in id_to_href:
                spine_paths.add(id_to_href[idref])

    return is_fixed, viewport, spine_paths


def _infer_viewport_from_html(html_text: str) -> Optional[Tuple[int, int]]:
    """当 OPF 缺少 original-resolution 时，从首张图片内联样式尺寸与外边距推断画布分辨率。"""
    vals: Dict[str, int] = {}
    for k, pat in _RE_CSS_PX.items():
        m = pat.search(html_text)
        if m:
            vals[k] = int(m.group(1))
    w = vals.get("width", 0) + vals.get("margin-left", 0) + vals.get("margin-right", 0)
    h = vals.get("height", 0) + vals.get("margin-top", 0) + vals.get("margin-bottom", 0)
    if w > 0 and h > 0:
        return (w, h)
    return None


def _patch_fixed_layout_epub(src_epub: Path, dst_epub: Path) -> bool:
    """
    为 KindleUnpack 产出的固定版式 EPUB 补齐 <meta name="viewport"> 与基础零边距重置，
    解决 epub.js Contents.fit() 因缺失 viewport 计算出 scale(NaN) 导致漫画被放大裁切的问题。
    """
    with zipfile.ZipFile(src_epub, "r") as z_in:
        names = z_in.namelist()
        opf_name = next((n for n in names if n.lower().endswith(".opf")), None)
        if not opf_name:
            return False
        opf_dir = posixpath.dirname(opf_name)
        is_fixed, viewport, spine_paths = _parse_fixed_layout_opf(z_in.read(opf_name), opf_dir)
        if not is_fixed or not spine_paths:
            return False

        target_names = [n for n in names if n in spine_paths]
        if not target_names:
            return False

        if viewport is None:
            for cand in target_names[:3]:
                sample = z_in.read(cand).decode("utf-8", errors="replace")
                viewport = _infer_viewport_from_html(sample)
                if viewport is not None:
                    break
        if viewport is None:
            return False

        needs_patch = False
        for cand in target_names[:5]:
            sample = z_in.read(cand).decode("utf-8", errors="replace")
            if not _RE_HAS_VIEWPORT.search(sample) and _RE_HEAD_CLOSE.search(sample):
                needs_patch = True
                break
        if not needs_patch:
            return False

        inject_snippet = (
            f'<meta name="viewport" content="width={viewport[0]}, height={viewport[1]}"/>'
            '<style id="rbook-fxl-reset">html,body{margin:0;padding:0;}</style></head>'
        )

        dst_epub.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst_epub.with_name(f"{dst_epub.name}.tmp.{os.getpid()}.{threading.get_ident()}")
        try:
            with zipfile.ZipFile(tmp, "w") as z_out:
                if "mimetype" in names:
                    m_info = z_in.getinfo("mimetype")
                    out_info = zipfile.ZipInfo("mimetype", date_time=m_info.date_time)
                    z_out.writestr(out_info, z_in.read("mimetype"), compress_type=zipfile.ZIP_STORED)

                for info in z_in.infolist():
                    if info.filename == "mimetype":
                        continue
                    data = z_in.read(info.filename)
                    out_info = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                    out_info.external_attr = info.external_attr
                    ext_low = posixpath.splitext(info.filename)[1].lower()

                    if info.filename in spine_paths:
                        txt = data.decode("utf-8", errors="replace")
                        if not _RE_HAS_VIEWPORT.search(txt) and _RE_HEAD_CLOSE.search(txt):
                            txt = _RE_HEAD_CLOSE.sub(lambda _m: inject_snippet, txt, count=1)
                            data = txt.encode("utf-8")
                        ctype = zipfile.ZIP_DEFLATED
                    elif ext_low in _STORE_MEDIA_EXTS or info.compress_type == zipfile.ZIP_STORED:
                        ctype = zipfile.ZIP_STORED
                    else:
                        ctype = zipfile.ZIP_DEFLATED

                    z_out.writestr(out_info, data, compress_type=ctype)
            os.replace(tmp, dst_epub)
            return True
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass


def prepare_kindle_book(abs_path: Path, cache_dir: Path, rel_key: str = "") -> Dict[str, Any]:
    """
    按需解包并缓存 AZW3 / AZW / MOBI，返回元数据字典：
    {kind: 'epub'|'pdf'|'text', artifact_path: Path, title: str, author: str, cover_path: Optional[Path]}
    """
    st = abs_path.stat()
    cid = _cache_id(abs_path, rel_key)
    meta_path = cache_dir / f"{cid}.meta.json"
    epub_path = cache_dir / f"{cid}.epub"
    pdf_path = cache_dir / f"{cid}.pdf"
    book_json_path = cache_dir / f"{cid}.book.json"
    cover_cache_path = cache_dir / f"{cid}.cover"

    lock = _get_lock(cid)
    with lock:
        if meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                if meta.get("mtime") == st.st_mtime and meta.get("size") == st.st_size:
                    kind = meta.get("kind")
                    target = (
                        epub_path if kind == "epub"
                        else pdf_path if kind == "pdf"
                        else book_json_path if kind == "text"
                        else None
                    )
                    if target is not None and target.exists():
                        if kind == "epub" and meta.get("cache_ver") != CACHE_VERSION:
                            _patch_fixed_layout_epub(target, target)
                            meta["cache_ver"] = CACHE_VERSION
                            _atomic_write_bytes(meta_path, json.dumps(meta, ensure_ascii=False).encode("utf-8"))
                        return {
                            **meta,
                            "artifact_path": target,
                            "cover_path": cover_cache_path if cover_cache_path.exists() else None,
                        }
            except Exception:
                pass

        tempdir = None
        try:
            try:
                tempdir, extracted_str = mobi.extract(str(abs_path))
            except Exception as exc:
                msg = str(exc)
                if "drm" in msg.lower() or "encrypt" in msg.lower():
                    raise ValueError("该文件受亚马逊 DRM 加密保护，无法直接解析（请先去除 DRM 或转为 EPUB）") from exc
                raise ValueError(f"Kindle 格式解包失败: {msg}") from exc

            extracted = Path(extracted_str)
            temp_root = Path(tempdir)
            opf_title, opf_author, opf_cover = _parse_opf_metadata(temp_root)

            if opf_cover and opf_cover.exists():
                try:
                    _atomic_copy_file(opf_cover, cover_cache_path)
                except Exception:
                    pass

            ext_low = extracted.suffix.lower()
            meta: Dict[str, Any] = {
                "mtime": st.st_mtime,
                "size": st.st_size,
                "cache_ver": CACHE_VERSION,
                "title": opf_title or abs_path.stem,
                "author": opf_author or "Kindle 藏书",
            }

            if ext_low == ".epub":
                if not _patch_fixed_layout_epub(extracted, epub_path):
                    _atomic_copy_file(extracted, epub_path)
                meta["kind"] = "epub"
                artifact = epub_path
            elif ext_low == ".pdf":
                _atomic_copy_file(extracted, pdf_path)
                meta["kind"] = "pdf"
                artifact = pdf_path
            else:
                raw_bytes = extracted.read_bytes()
                try:
                    raw_html = raw_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    raw_html = raw_bytes.decode("gb18030", errors="replace")
                chapters = _split_mobi7_html_to_chapters(raw_html, meta["title"])
                book_payload = {
                    "title": meta["title"],
                    "author": meta["author"],
                    "encoding": "utf-8",
                    "ext": abs_path.suffix.lower().lstrip("."),
                    "chapters": chapters,
                }
                _atomic_write_bytes(book_json_path, json.dumps(book_payload, ensure_ascii=False).encode("utf-8"))
                meta["kind"] = "text"
                artifact = book_json_path

            _atomic_write_bytes(meta_path, json.dumps(meta, ensure_ascii=False).encode("utf-8"))
            return {
                **meta,
                "artifact_path": artifact,
                "cover_path": cover_cache_path if cover_cache_path.exists() else None,
            }
        finally:
            if tempdir:
                shutil.rmtree(tempdir, ignore_errors=True)


def load_kindle_text_book(abs_path: Path, cache_dir: Path, rel_key: str = "") -> Dict[str, Any]:
    meta = prepare_kindle_book(abs_path, cache_dir, rel_key)
    if meta.get("kind") != "text":
        raise ValueError("当前书籍不是纯文本型 Kindle 文档")
    return json.loads(Path(meta["artifact_path"]).read_text(encoding="utf-8"))


def extract_kindle_cover_bytes(
    abs_path: Path, cache_dir: Path, rel_key: str, epub_cover_fn
) -> Optional[bytes]:
    meta = prepare_kindle_book(abs_path, cache_dir, rel_key)
    cover_p = meta.get("cover_path")
    if cover_p and Path(cover_p).exists():
        return Path(cover_p).read_bytes()
    if meta.get("kind") == "epub":
        return epub_cover_fn(Path(meta["artifact_path"]))
    return None
