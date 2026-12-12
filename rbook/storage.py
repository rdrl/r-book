import json
import os
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import rbook.constants as C


def _is_dir_accessible(path_str: str) -> bool:
    if not path_str or not isinstance(path_str, str):
        return False
    try:
        p = Path(path_str)
        if not p.exists() or not p.is_dir():
            return False
        if not os.access(str(p), os.R_OK | os.X_OK):
            return False
        with os.scandir(str(p)) as it:
            next(it, None)
        return True
    except Exception:
        return False


def _is_dir_writable(path_str: str, create_if_missing: bool = False) -> Tuple[bool, str]:
    """验证目标目录是否存在（或可创建）且具备实际写入权限。"""
    if not path_str or not isinstance(path_str, str):
        return (False, "路径不能为空")
    try:
        p = Path(path_str.strip()).expanduser()
        if create_if_missing and not p.exists():
            p.mkdir(parents=True, exist_ok=True)
        if not p.exists() or not p.is_dir():
            return (False, "目标目录不存在或不是有效文件夹")
        resolved = p.resolve()
        fd, tmp_name = tempfile.mkstemp(prefix=".rbook_write_test_", suffix=".tmp", dir=str(resolved))
        os.close(fd)
        try:
            os.unlink(tmp_name)
        except Exception:
            pass
        return (True, str(resolved))
    except PermissionError:
        return (False, "目录没有写入权限，请更换文件夹或调整权限")
    except Exception as exc:
        return (False, f"目录不可写：{exc}")


def _cleanup_tmp_files(extra_dirs: Tuple[Path, ...] = ()) -> None:
    targets = [C.DATA_DIR, C.COVERS_DIR, C.KINDLE_CACHE_DIR, C.DEFAULT_NOTES_DIR, *extra_dirs]
    seen = set()
    for folder in targets:
        try:
            resolved = str(folder.resolve())
            if resolved in seen or not folder.exists():
                continue
            seen.add(resolved)
            with os.scandir(resolved) as it:
                for entry in it:
                    if entry.is_file() and (entry.name.endswith(".tmp") or ".tmp." in entry.name):
                        try:
                            os.unlink(entry.path)
                        except Exception as exc:
                            C.logger.warning("Failed to remove tmp file %s: %s", entry.path, exc)
        except Exception as exc:
            C.logger.warning("Failed to scan tmp files in %s: %s", folder, exc)


def _atomic_write_bytes(file_path: Path, data: bytes, mode: int = 0o644) -> bool:
    tmp_path: Optional[Path] = None
    try:
        file_path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{file_path.name}.",
            suffix=".tmp",
            dir=str(file_path.parent),
        )
        tmp_path = Path(tmp_name)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(str(tmp_path), mode)
        os.replace(str(tmp_path), str(file_path))
        return True
    except Exception as exc:
        C.logger.exception("Atomic byte write failed for %s: %s", file_path, exc)
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass
        return False


def _atomic_write_text(file_path: Path, text: str, mode: int = 0o644) -> bool:
    return _atomic_write_bytes(file_path, text.encode("utf-8"), mode=mode)


def _atomic_write_json(
    file_path: Path,
    data: Any,
    compact: bool = False,
    mode: int = 0o644,
) -> bool:
    try:
        if compact:
            serialized = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        else:
            serialized = json.dumps(data, ensure_ascii=False, indent=2)
    except Exception as exc:
        C.logger.exception("JSON serialization failed for %s: %s", file_path, exc)
        return False
    return _atomic_write_text(file_path, serialized, mode=mode)


def _safe_read_json(file_path: Path, default_val: Any) -> Tuple[Any, bool]:
    """
    安全读取 JSON，返回 (data, ok)。
    当文件不存在时返回 (default_val, True)；
    当文件损坏或读盘失败时保留现场备份 .corrupt.<ts> 并返回 (default_val, False)，避免后续写回覆盖清空数据。
    """
    try:
        if not file_path.exists():
            return (default_val, True)
        with open(file_path, "r", encoding="utf-8") as f:
            return (json.load(f), True)
    except Exception as exc:
        C.logger.error("Failed to read JSON file %s: %s", file_path, exc)
        try:
            if file_path.exists():
                backup = file_path.with_name(f"{file_path.name}.corrupt.{int(time.time())}")
                shutil.copy2(str(file_path), str(backup))
                C.logger.warning("Backed up corrupt JSON file to %s", backup)
        except Exception as copy_exc:
            C.logger.warning("Failed to backup corrupt JSON %s: %s", file_path, copy_exc)
        return (default_val, False)


def _atomic_read_json(file_path: Path, default_val: Any) -> Any:
    data, _ok = _safe_read_json(file_path, default_val)
    return data


def detect_image_mime(data: bytes) -> Optional[str]:
    if not data or len(data) < 12:
        return None
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _prune_cache_dir(
    cache_dir: Path,
    max_bytes: int,
    group_by_stem_prefix: bool = False,
) -> int:
    """
    按 mtime 从旧到新清理缓存目录使其总容量回落到 max_bytes * 0.85 以下。
    返回清理掉的字节数。
    """
    if max_bytes <= 0 or not cache_dir.exists() or not cache_dir.is_dir():
        return 0
    try:
        groups: Dict[str, List[Tuple[Path, int, float]]] = {}
        total_size = 0
        now = time.time()
        with os.scandir(str(cache_dir)) as it:
            for entry in it:
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    if entry.name.endswith(".tmp") or ".tmp." in entry.name:
                        continue
                    st = entry.stat(follow_symlinks=False)
                    # 跳过最近 10 秒刚写入的热文件
                    if now - st.st_mtime < 10:
                        total_size += st.st_size
                        continue
                    key = entry.name.split(".", 1)[0] if group_by_stem_prefix else entry.name
                    groups.setdefault(key, []).append((Path(entry.path), st.st_size, st.st_mtime))
                    total_size += st.st_size
                except Exception:
                    continue

        if total_size <= max_bytes:
            return 0

        target_bytes = int(max_bytes * 0.85)
        ordered = sorted(
            groups.items(),
            key=lambda kv: max(item[2] for item in kv[1]),
        )
        reclaimed = 0
        for _gkey, items in ordered:
            if total_size - reclaimed <= target_bytes:
                break
            for p, sz, _mt in items:
                try:
                    p.unlink(missing_ok=True)
                    reclaimed += sz
                except Exception:
                    pass
        if reclaimed > 0:
            C.logger.info("Pruned %d bytes from cache dir %s", reclaimed, cache_dir)
        return reclaimed
    except Exception as exc:
        C.logger.warning("Failed to prune cache dir %s: %s", cache_dir, exc)
        return 0


def _ensure_sample_docs() -> None:
    """当 SAMPLE_DIR 为空时，自动生成测试子文件夹与 4 篇测试文档。"""
    try:
        C.SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
        has_any_book = False
        for _root, _dirs, files in os.walk(str(C.SAMPLE_DIR)):
            for fname in files:
                if Path(fname).suffix.lower() in C.SUPPORTED_EXTENSIONS:
                    has_any_book = True
                    break
            if has_any_book:
                break

        if has_any_book:
            return

        dir_history = C.SAMPLE_DIR / "人文历史"
        dir_invest = C.SAMPLE_DIR / "投资经典"
        dir_hardware = C.SAMPLE_DIR / "硬件手册"

        dir_history.mkdir(parents=True, exist_ok=True)
        dir_invest.mkdir(parents=True, exist_ok=True)
        dir_hardware.mkdir(parents=True, exist_ok=True)

        tangshi_content = (
            "第一章 五言古诗精选\n\n"
            "【感遇四首·其一】张九龄\n"
            "孤鸿海上来，池潢不敢顾。\n"
            "侧见双翠鸟，巢在三珠树。\n"
            "矫矫珍木巅，得无金丸惧？\n"
            "美服患人指，高明逼神恶。\n"
            "今我游冥冥，弋者何所慕！\n\n"
            "【下终南山过斛斯山人宿置酒】李白\n"
            "暮从碧山下，山月随人归。\n"
            "却顾所来径，苍苍横翠微。\n"
            "相携及田家，童稚开荆扉。\n"
            "绿竹入幽径，青萝拂行衣。\n"
            "欢言得所憩，美酒聊共挥。\n"
            "长歌吟松风，曲尽河星稀。\n"
            "我醉君复乐，陶然共忘机。\n\n"
            "第二章 七言律诗精选\n\n"
            "【登高】杜甫\n"
            "风急天高猿啸哀，渚清沙白鸟飞回。\n"
            "无边落木萧萧下，不尽长江滚滚来。\n"
            "万里悲秋常作客，百年多病独登台。\n"
            "艰难苦恨繁霜鬓，潦倒新停浊酒杯。\n\n"
            "【锦瑟】李商隐\n"
            "锦瑟无端五十弦，一弦一柱思华年。\n"
            "庄生晓梦迷蝴蝶，望帝春心托杜鹃。\n"
            "沧海月明珠有泪，蓝田日暖玉生烟。\n"
            "此情可待成追忆，只是当时已惘然。\n\n"
            "第三章 五言绝句与七言绝句\n\n"
            "【鹿柴】王维\n"
            "空山不见人，但闻人语响。\n"
            "返景入深林，复照青苔上。\n\n"
            "【早发白帝城】李白\n"
            "朝辞白帝彩云间，千里江陵一日还。\n"
            "两岸猿声啼不住，轻舟已过万重山。\n"
        )
        (dir_history / "唐诗三百首.txt").write_text(tangshi_content, encoding="utf-8")

        backpack_md = (
            "# 背包十年：我的职业是旅行\n\n"
            "> 走过越多的路，越明白世界不是由坐标构成的，而是由一次次出发与重逢构成的。\n\n"
            "## 第一章 出发：从一张单程票开始\n\n"
            "十年前第一次背起65升的登山包时，我并不知道这段旅程会持续整整十年。那时候行囊里塞满了不必要的指南针、厚重的词典和多余的衣物，却唯独缺少面对未知的从容。\n\n"
            "### 1.1 青年旅舍里的世界地图\n\n"
            "在清迈老城的一家木结构青旅里，墙上贴满了来自世界各地旅行者留下的便签。有人用铅笔写下穿越陆路边境的路线，有人画下自己在安纳普尔纳大环线看到的星空。\n\n"
            "- **极简行囊法则**：凡是三天内没有用到的物品，大概率整趟旅途都不需要。\n"
            "- **慢速移动**：与其在十天内打卡八座城市，不如在一个清晨跟着当地人去一次菜市场。\n\n"
            "## 第二章 跨越山海的独行时刻\n\n"
            "当火车穿过西伯利亚无边的白桦林，窗外的风景在数日之内几乎保持着同样的节奏。正是在这种漫长的空白里，阅读与记录成为了旅途中最忠实的陪伴。\n\n"
            "```text\n"
            "路线记录：北京 -> 二连浩特 -> 乌兰巴托 -> 伊尔库茨克（贝加尔湖） -> 莫斯科\n"
            "历时：19天 | 方式：国际列车 + 徒步\n"
            "```\n\n"
            "## 第三章 归来仍是出发者\n\n"
            "真正的旅行从来不是为了逃离生活，而是为了在看过足够辽阔的坐标系之后，依然热爱眼前的每一顿早餐与每一本好书。\n"
        )
        (dir_history / "背包十年：我的职业是旅行.md").write_text(backpack_md, encoding="utf-8")

        china_future_txt = (
            "第一章 超大规模市场的内生韧性\n\n"
            "理解现代经济体的长期演进，核心在于观察其人口规模、产业配套深度以及基础设施网络所构成的复合乘数效应。当数以亿计的消费者与全球最完整的工业门类处在同一语言、同一物流网络与同一数字支付体系之下时，任何微小的技术创新都会被迅速放大为规模经济。\n\n"
            "从长三角的精密制造集群到珠三角的消费电子供应链，早晨产生的设计图纸往往在当天傍晚就能完成打样。这种敏捷协同能力并非一朝一夕形成，而是数十年工程师红利与产业基础设施持续投入的结晶。\n\n"
            "第二章 工程师红利与产业升级浪潮\n\n"
            "每年数百万理工科毕业生的持续涌入，正在将传统的成本优势转化为研发迭代优势。无论是在新能源电力装备、智能网联硬件，还是在开源软件生态与自动化控制领域，密集的研发投入正推动产业链向高附加值环节稳步攀升。\n\n"
            "第三章 长期主义视角下的价值发现\n\n"
            "对于理性观察者而言，穿越短期周期波动的关键在于把握结构性趋势：城市群数字化治理、绿色能源转型以及本土品牌的品质崛起，共同构成了未来数十年最具确定性的增长底座。\n"
        )
        (dir_invest / "中国为什么有前途.txt").write_text(china_future_txt, encoding="utf-8")

        hardware_md = (
            "# GA-B75M-S 主板硬件维护与技术手册\n\n"
            "本手册提供 **GA-B75M-S (Rev 1.0)** 主板的核心规格参数、跳线定义、存储接口说明及常见故障排查流程。\n\n"
            "## 1. 核心硬件规格总览\n\n"
            "| 模块名称 | 规格参数说明 |\n"
            "| :--- | :--- |\n"
            "| **处理器接口** | 支持 LGA1155 封装 Intel 第 2 代 / 第 3 代 Core i7 / i5 / i3 / Pentium / Celeron 处理器 |\n"
            "| **芯片组** | Intel B75 高速芯片组 |\n"
            "| **内存支持** | 2 x DDR3 DIMM 插槽，最高支持 16 GB 双通道 DDR3 1600/1333/1066 MHz |\n"
            "| **存储接口** | 1 x SATA 6Gb/s (SATA3_0 原生高速口) + 3 x SATA 3Gb/s (SATA2_1~3) |\n"
            "| **扩展插槽** | 1 x PCI Express x16 (支持 PCIe 3.0) + 1 x PCI Express x1 |\n"
            "| **板载网卡** | Realtek GbE 千兆以太网控制芯片 (10/100/1000 Mbit) |\n\n"
            "## 2. 关键接口与装机布线指南\n\n"
            "### 2.1 SATA 接口速率区分\n\n"
            "装机接入固态硬盘（SSD）时，请务必将系统盘连接至白色 **`SATA3_0`** 接口，以获得完整的 6Gb/s 持续读写带宽；机械硬盘（HDD）可连接至其余黑色 `SATA2` 接口。\n\n"
            "### 2.2 前置面板跳线 (`F_PANEL`) 定义\n\n"
            "```text\n"
            "  +PWR_LED-   +PWR_BTN-\n"
            "  [ 1 ][ 3 ]  [ 5 ][ 7 ]\n"
            "  [ 2 ][ 4 ]  [ 6 ][ 8 ]  [ 10 (NC) ]\n"
            "  +HDD_LED-   +RESET-\n"
            "```\n\n"
            "## 3. BIOS 重置与常见故障诊断\n\n"
            "1. **开机无显示 / 内存自检未通过**：请先断开 220V 电源线，拔下内存条使用橡皮擦拭金手指，优先单条插入 `DDR3_1` 插槽测试。\n"
            "2. **清除 CMOS 参数 (`CLR_CMOS`)**：在断电状态下，使用金属镊子短接主板右下角 `CLR_CMOS` 两针跳线 5 秒，或取下 CR2032 纽扣电池静置 1 分钟即可恢复出厂设置。\n"
        )
        (dir_hardware / "GA-B75M-S.md").write_text(hardware_md, encoding="utf-8")
    except Exception as exc:
        C.logger.warning("Failed to ensure sample docs: %s", exc)
