# R-Book 划重点标记与笔记功能 · 修改记录

- **修改日期**：2026-11-27
- **工作目录**：`/home/ubuntu/rdrl/r-book`
- **备份标识**：`*.bak.20261127_140124`

---

## 一、需求与设计目标

1. **交互方式（稳健无冲突）**：
   - 支持电脑端鼠标与手机/iPad 端手指选定任意文字。
   - **不采用选字后自动弹出跟随气泡**（避免与 iOS/iPadOS 系统选字手柄和原生菜单冲突），改为**选中文字后顶部工具栏自动滑出**，由用户主动点击顶栏书签旁的「标记」或「笔记」按钮再执行操作或展开面板。
   - 保留「复制」功能（兼容 HTTPS 与局域网 HTTP 环境）。
2. **配色体系**：
   - 参照 Apple Books（iBooks）半透明荧光配色，提供 **5 种半透明颜色（粉红/红[默认]、明黄、翠绿、天蓝、浅紫）+ `U̲` 红色下划线**，并适配素白、宣纸、静夜及 OLED（烛影/竹影）5 套阅读主题。
3. **全格式覆盖（非网页版）**：
   - 支持 **TXT / UMD / Markdown / EPUB（含 AZW3 / MOBI）/ PDF（流式画布模式）** 以及纯文本模式下的 CHM。
4. **笔记管理与存储**：
   - 左侧滑出抽屉新增第 3 个标签页 **「笔记」**（与「目录」「书签」并列），支持检索、筛选与一键跳回原文。
   - 标记与笔记独立存放在可配置的文件夹中（默认位于程序目录下 `notes/`），可在「⚙️ 设置」中通过宿主机目录浏览器自由选择存放位置。
   - 采用**一书双文件**机制：同步原子写入 `.json`（精确回显与跨设备同步）和排版美观的同名 `.md`（Markdown 可读笔记）。

---

## 二、修改文件与增量统计

| 文件路径 | 变更统计（对比 `bak.20261127_140124`） | 备份文件 | 核心改动说明 |
| :--- | :---: | :--- | :--- |
| `main.py` | `+634 / -10` 行 | `main.py.bak.20261127_140124` | 新增可配置 `notes_dir`、写权限校验与目录迁移；实现 `.json` + `.md` 双写存储引擎；新增 `/api/annotations` 路由并接入 `/api/sync/*` 双向同步 |
| `static/index.html` | `+236 / -21` 行 | `static/index.html.bak.20261127_140124` | 顶栏新增「标记」「笔记」与数量入口；新增顶栏下方操作条与笔记编辑弹窗；左侧抽屉升级为三标签页；PDF 挂载区新增文本层与高亮层；设置中心新增自定义笔记目录选择器 |
| `static/js/app.js` | `+1205 / -20` 行 | `static/js/app.js.bak.20261127_140124` | 全格式选区捕获与防失焦缓存；TXT/MD/EPUB/PDF 高亮渲染与点击交互；EPUB 去遮罩内部翻页重构；PDF TextLayer 渲染；笔记抽屉跳转；设置与同步联动 |
| `static/css/style.css` | `+571 / -0` 行 | `static/css/style.css.bak.20261127_140124` | 5 套阅读主题的 iBooks 半透明荧光色变量、顶栏按钮、操作条、笔记编辑弹窗、`<mark>` 样式、笔记抽屉卡片、PDF TextLayer 与高亮层样式 |
| `.gitignore` | `+1 / -0` 行 | `.gitignore.bak.20261127_140124` | 补充忽略默认 `notes/` 目录 |

---

## 三、详细修改内容

### 1. 后端架构（`main.py`）

#### 1.1 自定义笔记存放目录与权限校验
- 新增默认目录常量 `DEFAULT_NOTES_DIR = BASE_DIR / "notes"` 与线程锁 `NOTES_LOCK`。
- 新增 `_is_dir_writable(path_str, create_if_missing)`：通过在目标目录尝试创建并删除临时文件实测真实写入权限（兼容 POSIX ACL 与 FUSE）。
- 升级 `load_and_heal_config()` 与 `save_config()`：
  - `data/config.json` 新增持久化字段 `notes_dir`，接口返回附带 `default_notes_dir` 供前端一键恢复默认。
  - `POST /api/config` 新增接收 `notes_dir` 与 `migrate_notes`：
    - 若所选目录无效或不可写，直接返回 `HTTP 400` 并给出中文错误原因。
    - 若切换目录且 `migrate_notes=True`，自动将原目录笔记安全复制/合并到新目录（不覆盖同名较新条目，不删除原目录文件）。
    - 仅当 `media_dirs` 或 `cloud_restricted_mode` 变动时才触发全量书库重新扫描，单独修改笔记目录响应即时。

#### 1.2 一书双文件（`.json` + `.md`）存储引擎
- 文件命名：`<净化后书名>_<rel_key 6位MD5>.json` 与同名 `.md`（防同名书籍冲突，且在目录内直接可读）。
- 颜色白名单：`red`（默认粉红）、`yellow`（明黄）、`green`（翠绿）、`blue`（天蓝）、`purple`（浅紫）、`underline`（红色下划线）。
- **JSON 结构**：保存 `version`、`rel_key`、`book_title`、`updated_at`、`annotations`（含 `id`、`color`、`quote`、`note`、`label`、`locator`、`progress`、`created_at`、`updated_at`）以及用于同步删除防复活的 `deleted_ids` 墓碑映射。
- **Markdown 自动生成**：每次增删改标注自动原子重写同名 `.md`，包含书名标题、书籍路径、更新时间、标注统计，并按阅读顺序（章节/页码/偏移）渲染带颜色图标（🔴🟡🟢🔵🟣🖍️）、原文引用块 `> ...` 与 `**笔记**` 正文；若某本书所有标注被删光，自动清理 `.md` 文件不留空壳。

#### 1.3 新增与增强 API
- `GET /api/annotations?path=<rel_key>&title=<title>`：获取指定书籍的全部标记与笔记列表、当前 `notes_dir` 及 `.md` 文件名。
- `POST /api/annotations`：支持 `action` 为 `add` / `upsert` / `update` / `remove` / `delete` / `clear`。
- 双向同步升级（`/api/sync/state`、`/api/sync/merge`、`/api/sync/trigger`）：在原有进度与书签同步基础上，新增 `annotations` 全量双向增量合并（按条目 `id` 结合 `updated_at` 与 `deleted_ids` 精确合并，并自动刷新 `.json` 与 `.md`）。

---

### 2. 前端界面与交互（`static/index.html`、`static/css/style.css`）

- **顶栏控件**：
  - 左侧：当本书存在标注时显示 `🖍 N` 快捷计数按钮，一键打开抽屉「笔记」页。
  - 右侧书签旁：新增 **「标记」**（带实时当前默认色圆点/`U` 指示）与 **「笔记」** 按钮；按钮绑定 `@mousedown.prevent` 防止点击瞬间丢选区，移动端窄屏自动隐藏文字标签仅保留精致图标。
- **手动触发的顶栏操作条（`.anno-bar`）**：
  - 仅在用户主动点击「标记」或轻点正文中已标色区域时于顶栏正下方展开。
  - 包含 5 色圆点 + `U̲` 下划线、`📝 笔记 / 编辑笔记`、`📋 复制`、`🗑 删除` 与 `✕` 收起；若该处有笔记则同时展示两行预览。
- **笔记编辑悬浮弹窗（`.note-editor-card`）**：
  - 不打乱多栏分页排版；顶部可顺手切换颜色与复制原文，中部带对应颜色左竖条展示原文引用，下方多行输入框支持 `Ctrl/⌘ + Enter` 快捷保存。
- **左侧三标签页抽屉（`目录 ｜ 书签 ｜ 笔记`）**：
  - 第 3 标签页支持按关键词搜索摘录与笔记内容、按「全部 / 仅含笔记」切换筛选；每张卡片带对应颜色左竖条、快捷编辑、复制与删除按钮，点击卡片直接跳转到原文精确位置。
- **设置中心自定义笔记目录**：
  - 新增「📝 笔记与标记存放文件夹」模块，支持手动输入路径、点击「📂 从服务器/主机选择文件夹」复用宿主机目录树浏览器点选、「↩️ 恢复默认目录」，以及切换目录时自动出现的「将原目录已有笔记复制到新目录」复选框。
- **静态资源缓存刷新**：`style.css` 与 `app.js` 引用版本更新为 `?v=20261127notes`。

---

### 3. 全格式阅读器选字与高亮实现（`static/js/app.js`）

- **选区监听与防丢失机制**：
  - 监听主文档及 EPUB iframe 内部的 `selectionchange`（防抖 65~70ms），仅缓存有效选区快照 `pendingSelection` 并在顶栏隐藏时自动置 `reader.toolbarVisible = true`，绝不自动弹出气泡。
  - 兼容 HTTPS `navigator.clipboard.writeText` 与局域网 HTTP 环境下的隐藏 `<textarea>` + `execCommand("copy")` 一键复制。
- **TXT / UMD / 纯文本 AZW & CHM**：
  - 定位器记录 `{ type: "text", chapter, startPara, startOffset, endPara, endOffset, block }`，通过 `renderAnnotatedParagraph(para, idx)` 响应式安全转义并切分包裹 `<mark class="rbook-hl ...">`，原生支持跨段落高亮、重叠高亮、字号调整与多栏分页。
- **Markdown (`.md`)**：
  - 保留原始干净 HTML（`reader.mdRawHtml`），通过 `rebuildMarkdownWithAnnotations` 在离屏 DOM 中用 `TreeWalker` 按全局字符偏移（辅以 `quote` 文本校准）非破坏性包裹 `<mark>`，刷新时自动保持当前分页/滚动锚点。
- **EPUB（含 AZW3 / MOBI）**：
  - 流式文字 EPUB 取消外层 `.epub-tap-overlay` 遮罩（固定版式纯图漫画保留），改为在 `rendition.hooks.content` 钩子中通过 `bindEpubContentInteractions` 在 iframe 内部接管三区轻触翻页、左右滑屏翻页与选字监听（有选区时自动让位不抢手势）。
  - 使用标准 **EPUB CFI Range** 配合 `rendition.annotations.highlight` / `underline` 渲染高亮，并随深浅阅读主题实时同步透明度。
- **PDF（流式画布模式）**：
  - 在单页及宽屏双页 `<canvas>` 外层包裹 `.pdf-page-slot`，渲染完画布后同步调用 `pdfjsLib.renderTextLayer` 叠加等比对齐的透明文本层（`.pdf-text-layer`，显式设置 `--scale-factor`）及百分比归一化高亮层（`.pdf-hl-layer`）。
  - 选区自动合并同行紧邻碎块并记录相对页面宽高的归一化坐标 `rects`，确保任意缩放、单双页切换均精确贴合，且点击高亮区域可准确命中并展开操作条。

---

## 四、验证记录

1. **语法校验**：
   - `python3 -m py_compile main.py`：通过（`PY_OK`）。
   - `node --check static/js/app.js`：通过（`JS_OK`）。
2. **自动化端到端测试（10/10 全部 PASS）**：
   - `GET /api/config` 返回 `notes_dir` 与 `default_notes_dir`。
   - `POST /api/config` 对只读目录返回 `HTTP 400` 拦截；对可写自定义目录切换成功。
   - `POST /api/annotations` 新增红色标记自动生成 `<书名>_<hash6>.json` 与 `.md`。
   - 更新颜色为明黄并写入笔记后，`.json` 与 `.md` 实时同步更新。
   - 切换 `notes_dir` 并启用 `migrate_notes=True`，原目录笔记完整复制合并至新目录且保留原目录文件。
   - 从新目录读取 `GET /api/annotations` 数据一致。
   - `/api/sync/state` 与 `/api/sync/merge` 双向合并 `annotations` 并自动重生成 `.md`。
   - 删除全部标注后自动清理 `.md` 文件。
   - 静态核验 `index.html` 中全部新增 Vue 模板绑定均已在 `app.js` 完整导出。

---

## 五、部署说明

- 当前全部改动位于开发工作区 `/home/ubuntu/rdrl/r-book`。
- 若需同步至生产目录 `/srv/oc/app-rbook`（端口 `8001`），请注意遵循 `sudo -u oc` 跨账户操作规范并重启对应 `oc` 用户服务。
