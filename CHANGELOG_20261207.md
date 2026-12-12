# R-Book 架构重构、云盘优化与增量入库 · 更新记录

- **更新日期**：2026-12-07
- **开发目录**：`/home/ubuntu/rdrl/r-book`
- **生产目录**：`/srv/oc/app-rbook`（端口 `0.0.0.0:8001`，服务 `rbook.service`）
- **历史归档**：`/home/ubuntu/rdrl/r-book/.hist/pre_refactor_20261207.tar.gz`（重构前完整代码归档）；生产数据备份位于 `/srv/oc/backups/rbook-20261207/`

---

## 一、本次改动总览

本次工作在不改动**各电子书格式解析器与阅读器显示引擎**（`azw_parser.py`、`chm_parser.py`、`umd_parser.py` 及阅读器正文渲染逻辑留待下一阶段）的前提下，分三批修复了安全性、并发稳定性、云盘保护、前端模块化与存储性能问题，并进一步优化了 Rclone 轮询策略与单目录增量入库流程。

---

## 二、R-Book 后端架构与安全修复

### 1. 模块化拆分（`main.py` → `rbook/` 包）
将原本单文件耦合的后端拆分为职责清晰的 `rbook/` 包：
- `rbook/constants.py`：路径常量、扩展名白名单、缓存上限及 `RCLONE_MOUNT_DIR` / `RCLONE_RC_URL` 配置。
- `rbook/storage.py`：原子文件写入、临时文件清理、缓存目录 LRU 裁剪、图片 Magic Byte 校验。
- `rbook/security.py`：SSRF 校验 `validate_peer_sync_url`、CORS 严格白名单解析、`SecurityHeadersMiddleware`（`X-Frame-Options: SAMEORIGIN`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`）、可选认证中间件 `OptionalAuthMiddleware`（支持环境变量 `RBOOK_BASIC_AUTH` 与 `RBOOK_AUTH_TOKEN`）。
- `rbook/config.py`：配置读写与自愈，移除“目录暂时未挂载时自动写回覆盖 `config.json`”与启动阶段对 FUSE 目录的多余探测。
- `rbook/paths.py`：统一路径规范化 `normalize_rel_key` 与安全文件解析 `resolve_existing_media_file`，彻底阻断路径穿越与符号链接越狱。
- `rbook/db.py`：SQLite WAL 引擎（`data/rbook.db`），支持启动时从旧 `library_cache.json` 与 `reading_state.json` 自动无损迁移，并保留繁体/简体统一检索索引。
- `rbook/state.py`：阅读进度、状态、收藏、多书签与 `bookmark_deleted_ids` 删除墓碑管理。
- `rbook/covers.py`：EPUB 封面提取、上传校验（5MB 上限 + 魔数校验）与云盘受限模式零侧车文件探测保护。
- `rbook/notes.py`：笔记中心索引、`0644` 权限双写（`.json` + `.md`）与全局笔记聚合/导出。
- `rbook/library.py`：SQLite 毫秒级分页/排序/过滤、后台异步全库扫描 `_scan_library_worker`、实时目录浏览（5 秒超时自动回退 SQLite 缓存）、单目录增量刷新 `refresh_folder_sync` 与 Rclone VFS 定向刷新 `refresh_rclone_vfs_path`。
- `rbook/sync.py`：跨端双向状态合并与笔记同步（修复仅导入 `"annotations"` 时误建幽灵书籍条目问题，书签删除墓碑防复活）。
- `main.py`：保留 FastAPI 路由注册、生命周期管理与文本/解析 LRU 调度。

### 2. 新增与增强接口
- `GET /api/state`：按 `rel_key` 读取单本书最新阅读状态（供打开书籍前拉取最新进度）。
- `GET /api/recent`：返回最近阅读列表（支撑首页「继续阅读」快捷条）。
- `GET /api/notes` & `GET /api/notes/download`：全局笔记检索、过滤与单书 `.md` 笔记文件下载。
- `POST /api/library/refresh-folder`：单目录增量扫描入库，并联动本机 Rclone RC 刷新对应 VFS 缓存。
- 修复 CHM 404 报错页反射型 XSS（`html.escape`）及 `CONFIG_LOCK` / `NOTES_LOCK` AB-BA 死锁风险。
- 新增 `requirements.txt` 与优雅停机加固版 `start.sh`。

---

## 三、R-Book 前端模块化与交互体验修复

### 1. 第三方依赖完全本地化
移除所有外部 CDN（`unpkg` / `jsdelivr` / `cdnjs`）引用，本地化至 `static/vendor/`（含 `vue.global.prod.js`、`marked.min.js`、`purify.min.js`、`highlight.min.js`、`jszip.min.js`、`epub.min.js`、`pdfjs/` 及 `cmaps/`、`standard_fonts/`），彻底消除离线或弱网环境白屏风险。

### 2. 原生 ES 模块化拆分（`static/js/`）
- `static/js/api.js`：统一请求超时/取消封装 `apiFetch`、`postJson`、HTML 净化兜底与工具函数。
- `static/js/themes.js`：主题配色、字体/宽度选项、EPUB 主题 CSS 注入与 PDF.js Worker/CMap 配置。
- `static/js/router.js`：基于 History API 的 URL 状态同步与前进/后退路由恢复。
- `static/js/library.js`：书库分页、排序（最近阅读 / 书名 / 修改时间 / 大小）、防竞态 `AbortController` + 序号守卫、文件夹漫游与「刷新当前目录」操作。
- `static/js/notes_center.js`：侧边栏 **Notes** 全局笔记中心视图、筛选、复制、删除、导出 `.md` 及点击跳回原文。
- `static/js/settings.js`：设置弹窗、去重后的宿主机目录浏览器、进度导入导出与对端同步触发。
- `static/js/app.js`：主应用装配、`openBook` 打开前强制拉取 `/api/state`、`visibilitychange` 后台切出进度兜底保存、未保存笔记关闭确认及移动端 `.book-menu` / `.rt-side` 适配。

### 3. 界面与功能新增
- 书架顶栏新增排序下拉框（`recent` / `title` / `mtime` / `size`）。
- 书架顶部新增「继续阅读」横条；书籍封面新增 `🖍 N` 笔记角标。
- **Folders** 面包屑栏右侧新增 **「刷新当前目录 / 刷新根目录」** 按钮（带旋转状态与增量计数提示）。
- 全局缓存版本更新为 `?v=20261207b`。

---

## 四、云盘挂载与搬运脚本联动优化（宿主机配置）

1. **降低 Rclone 后台轮询频率并开启本机定向刷新**：
   - 备份并修改 `/srv/oc/.config/systemd/user/rclone-media.service`（备份：`.bak.20261207`）：
     - `--poll-interval 1m` → **`--poll-interval 2h`**（大幅减少闲置期 Google Drive API 轮询）。
     - 新增 `--rc --rc-addr=127.0.0.1:5572`（仅监听本机回环，未启用 `--rc-no-auth`，敏感接口 `/config/dump` 保持 `403` 鉴权拦截，`/vfs/refresh` 可用于按目录即时刷新缓存）。
   - 重启 `rclone-media.service` 后，`rclone-media`、`jellyfin`、`komga`、`rbook`、`rmusic` 均正常 `active (running)`。

2. **搬运脚本自动联动入库**：
   - 备份并更新 `/srv/oc/data/flush_gdrive.sh`（备份：`.bak.20261207`）：
     - 搬运前先扫描本地 `/srv/oc/data/staging/`（排除 `.rsync-partial/**`，绝不扫描 `/srv/oc/gdrive`），统计本次实际有文件的书籍目录（`documents/books/...`，自动折叠父子路径）与其他媒体目录（`comics`/`musics`/`movies` 等）。
     - `rclone move` 完成后保留暂存骨架目录。
     - 非书籍变动目录按需调用本机 `rclone rc vfs/refresh`；书籍变动目录 `≤ 10` 个时逐个调用 R-Book `POST /api/library/refresh-folder` 秒级入库，`> 10` 个时调用 `GET /api/library?refresh=1` 触发后台全库扫描。

---

## 五、测试与生产验证记录

- **本地自动化测试**（`tests/test_rbook.py`）：`./venv/bin/python -m unittest discover -s tests -v` **14/14 全部通过**（覆盖路径穿越/符号链接拦截、安全响应头与 CORS、CHM 404 XSS 转义、封面上传限制与云盘模式隔离、分页排序繁简搜索与异步扫描、书签墓碑同步、笔记双写与权限、SSRF 防护、单目录增量增删改与进度保留、Rclone VFS 祖先链刷新重试、SQLite 迁移、并发防死锁）。
- **语法与绑定检查**：`py_compile`、`node --input-type=module --check`（全部 7 个 JS 模块）、`index.html` 与 `app.js` 导出绑定校验全部通过。
- **生产验证**：
  - `rbook.service` 启动加载 **26,596 本** 书籍索引；`POST /api/library/refresh-folder` 实测根目录 **`0.439s`**、`chm` 目录（160 本）**`0.882s`**，`vfs_refreshed=True`。
  - `/srv/oc/data/flush_gdrive.sh` 经过 `bash -n` 语法校验与临时目录提取逻辑测试通过；生产目录下非 `oc` 属主文件数为 `0`。

---

## 六、阅读器各格式支持与显示优化（进展与待办）

1. **EPUB / AZW3 / 双格式 MOBI（`epub.js` + `jszip`，流式纯文字书已完成 ✅）**
   - 详见下方「七、EPUB / AZW3 流式纯文字阅读体验专项修复」。
   - 固定版式漫画/绘本（含 `<svg>` 单页与 RTL 跨页）留待后续按需微调。

2. **PDF（`pdf.js`）**
   - 优化高分屏（Retina / iPad）缩放清晰度、`TextLayer` 选字对齐精度与连续滚动/双页视图切换体验。
   - 完善扫描版 PDF 夜间反色滤镜（`invert`）、大纲目录层级展开及大文件按块流式加载的卡顿/内存回收处理。

3. **AZW / MOBI7 纯文本（`azw_parser.py`）**
   - 核查老式 MOBI7 / PalmDOC / 压缩编码书籍的兼容性、内嵌图片与图文结构保留情况及异常文件降级提示。

4. **CHM（`chm_parser.py`）**
   - 完善 HTML/GBK/UTF-8 混合编码探测、内部相对路径资源（图片/CSS/子页面锚点）解析与样式隔离，优化夜间模式反色与正文选字高亮体验。

5. **UMD（`umd_parser.py`）**
   - 核查章节切分准确性、漫画/图文型 UMD 支持情况、损坏块容错提示与阅读器排版一致性。

6. **TXT & Markdown**
   - **TXT**：优化章节正则对非标准卷/节标题的识别率、长段落排版缩进与超大 TXT 分片加载性能。
   - **Markdown**：检查表格、代码块高亮配色随 5 套阅读主题切换的对比度、本地相对图片路径渲染与长文档大纲联动精度。

---

## 七、EPUB / AZW3 流式纯文字阅读体验专项修复（2026-12-07 续）

针对 **Safari / Edge（桌面端 + iPad + iPhone + Android）** 下 EPUB（及同样走 `epub.js` 渲染的 `.azw3` / 双格式 `.mobi`）纯文字书出现的双页显示异常、触控失灵、顶部工具栏消失与白边/异色边问题，进行了专项排查与修复（涉及文件：[static/js/themes.js](static/js/themes.js)、[static/css/style.css](static/css/style.css)、[static/index.html](static/index.html)、[static/js/app.js](static/js/app.js)、[static/js/library.js](static/js/library.js)）。

### 1. 双页排版错乱、半页裁切与重排漂移修复
- **消除加载遮罩抢占舞台宽度**（`static/css/style.css`）：将 `.epub-stage > .reader-status`（及 `.pdf-stage > .reader-status`）改为 `position: absolute; inset: 0; z-index: 4;` 覆盖层，避免 `epub.js` 初始化测量 `#epub-viewer-mount` 时宽度被加载提示 Flex 兄弟节点挤窄约 200px，同时保证加载/错误态下顶部工具栏（`z-index: 5`）仍可点击返回。
- **去除入场缩放对测量尺寸的干扰**（`static/css/style.css`）：`.reader-zoom` 动画移除 `scale(0.97)`，仅保留透明度淡入，避免初开书时 `getBoundingClientRect()` 测得缩水尺寸。
- **偶像素尺寸对齐与 `DefaultViewManager` 分页补丁**（`static/js/app.js`）：
  - 新增 `computeEpubStageBox()` 计算严格的**偶像素宽度**、整数高度与偶数栏间距（`gap`），消除奇数宽度及 Windows Edge 125%/150% DPI 缩放下 CSS 多栏 `.5px` 取整引起的逐页漂移与文字裁切。
  - 新增 `patchEpubManagerPagination()` 包装 `manager.next` / `manager.prev` / `manager.moveTo`，加入 `4px` 容差并强制 `scrollTo` 对齐 `delta` 整数倍，修复跳过章末页与跨章定位偏移问题。
  - 新增 `relayoutEpubReader()` 联动 `epubStageResizeObserver` 与 `visualViewport` 监听，在切换单/双页（`setEpubSpread`）、调整字体/字号/行高（防抖 150ms 后重锚定 CFI）、旋转屏幕及窗口缩放时自动重排并回到原阅读位置。
  - 在 `rendition.on("attached")` 钩子覆盖电子书 OPF 自带的 `rendition:spread` 元数据，确保单/双页切换对所有书籍生效；中缝书脊阴影改由实际渲染列数 `reader.epubIsTwoPage`（`divisor === 2`）控制。
  - 优化目录高亮匹配与跳转（`isEpubTocActive` / `goEpubHref`），兼容带 `#锚点` 或不同相对路径的目录条目。

### 2. 跨端触控、长按选字与顶部工具栏交互修复（重点适配 iPadOS / iOS / Android）
- **解决 iPadOS WebKit 下 `epub.js` `iframe` 触控失灵**：
  - `epub.js` 使用 `sandbox="allow-same-origin"`（无脚本）`srcdoc` 宽幅 `iframe` 配合 `scrolling="no"`，在 iPadOS WebKit 下直接把触摸事件绑在 `iframe.contentDocument` 上常出现点击/滑动无响应。
  - 引入 `epubTouchMode`（基于 `(pointer: coarse)` 或 `(hover: none)` 识别 iPad / iPhone / Android），在触摸设备上启用主文档顶层透明触控层 `.epub-tap-overlay`（`z-index: 4`、`touch-action: none`、`background: rgba(0, 0, 0, 0)`），接管左/中/右三区轻触、左右跟手划屏翻页与滚轮事件；桌面端保持无遮罩，鼠标直接拖选正文。
- **保留书内超链接、高亮点击与长按选字**：
  - 轻触 `.epub-tap-overlay` 时依次检测既有高亮（`findEpubAnnotationAtViewportPoint`）与书内链接（`findEpubLinkAtViewportPoint` + `elementFromPoint` 相对路径解析），再执行三区翻页/工具栏显隐。
  - 长按 `380ms` 不移动时通过 `tryStartEpubSelectionAtPoint()`（`caretRangeFromPoint`）选中手指下方词句并临时置 `reader.epubSelecting = true` 撤下遮罩，无缝呼出 iPadOS 原生选字手柄与「标记/笔记」菜单；选区清空后自动恢复翻页遮罩。
- **修复 iPad 轻触中间区域无法呼出顶部工具栏**：
  - 为 `.epub-tap-overlay` 的 `@touchstart.passive.stop`、`@touchend.stop`、`@touchcancel.stop` 及 `touchmove` / `wheel` 补充事件冒泡阻断（并给 `onStageSwipeEnd` 增加 `suppressTapUntil` 守卫），修复此前轻触中区时父子元素各触发一次导致 `reader.toolbarVisible` 在毫秒内“开→关”相互抵消的问题。
- **翻页动画与性能加固**：
  - 移除 `.epub-mount` 常驻 `will-change: transform`，静止时恢复 `transform: none`，避免 WebKit 合成层干扰 `iframe` 命中与渲染。
  - 为 `animateEpubTurn()` 增加 `2500ms` 超时自愈与 `destroyNativeInstances()` 状态重置，并支持桌面端触控板/滚轮翻页（`handleEpubWheel`）。
  - 超过 200 章节的超大合集 EPUB（如多部合集）跳过全书同步 `locations.generate()`，改用章节索引 + 页内比例实时估算进度，消除移动端开书冻结。

### 3. 消除白边、异色边与主题样式覆盖问题
- **同步页面根背景与 `color-scheme`**（`static/index.html`、`static/js/app.js`）：打开阅读器或切换 5 套阅读主题时，同步更新 `<html>`、`<body>` 背景色、`color-scheme` 与 `<meta name="theme-color">`，并补充 `.epub-stage` 横向 `env(safe-area-inset-left/right)`，消除 iOS/iPad/Android 安全区、地址栏伸缩及橡皮筋回弹露出的白边/黑边。
- **全主题（含「素白」）统一规范化与防闪白**（`static/js/themes.js`、`static/css/style.css`）：
  - `buildFrameThemeCss` 对 EPUB 启用 `isEpub` 专属规则（保留 CHM `original` 原样），为 5 套主题统一注入底色、`font-family` / `line-height` `!important` 覆盖及图片/代码块防跨栏溢出约束。
  - 在 `rendition.hooks.render` 创建 `iframe` 时立即填充当前主题底色，移除 `.epub-mount` 圆角裁剪与翻页降透明闪烁（`opacity: 0.42`）。

### 4. 版本更新、验证与生产同步
- **缓存版本统一**：`index.html`、`style.css`、`app.js`、`library.js`、`themes.js` 引用版本升级至 **`?v=20261207e`**（并统一 `library.js` 与 `app.js` 对 `themes.js` 的版本参数，避免重复加载）。
- **验证结果**：7 个 JS 模块 `node --input-type=module --check` 全部通过；`./venv/bin/python -m unittest discover -s tests -v` **14/14 全部通过**；`diff -rq` 确认开发环境与 `/srv/oc/app-rbook/static/` 完全一致且无非 `oc` 属主文件；`rbook.service` 重启后 `active (running)`，`curl` 验证 `http://127.0.0.1:8001/` 已下发 `?v=20261207e`。
- **生产备份**：前置阶段备份分别归档于 `/srv/oc/backups/rbook-20261207c/` 与 `/srv/oc/backups/rbook-20261207d/`。
