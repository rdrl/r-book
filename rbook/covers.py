import hashlib
import re
import threading
import time
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from azw_parser import extract_kindle_cover_bytes
from chm_parser import extract_chm_cover_bytes
import rbook.constants as C
from rbook.config import get_config
from rbook.db import DB_WRITE_LOCK, get_db_conn
from rbook.storage import _atomic_write_bytes, _prune_cache_dir, detect_image_mime

WARMER_LOCK = threading.Lock()
_LAST_COVER_PRUNE_TS = 0.0


def _cover_md5_for_rel_key(rel_key: str) -> str:
    return hashlib.md5(rel_key.encode("utf-8", errors="ignore")).hexdigest()


def _find_cached_or_sidecar_cover(
    rel_key: str,
    abs_path: Optional[Path] = None,
    check_sidecar: bool = False,
) -> Optional[Path]:
    """
    检查本地缓存封面 data/covers/<rel_key_md5>.jpg；
    仅当显式传入 check_sidecar=True（本地磁盘模式）时才探测同级目录同名图片，绝不穿透云盘。
    """
    try:
        md5_key = _cover_md5_for_rel_key(rel_key)
        cached = C.COVERS_DIR / f"{md5_key}.jpg"
        if cached.exists() and cached.is_file() and cached.stat().st_size > 0:
            return cached

        if abs_path is not None:
            abs_md5 = hashlib.md5(str(abs_path).encode("utf-8", errors="ignore")).hexdigest()
            cached_abs = C.COVERS_DIR / f"{abs_md5}.jpg"
            if cached_abs.exists() and cached_abs.is_file() and cached_abs.stat().st_size > 0:
                return cached_abs

            if check_sidecar:
                parent = abs_path.parent
                stem = abs_path.stem
                for ext in (".jpg", ".jpeg", ".png", ".webp"):
                    sidecar = parent / f"{stem}{ext}"
                    if sidecar.exists() and sidecar.is_file():
                        return sidecar
    except Exception as exc:
        C.logger.debug("Cover lookup error for %s: %s", rel_key, exc)
    return None


def build_cover_url(rel_key: str, cover_path: Optional[Path] = None) -> str:
    base = f"/api/cover?path={quote(rel_key)}"
    if cover_path is not None:
        try:
            ver = int(cover_path.stat().st_mtime)
            return f"{base}&v={ver}"
        except Exception:
            pass
    return base


def detect_cover_media_type(cover_file: Path) -> str:
    try:
        with open(cover_file, "rb") as f:
            head = f.read(16)
        detected = detect_image_mime(head)
        if detected:
            return detected
    except Exception:
        pass
    ext = cover_file.suffix.lower()
    if ext == ".png":
        return "image/png"
    if ext == ".webp":
        return "image/webp"
    if ext == ".gif":
        return "image/gif"
    return "image/jpeg"


def _extract_epub_cover_bytes(epub_path: Path) -> Optional[bytes]:
    """从 EPUB (ZIP) 容器中安全提取封面图片字节。"""
    try:
        if not epub_path.exists() or not epub_path.is_file():
            return None
        with zipfile.ZipFile(str(epub_path), "r") as zf:
            namelist = zf.namelist()
            image_exts = (".jpg", ".jpeg", ".png", ".webp")

            cover_candidates = [
                n
                for n in namelist
                if n.lower().endswith(image_exts) and "cover" in Path(n).name.lower()
            ]
            if not cover_candidates:
                opf_files = [n for n in namelist if n.lower().endswith(".opf")]
                for opf_name in opf_files[:2]:
                    try:
                        opf_text = zf.read(opf_name).decode("utf-8", errors="ignore")
                        m = re.search(
                            r'href=["\']([^"\']+\.(?:jpg|jpeg|png|webp))["\']',
                            opf_text,
                            re.IGNORECASE,
                        )
                        if m:
                            href = m.group(1)
                            opf_dir = Path(opf_name).parent.as_posix()
                            joined = f"{opf_dir}/{href}" if opf_dir != "." else href
                            for n in namelist:
                                if n.endswith(href) or n == joined:
                                    cover_candidates.append(n)
                                    break
                    except Exception:
                        pass

            if not cover_candidates:
                all_imgs = [n for n in namelist if n.lower().endswith(image_exts)]
                if all_imgs:
                    cover_candidates.append(all_imgs[0])

            if cover_candidates:
                data = zf.read(cover_candidates[0])
                if data and len(data) > 128:
                    return data
    except Exception as exc:
        C.logger.debug("EPUB cover extraction failed for %s: %s", epub_path, exc)
    return None


def _mark_cover_in_db(rel_key: str) -> None:
    try:
        with DB_WRITE_LOCK:
            conn = get_db_conn()
            with conn:
                conn.execute("UPDATE books SET has_cover = 1 WHERE rel_key = ?", (rel_key,))
    except Exception as exc:
        C.logger.debug("Failed to update has_cover in DB for %s: %s", rel_key, exc)


def _save_cover_cache(rel_key: str, image_bytes: bytes) -> Optional[Path]:
    global _LAST_COVER_PRUNE_TS
    try:
        C.COVERS_DIR.mkdir(parents=True, exist_ok=True)
        md5_key = _cover_md5_for_rel_key(rel_key)
        target_path = C.COVERS_DIR / f"{md5_key}.jpg"
        if not _atomic_write_bytes(target_path, image_bytes, mode=0o644):
            return None
        _mark_cover_in_db(rel_key)
        now = time.time()
        if now - _LAST_COVER_PRUNE_TS > 300:
            _LAST_COVER_PRUNE_TS = now
            _prune_cache_dir(C.COVERS_DIR, C.COVERS_CACHE_MAX_BYTES, group_by_stem_prefix=False)
        return target_path
    except Exception as exc:
        C.logger.warning("Failed to save cover cache for %s: %s", rel_key, exc)
        return None


def _local_cover_warmer_worker(books: List[Dict[str, Any]], scan_state: Dict[str, Any]) -> None:
    """当 cloud_restricted_mode == False 时，后台单实例低优先级提取未缓存的书籍封面。"""
    if not WARMER_LOCK.acquire(blocking=False):
        return
    scan_state["warmer_running"] = True
    try:
        for book in books:
            cfg = get_config()
            if cfg.get("cloud_restricted_mode", True):
                break
            ext_low = (book.get("ext") or "").lower()
            if ext_low not in ("epub", "chm", "azw3", "azw", "mobi"):
                continue
            rel_key = book.get("rel_key", "")
            abs_p = Path(book.get("abs_path", "")) if book.get("abs_path") else None
            if not rel_key or not abs_p:
                continue
            if _find_cached_or_sidecar_cover(rel_key, abs_p, check_sidecar=True) is not None:
                continue
            if ext_low == "epub":
                img_bytes = _extract_epub_cover_bytes(abs_p)
            elif ext_low == "chm":
                img_bytes = extract_chm_cover_bytes(str(abs_p))
            else:
                img_bytes = extract_kindle_cover_bytes(
                    abs_p, C.KINDLE_CACHE_DIR, rel_key, _extract_epub_cover_bytes
                )
            if img_bytes:
                _save_cover_cache(rel_key, img_bytes)
            time.sleep(0.05)
    except Exception as exc:
        C.logger.warning("Local cover warmer error: %s", exc)
    finally:
        scan_state["warmer_running"] = False
        WARMER_LOCK.release()


def start_cover_warmer_if_needed(books: List[Dict[str, Any]], scan_state: Dict[str, Any]) -> None:
    if not books or WARMER_LOCK.locked():
        return
    t = threading.Thread(
        target=_local_cover_warmer_worker,
        args=(books, scan_state),
        daemon=True,
    )
    t.start()
