import hashlib
import re
from pathlib import Path, PurePosixPath
from typing import Optional, Set, Tuple
from urllib.parse import unquote

from rbook.config import get_effective_media_dirs

_DIR_PREFIX_RE = re.compile(r"^@([0-9a-f]{6})/(.+)$")


def dir_hash6(mdir: Path) -> str:
    return hashlib.md5(str(mdir.resolve()).encode("utf-8", errors="ignore")).hexdigest()[:6]


def _has_unsafe_segments(rel_str: str) -> bool:
    if not rel_str or "\x00" in rel_str:
        return True
    parts = PurePosixPath(rel_str.replace("\\", "/")).parts
    return any(p in ("..", "") for p in parts)


def _match_file_under_dir(
    mdir: Path,
    rel_clean: str,
    allowed_exts: Optional[Set[str]],
) -> Optional[Tuple[str, Path, Path]]:
    try:
        resolved_cand = (mdir / rel_clean).resolve()
        rel = resolved_cand.relative_to(mdir)
        if not resolved_cand.exists() or not resolved_cand.is_file():
            return None
        if allowed_exts is not None and resolved_cand.suffix.lower() not in allowed_exts:
            return None
        return (rel.as_posix(), resolved_cand, mdir)
    except Exception:
        return None


def resolve_existing_media_file(
    path_param: str,
    allowed_exts: Optional[Set[str]] = None,
) -> Tuple[str, Optional[Path], Optional[Path]]:
    """
    严格解析并校验媒体文件真实路径，彻底阻断路径穿越与符号链接逃逸。
    当且仅当文件真实存在于已授权 media_dirs 边界内且满足扩展名限制时返回 (rel_key, abs_path, media_dir)；
    否则一律返回 ("", None, None)，绝不回退拼接未验证的相对路径！
    """
    if not path_param or not isinstance(path_param, str) or "\x00" in path_param:
        return ("", None, None)

    cleaned = unquote(path_param).strip()
    if not cleaned or "\x00" in cleaned:
        return ("", None, None)

    media_dirs = get_effective_media_dirs()
    if not media_dirs:
        return ("", None, None)

    # 1. 支持传入绝对路径（仅限位于授权 media_dirs 内）
    try:
        cand = Path(cleaned)
        if cand.is_absolute():
            resolved_cand = cand.resolve()
            if resolved_cand.exists() and resolved_cand.is_file():
                if allowed_exts is None or resolved_cand.suffix.lower() in allowed_exts:
                    for mdir in media_dirs:
                        try:
                            rel = resolved_cand.relative_to(mdir)
                            return (rel.as_posix(), resolved_cand, mdir)
                        except ValueError:
                            continue
            return ("", None, None)
    except Exception:
        return ("", None, None)

    # 2. 作为相对路径 rel_key 解析
    rel_clean = cleaned.lstrip("/").replace("\\", "/")

    # 2a. 多媒体目录同名冲突消歧前缀：@<6位目录hash>/<rel_path>
    m_pref = _DIR_PREFIX_RE.match(rel_clean)
    if m_pref:
        target_hash, sub_rel = m_pref.group(1), m_pref.group(2).lstrip("/")
        if _has_unsafe_segments(sub_rel):
            return ("", None, None)
        for mdir in media_dirs:
            if dir_hash6(mdir) == target_hash:
                matched = _match_file_under_dir(mdir, sub_rel, allowed_exts)
                if matched is not None:
                    rel_posix, abs_p, matched_mdir = matched
                    return (f"@{target_hash}/{rel_posix}", abs_p, matched_mdir)
        return ("", None, None)

    if _has_unsafe_segments(rel_clean):
        return ("", None, None)

    for mdir in media_dirs:
        matched = _match_file_under_dir(mdir, rel_clean, allowed_exts)
        if matched is not None:
            return matched

    return ("", None, None)


def normalize_rel_key(path_param: str) -> Tuple[str, Optional[Path]]:
    """
    用于状态/书签/笔记/封面缓存等元数据键的标准化：
    先尝试匹配磁盘真实媒体文件；若文件当前不在磁盘上（例如同步记录或目录暂未挂载），
    仅做安全段清洗并返回 (safe_rel_key, None)，abs_path 严格为 None。
    """
    if not path_param or not isinstance(path_param, str) or "\x00" in path_param:
        return ("", None)

    rel_key, abs_p, _mdir = resolve_existing_media_file(path_param, allowed_exts=None)
    if abs_p is not None and rel_key:
        return (rel_key, abs_p)

    cleaned = unquote(path_param).strip().replace("\\", "/").lstrip("/")
    if not cleaned:
        return ("", None)

    parts = [p for p in PurePosixPath(cleaned).parts if p not in ("", ".", "..", "/")]
    safe_rel = "/".join(parts)
    return (safe_rel, None)
