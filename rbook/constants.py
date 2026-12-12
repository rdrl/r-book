import logging
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
COVERS_DIR = DATA_DIR / "covers"
KINDLE_CACHE_DIR = DATA_DIR / "kindle_cache"
DEFAULT_NOTES_DIR = BASE_DIR / "notes"
STATIC_DIR = BASE_DIR / "static"
SAMPLE_DIR = BASE_DIR / "sample_docs"

CONFIG_FILE = DATA_DIR / "config.json"
STATE_FILE = DATA_DIR / "reading_state.json"
LIBRARY_CACHE_FILE = DATA_DIR / "library_cache.json"
DB_FILE = DATA_DIR / "rbook.db"

SUPPORTED_EXTENSIONS = {".pdf", ".epub", ".md", ".txt", ".umd", ".chm", ".azw3", ".azw", ".mobi"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"}
RAW_ALLOWED_EXTENSIONS = SUPPORTED_EXTENSIONS | IMAGE_EXTENSIONS
BOOK_CATEGORY_EXTS = ("epub", "umd", "txt", "chm", "azw3", "azw", "mobi")

VIRTUAL_SYSTEM_DIRS = {"/proc", "/sys", "/dev", "/run", "/snap", "/lost+found"}
DEFAULT_GDRIVE_DOC_PATH = "/srv/oc/gdrive/documents"
RCLONE_MOUNT_DIR = os.environ.get("RBOOK_RCLONE_MOUNT_DIR", "/srv/oc/gdrive").rstrip("/") or "/srv/oc/gdrive"
RCLONE_RC_URL = os.environ.get("RBOOK_RCLONE_RC_URL", "http://127.0.0.1:5572").rstrip("/")

ANNOTATION_COLORS = ("red", "yellow", "green", "blue", "purple", "underline")
ANNOTATION_COLOR_LABELS = {
    "red": "粉红标记",
    "yellow": "黄色标记",
    "green": "绿色标记",
    "blue": "蓝色标记",
    "purple": "紫色标记",
    "underline": "红色下划线",
}

MAX_COVER_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MB
COVERS_CACHE_MAX_BYTES = 512 * 1024 * 1024  # 512 MB
KINDLE_CACHE_MAX_BYTES = 512 * 1024 * 1024  # 512 MB
TEXT_BOOK_LRU_MAX = 5


def setup_logging() -> logging.Logger:
    log = logging.getLogger("rbook")
    if not log.handlers:
        handler = logging.StreamHandler()
        formatter = logging.Formatter("[%(asctime)s] %(levelname)s %(name)s: %(message)s")
        handler.setFormatter(formatter)
        log.addHandler(handler)
    log.setLevel(logging.INFO)
    log.propagate = False
    return log


logger = setup_logging()
