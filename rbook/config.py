import copy
import threading
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import rbook.constants as C
from rbook.security import validate_peer_sync_url
from rbook.storage import (
    _atomic_write_json,
    _is_dir_accessible,
    _is_dir_writable,
    _safe_read_json,
)

CONFIG_LOCK = threading.RLock()
_CONFIG_CACHE: Optional[Dict[str, Any]] = None


def reset_config_cache() -> None:
    global _CONFIG_CACHE
    with CONFIG_LOCK:
        _CONFIG_CACHE = None


def init_config() -> Dict[str, Any]:
    """
    启动时（或首次懒加载）读取并校验配置，存入内存缓存。
    注意：当已配置的 media_dirs / notes_dir 暂时不可达（例如 Rclone 挂载暂未就绪）时，
    仅在运行时平滑回退并记录警告，绝不永久覆写磁盘上的 config.json！
    """
    global _CONFIG_CACHE
    with CONFIG_LOCK:
        config_existed = C.CONFIG_FILE.exists()
        raw, read_ok = _safe_read_json(C.CONFIG_FILE, {})
        if not isinstance(raw, dict):
            raw = {}

        sample_dir_str = str(C.SAMPLE_DIR.resolve())
        default_notes_str = str(C.DEFAULT_NOTES_DIR.resolve())
        should_persist = False

        raw_dirs = raw.get("media_dirs", [])
        if not isinstance(raw_dirs, list):
            raw_dirs = []

        configured_dirs: List[str] = []
        for d in raw_dirs:
            if not isinstance(d, str) or not d.strip():
                continue
            d_clean = d.strip()
            try:
                p_obj = Path(d_clean)
                # 跨账号迁移 sample_docs 时平滑替换为当前程序下的 sample_docs
                if p_obj.name == "sample_docs" and str(p_obj.resolve()) != sample_dir_str:
                    target = sample_dir_str
                    should_persist = True
                elif p_obj.exists():
                    target = str(p_obj.resolve())
                else:
                    target = d_clean
                    C.logger.warning("Configured media_dir currently unavailable (kept in config): %s", d_clean)
            except Exception:
                target = d_clean
            if target not in configured_dirs:
                configured_dirs.append(target)

        if not configured_dirs:
            if not config_existed or (read_ok and not raw_dirs):
                if _is_dir_accessible(C.DEFAULT_GDRIVE_DOC_PATH):
                    configured_dirs = [str(Path(C.DEFAULT_GDRIVE_DOC_PATH).resolve())]
                else:
                    configured_dirs = [sample_dir_str]
                should_persist = True
            else:
                configured_dirs = [sample_dir_str]

        cloud_restricted_mode = raw.get("cloud_restricted_mode")
        if not isinstance(cloud_restricted_mode, bool):
            cloud_restricted_mode = True
            if not config_existed:
                should_persist = True

        peer_sync_url = raw.get("peer_sync_url")
        if not isinstance(peer_sync_url, str):
            peer_sync_url = ""
        else:
            peer_sync_url = peer_sync_url.strip().rstrip("/")

        raw_notes_dir = raw.get("notes_dir")
        persisted_notes_dir = default_notes_str
        runtime_notes_dir = default_notes_str
        if isinstance(raw_notes_dir, str) and raw_notes_dir.strip():
            cand_notes = raw_notes_dir.strip()
            persisted_notes_dir = cand_notes
            ok_w, resolved_w = _is_dir_writable(cand_notes, create_if_missing=True)
            if ok_w:
                persisted_notes_dir = resolved_w
                runtime_notes_dir = resolved_w
            else:
                C.logger.warning(
                    "Configured notes_dir '%s' not writable (%s); falling back to default at runtime",
                    cand_notes,
                    resolved_w,
                )
                C.DEFAULT_NOTES_DIR.mkdir(parents=True, exist_ok=True)
                runtime_notes_dir = default_notes_str
        else:
            C.DEFAULT_NOTES_DIR.mkdir(parents=True, exist_ok=True)
            if not config_existed:
                should_persist = True

        if (not config_existed or should_persist) and read_ok:
            persisted = {
                "media_dirs": configured_dirs,
                "cloud_restricted_mode": cloud_restricted_mode,
                "peer_sync_url": peer_sync_url,
                "notes_dir": persisted_notes_dir,
            }
            _atomic_write_json(C.CONFIG_FILE, persisted, mode=0o640)

        cfg = {
            "media_dirs": configured_dirs,
            "cloud_restricted_mode": cloud_restricted_mode,
            "peer_sync_url": peer_sync_url,
            "notes_dir": runtime_notes_dir,
            "default_notes_dir": default_notes_str,
        }
        _CONFIG_CACHE = cfg
        return copy.deepcopy(cfg)


def get_config() -> Dict[str, Any]:
    """O(1) 内存读取当前配置，避免高频请求反复读写磁盘或探测 FUSE。"""
    with CONFIG_LOCK:
        if _CONFIG_CACHE is None:
            return init_config()
        return copy.deepcopy(_CONFIG_CACHE)


def load_and_heal_config() -> Dict[str, Any]:
    """向后兼容别名：返回内存缓存的配置。"""
    return get_config()


def get_effective_media_dirs() -> List[Path]:
    """返回当前实际可访问的媒体根目录列表（全部不可达时回退到 sample_docs）。"""
    cfg = get_config()
    dirs: List[Path] = []
    for d in cfg.get("media_dirs", []):
        if _is_dir_accessible(d):
            resolved = Path(d).resolve()
            if resolved not in dirs:
                dirs.append(resolved)
    if not dirs:
        sample_resolved = C.SAMPLE_DIR.resolve()
        if _is_dir_accessible(str(sample_resolved)):
            dirs.append(sample_resolved)
    return dirs


def save_config(
    new_config: Dict[str, Any],
    migrate_fn: Optional[Callable[[Path, Path], int]] = None,
) -> Tuple[Dict[str, Any], bool, int]:
    """
    保存配置，返回 (updated_config, media_changed, migrated_note_files)。
    若新配置的 notes_dir 或 peer_sync_url 无效则抛出 ValueError。
    锁顺序安全：notes 迁移逻辑在释放 CONFIG_LOCK 之后执行，彻底杜绝 AB-BA 死锁。
    """
    global _CONFIG_CACHE
    migrate_pair: Optional[Tuple[Path, Path]] = None

    with CONFIG_LOCK:
        current = get_config()
        old_media_dirs = list(current.get("media_dirs", []))
        old_cloud_mode = bool(current.get("cloud_restricted_mode", True))
        old_notes_dir = str(current.get("notes_dir") or str(C.DEFAULT_NOTES_DIR.resolve()))
        default_notes_str = str(C.DEFAULT_NOTES_DIR.resolve())

        if "media_dirs" in new_config and isinstance(new_config["media_dirs"], list):
            valid_dirs: List[str] = []
            for d in new_config["media_dirs"]:
                if isinstance(d, str) and d.strip():
                    d_str = d.strip()
                    if _is_dir_accessible(d_str):
                        resolved = str(Path(d_str).resolve())
                        if resolved not in valid_dirs:
                            valid_dirs.append(resolved)
                    elif d_str in old_media_dirs:
                        # 原有目录若暂时离线但用户未点移除，予以保留
                        if d_str not in valid_dirs:
                            valid_dirs.append(d_str)
            if not valid_dirs:
                valid_dirs = [str(C.SAMPLE_DIR.resolve())]
            current["media_dirs"] = valid_dirs

        if "cloud_restricted_mode" in new_config and isinstance(
            new_config["cloud_restricted_mode"], bool
        ):
            current["cloud_restricted_mode"] = new_config["cloud_restricted_mode"]

        if "peer_sync_url" in new_config and isinstance(new_config["peer_sync_url"], str):
            current["peer_sync_url"] = validate_peer_sync_url(new_config["peer_sync_url"])

        if "notes_dir" in new_config and isinstance(new_config["notes_dir"], str):
            req_notes = new_config["notes_dir"].strip()
            target_notes = req_notes if req_notes else default_notes_str
            ok_w, res_or_err = _is_dir_writable(target_notes, create_if_missing=True)
            if not ok_w:
                raise ValueError(f"笔记存放目录无效或不可写：{res_or_err}")
            current["notes_dir"] = res_or_err

        new_notes_dir = current["notes_dir"]
        if new_notes_dir != old_notes_dir and bool(new_config.get("migrate_notes", False)):
            migrate_pair = (Path(old_notes_dir), Path(new_notes_dir))

        persisted = {
            "media_dirs": current["media_dirs"],
            "cloud_restricted_mode": current["cloud_restricted_mode"],
            "peer_sync_url": current["peer_sync_url"],
            "notes_dir": current["notes_dir"],
        }
        if not _atomic_write_json(C.CONFIG_FILE, persisted, mode=0o640):
            raise RuntimeError("保存配置文件失败，请检查磁盘空间与写入权限")

        current["default_notes_dir"] = default_notes_str
        _CONFIG_CACHE = copy.deepcopy(current)

        media_changed = (
            current["media_dirs"] != old_media_dirs
            or bool(current["cloud_restricted_mode"]) != old_cloud_mode
        )
        updated_copy = copy.deepcopy(current)

    migrated_count = 0
    if migrate_pair is not None and migrate_fn is not None:
        migrated_count = migrate_fn(migrate_pair[0], migrate_pair[1])

    return (updated_copy, media_changed, migrated_count)
