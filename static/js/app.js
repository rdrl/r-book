/* ==========================================================================
   R-Book · 前端主入口 (Modular ES Architecture)
   ========================================================================== */
import {
  apiFetch,
  clamp,
  copyTextToClipboard as copyTextUtil,
  escapeHtml,
  extractScrollRatio,
  formatBookmarkTime,
  joinRelPath,
  parseLocator,
  postJson,
  sanitizeHtml,
} from "./api.js?v=20261207";
import {
  ANNOTATION_COLORS,
  HOME_THEME_COLORS,
  HOME_THEME_MODES,
  KINDLE_EXTS,
  READER_FONTS,
  READER_PREFS_KEY,
  READER_THEMES,
  READER_WIDTH_OPTIONS,
  READER_WIDTHS,
  buildFrameThemeCss,
  ensureFixedLayoutDocument,
  initPdfWorker,
  injectFrameTheme,
  loadReaderPrefs,
} from "./themes.js?v=20261213f";
import { createRouter } from "./router.js?v=20261207";
import { createLibraryStore } from "./library.js?v=20261213f";
import { createNotesCenterStore } from "./notes_center.js?v=20261207";
import { createSettingsStore } from "./settings.js?v=20261207";

const { createApp, ref, reactive, computed, watch, nextTick, markRaw, onMounted, onBeforeUnmount } = window.Vue;

initPdfWorker();

let epubBookInstance = null;
let epubRenditionInstance = null;
let epubIsFixedLayout = false;
let epubTurning = false;
let epubRenderedAnnos = new Map();
let epubLocationsTimer = null;
let epubRelayoutTimer = null;
let epubTypoTimer = null;
let epubTransformResetTimer = null;
let epubOverlayClearSelTimer = null;
let epubTypoAnchorCfi = "";
let epubWheelCooldownUntil = 0;
let pdfDocInstance = null;
let pdfRenderTasks = [];
let pdfTextLayerTasks = [];
let pdfRenderSeq = 0;
let isRestoringProgress = false;

createApp({
  setup() {
    const toast = reactive({ show: false, message: "", type: "info" });
    let toastTimer = null;
    let resumeBannerTimer = null;
    let ignoreNextPopstate = false;

    function showToast(message, type) {
      toast.message = message;
      toast.type = type || "info";
      toast.show = true;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toast.show = false; }, 2800);
    }

    const themeMode = ref("light");
    const isDark = computed(() => themeMode.value !== "light");
    const router = createRouter();

    let notesStore = null;
    const libraryStore = createLibraryStore({
      Vue: window.Vue,
      showToast,
      router,
      getReaderHooks: () => ({
        getOpenRelKey: () => (reader.open && reader.book ? reader.book.rel_key : ""),
        onPatchReaderBook: (relKey, state) => {
          if (reader.book && reader.book.rel_key === relKey) {
            if (state.status !== undefined) reader.book.status = state.status;
            if (state.favorite !== undefined) reader.book.favorite = !!state.favorite;
            if (state.progress !== undefined) reader.book.progress = state.progress;
            if (state.locator !== undefined) reader.book.locator = state.locator;
            if (Array.isArray(state.bookmarks)) {
              reader.book.bookmarks = state.bookmarks;
              reader.bookmarks = state.bookmarks.slice();
            }
          }
        },
        reloadActiveAnnotations: async () => {
          if (reader.open && reader.book) {
            await loadBookAnnotations(reader.book);
          }
        },
      }),
      onOpenNotes: () => {
        if (notesStore) notesStore.loadGlobalNotes();
      },
    });

    const {
      books, recentBooks, collections, config, scanStatus, folderRefreshing, loading, loadingMore,
      pagination, serverCounts, libraryContentEl, loadMoreSentinelEl,
      view, activeFilter, sortBy, sortOptions, searchQuery, browseRoot, browseData,
      coverFailed, menuKey, sidebarOpen, libraryNav,
      filterCounts, visibleBooks, visibleDirs, pageTitle, pageSubtitle, showContinueReading,
      coverTheme, shortTitle, sealChar, isNew, progressLabel,
      patchBookCover, patchBookAnnotationCount, buildPdfDocumentParams,
      loadLibrary, loadNextPage, onLibraryScroll, refreshLibrary, refreshCurrentFolder, selectFilter, changeSort,
      browse, loadMoreBrowse, openFolders, openContainingFolder, openNotesView,
      toggleMenu, patchLocalBook, adjustStatusCounts, setStatus, toggleFavorite, refreshRecentBooks,
    } = libraryStore;

    notesStore = createNotesCenterStore({
      Vue: window.Vue,
      libraryStore,
      showToast,
      openBookWithAnnotation: (bookObj, annoItem) => openBook(bookObj, annoItem),
    });

    const settingsStore = createSettingsStore({
      Vue: window.Vue,
      libraryStore,
      notesStore,
      showToast,
      getReaderHooks: () => ({
        reloadActiveAnnotations: async () => {
          if (reader.open && reader.book) {
            await loadBookAnnotations(reader.book);
          }
        },
      }),
    });

    /* ------------------------------ 阅读器状态 ------------------------------ */
    const readerThemes = READER_THEMES;
    const readerFonts = READER_FONTS;
    const readerWidthOptions = READER_WIDTH_OPTIONS;
    const annotationColors = ANNOTATION_COLORS;
    const prefs = reactive(loadReaderPrefs());
    const readerScrollEl = ref(null);
    const epubStageEl = ref(null);
    const epubOverlayEl = ref(null);
    const epubTouchMode = ref(
      typeof window !== "undefined" && window.matchMedia
        ? (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(hover: none)").matches)
        : false
    );
    const noteTextareaEl = ref(null);
    const reader = reactive({
      open: false,
      book: null,
      kind: "text",
      title: "",
      author: "",
      chapters: [],
      current: 0,
      total: 0,
      chapterTitle: "",
      content: "",
      mdRawHtml: "",
      mdHtml: "",
      mdToc: [],
      activeHeading: "",
      epubToc: [],
      epubCurrentCfi: "",
      epubCurrentHref: "",
      epubFixedLayout: false,
      epubIsTwoPage: false,
      epubSelecting: false,
      pdfToc: [],
      pdfScale: 1.0,
      pdfPageInput: 1,
      pdfRightPage: 0,
      pdfRendering: false,
      pdfNativeMode: false,
      pdfInvertManual: null,
      themePicked: false,
      chmInvert: false,
      loading: false,
      error: "",
      tocOpen: false,
      drawerTab: "toc",
      bookmarks: [],
      annotations: [],
      notesQuery: "",
      notesFilter: "all",
      currentScrollRatio: 0,
      currentBlock: -1,
      pageEndBlock: -1,
      page: 0,
      pages: 1,
      aaOpen: false,
      tocQuery: "",
      progress: 0,
      toolbarVisible: true,
      isFullscreen: false,
      resumeBanner: false,
      resumeBannerText: "已为您自动定位至上次阅读位置",
      pendingChapter: 0,
      pendingScroll: 0,
      chmWeb: false,
      chmInfo: null,
      chmPage: "",
      chmPageTitle: "",
      chmLoading: false,
      chmCanBack: false,
    });
    const annoUi = reactive({
      barOpen: false,
      activeId: "",
      editorOpen: false,
      editingId: "",
      draftColor: "red",
      draftQuote: "",
      draftNote: "",
      initialNote: "",
      draftLocator: null,
      draftLabel: "",
      draftProgress: 0,
      saving: false,
    });
    const pendingSelection = ref(null);
    let selectionSyncTimer = null;
    const chmFrameEl = ref(null);
    let chmHistoryStack = [];
    let chmNavigatingBack = false;
    let readerSaveTimer = null;
    let readerScrollRaf = 0;
    let readerLoadSeq = 0;

    function triggerResumeBanner(customText) {
      reader.resumeBannerText = customText || "已为您自动定位至上次阅读位置";
      reader.resumeBanner = true;
      clearTimeout(resumeBannerTimer);
      resumeBannerTimer = setTimeout(() => {
        reader.resumeBanner = false;
      }, 2500);
    }

      /* ==================================================================
         Apple Books 级多书签 (Bookmarks) 系统
         ================================================================== */
      const sortedBookmarks = computed(() => {
        const list = Array.isArray(reader.bookmarks) ? reader.bookmarks.slice() : [];
        return list.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
      });

      /* 判断当前阅读位置是否已存在书签 */
      const currentPositionBookmark = computed(() => {
        const list = reader.bookmarks || [];
        if (!list.length || !reader.open) return null;

        for (let i = 0; i < list.length; i++) {
          const bm = list[i];
          const loc = parseLocator(bm.locator);
          if (reader.kind === "pdf") {
            if (Number(loc.page || 0) === Number(reader.current || 1)) {
              return bm;
            }
          } else if (reader.kind === "epub") {
            if (loc.cfi && reader.epubCurrentCfi && loc.cfi === reader.epubCurrentCfi) {
              return bm;
            }
            if (!loc.cfi && loc.href && reader.epubCurrentHref && loc.href === reader.epubCurrentHref) {
              return bm;
            }
          } else if (reader.kind === "md") {
            const bmCh = Number.isInteger(loc.chapter) ? loc.chapter : Number(loc.chapter || 0);
            if (reader.total > 1 && bmCh !== reader.current) continue;
            if (Number.isInteger(loc.block)) {
              const endBlk = isPaged.value && reader.pageEndBlock >= reader.currentBlock ? reader.pageEndBlock : reader.currentBlock;
              if (loc.block >= reader.currentBlock && loc.block <= endBlk) return bm;
              continue;
            }
            const bmRatio = extractScrollRatio(loc);
            if (Math.abs(bmRatio - reader.currentScrollRatio) < 0.03) {
              return bm;
            }
          } else {
            const bmCh = Number.isInteger(loc.chapter) ? loc.chapter : Number(loc.chapter || 0);
            if (Number.isInteger(loc.block)) {
              const endBlk = isPaged.value && reader.pageEndBlock >= reader.currentBlock ? reader.pageEndBlock : reader.currentBlock;
              if (bmCh === reader.current && loc.block >= reader.currentBlock && loc.block <= endBlk) return bm;
              continue;
            }
            const bmRatio = extractScrollRatio(loc);
            if (bmCh === reader.current && Math.abs(bmRatio - reader.currentScrollRatio) < 0.04) {
              return bm;
            }
          }
        }
        return null;
      });

      /* 自动抓取当前视口首段前 50 字作为书签摘要 snippet */
      function extractViewportSnippet() {
        try {
          if (reader.kind === "text" || reader.kind === "md") {
            if (isPagedDom()) {
              const anchorNode = readerBlocks()[captureAnchor().block];
              const anchorText = anchorNode ? (anchorNode.textContent || "").trim().replace(/\s+/g, " ") : "";
              if (anchorText) return anchorText.slice(0, 50);
            }
            const container = readerScrollEl.value;
            if (container) {
              const containerRect = container.getBoundingClientRect();
              const topThreshold = containerRect.top + 56;
              const candidates = container.querySelectorAll("p, li, blockquote, h2, h3");
              for (let i = 0; i < candidates.length; i++) {
                const node = candidates[i];
                const rect = node.getBoundingClientRect();
                if (rect.bottom > topThreshold && (node.textContent || "").trim().length > 0) {
                  return (node.textContent || "").trim().replace(/\s+/g, " ").slice(0, 50);
                }
              }
            }
            if (reader.kind === "text" && readerParagraphs.value.length > 0) {
              return readerParagraphs.value[0].slice(0, 50);
            }
          } else if (reader.kind === "epub") {
            const mount = document.getElementById("epub-viewer-mount");
            const iframe = mount ? mount.querySelector("iframe") : null;
            if (iframe && iframe.contentDocument && iframe.contentDocument.body) {
              const rawText = (iframe.contentDocument.body.innerText || "").trim().replace(/\s+/g, " ");
              if (rawText) return rawText.slice(0, 50);
            }
            return (reader.chapterTitle || reader.title || "EPUB 书签").slice(0, 50);
          } else if (reader.kind === "pdf") {
            const matchedToc = reader.pdfToc.find((t) => t.page === reader.current);
            if (matchedToc && matchedToc.title) {
              return matchedToc.title.slice(0, 50);
            }
            return (reader.title + " · 第 " + (reader.current || 1) + " 页").slice(0, 50);
          }
        } catch (_e) {
          /* ignore */
        }
        return (reader.chapterTitle || reader.title || "").slice(0, 50);
      }

      function buildCurrentBookmarkLabel() {
        if (reader.kind === "pdf") {
          return "第 " + (reader.current || 1) + " 页";
        }
        if (reader.kind === "md") {
          const h = reader.mdToc.find((x) => x.id === reader.activeHeading);
          if (reader.total > 1) {
            return reader.chapterTitle || (h && h.text) || ("第 " + ((reader.current || 0) + 1) + " 章");
          }
          return h && h.text ? h.text : (reader.title || "Markdown");
        }
        if (reader.kind === "epub") {
          return reader.chapterTitle || ("进度 " + Math.round(reader.progress || 0) + "%");
        }
        return reader.chapterTitle || ("第 " + ((reader.current || 0) + 1) + " 章");
      }

      function buildCurrentLocatorObject() {
        const frac = Math.round(scrollFraction() * 10000) / 10000;
        if (reader.kind === "pdf") {
          return {
            type: "pdf",
            page: reader.current || 1,
            scale: reader.pdfScale || 1.25,
          };
        }
        if (reader.kind === "epub") {
          return {
            type: "epub",
            cfi: reader.epubCurrentCfi || "",
            href: reader.epubCurrentHref || "",
          };
        }
        if (reader.kind === "md") {
          return Object.assign({
            type: "md",
            chapter: reader.current || 0,
            scrollRatio: frac,
            scroll: frac,
            heading: reader.activeHeading || "",
          }, captureAnchor());
        }
        return Object.assign({
          type: "text",
          chapter: reader.current || 0,
          scrollRatio: frac,
          scroll: frac,
        }, captureAnchor());
      }

      async function toggleCurrentBookmark() {
        if (!reader.book || !reader.book.rel_key) return;
        const existing = currentPositionBookmark.value;
        if (existing) {
          await removeBookmark(existing);
          return;
        }
        try {
          const label = buildCurrentBookmarkLabel();
          const snippet = extractViewportSnippet();
          const locator = buildCurrentLocatorObject();
          const res = await postJson("/api/bookmarks", {
            action: "add",
            rel_key: reader.book.rel_key,
            title: label,
            label: label,
            snippet: snippet,
            locator: locator,
            progress: Number(reader.progress || 0),
          }, 10000);
          if (res && Array.isArray(res.bookmarks)) {
            reader.bookmarks = res.bookmarks;
            if (res.state) patchLocalBook(reader.book.rel_key, res.state);
          }
          showToast("🔖 已添加书签：" + label, "success");
        } catch (err) {
          showToast("添加书签失败：" + err.message, "error");
        }
      }

      async function removeBookmark(bm) {
        if (!reader.book || !bm || !bm.id) return;
        try {
          const res = await postJson("/api/bookmarks", {
            action: "remove",
            rel_key: reader.book.rel_key,
            id: bm.id,
          }, 10000);
          if (res && Array.isArray(res.bookmarks)) {
            reader.bookmarks = res.bookmarks;
            if (res.state) patchLocalBook(reader.book.rel_key, res.state);
          }
          showToast("已移除书签", "info");
        } catch (err) {
          showToast("删除书签失败：" + err.message, "error");
        }
      }

      async function jumpToBookmark(bm) {
        if (!bm || !reader.open) return;
        if (window.innerWidth <= 820) {
          reader.tocOpen = false;
        }
        const loc = parseLocator(bm.locator);
        isRestoringProgress = true;
        try {
          if (reader.kind === "pdf") {
            const targetPage = clamp(Number(loc.page) || 1, 1, reader.total || 1);
            await renderPdfPage(targetPage);
          } else if (reader.kind === "epub") {
            if (epubRenditionInstance) {
              const target = loc.cfi || loc.href || "";
              if (target) await epubRenditionInstance.display(target);
            }
          } else if (reader.kind === "md") {
            const ch = Number.isInteger(loc.chapter) ? loc.chapter : Number(loc.chapter || 0);
            if (reader.total > 1 && ch !== reader.current) {
              await loadMarkdown(ch, loc, true);
            } else {
              await nextTick();
              restorePosition(loc);
              updateReaderProgress();
            }
          } else {
            const ch = Number.isInteger(loc.chapter) ? loc.chapter : Number(loc.chapter || 0);
            if (ch !== reader.current) {
              await loadChapter(ch, loc, true);
            } else {
              await nextTick();
              restorePosition(loc);
              updateReaderProgress();
            }
          }
          triggerResumeBanner("已跳转至书签：" + (bm.label || bm.title || ""));
        } finally {
          isRestoringProgress = false;
          scheduleSave();
        }
      }

      function formatBookmarkTime(ts) {
        if (!ts) return "";
        try {
          const d = new Date(Number(ts) * 1000);
          const pad = (n) => (n < 10 ? "0" + n : String(n));
          return (
            d.getFullYear() +
            "-" +
            pad(d.getMonth() + 1) +
            "-" +
            pad(d.getDate()) +
            " " +
            pad(d.getHours()) +
            ":" +
            pad(d.getMinutes())
          );
        } catch (_e) {
          return "";
        }
      }

      /* ==================================================================
         Phase 7 · 划重点标记与笔记系统（TXT / UMD / MD / EPUB / PDF 全格式）
         ================================================================== */
      const canAnnotateCurrentBook = computed(() => {
        if (!reader.open || !reader.book || reader.chmWeb) return false;
        if (reader.kind === "pdf" && reader.pdfNativeMode) return false;
        if (reader.kind === "epub" && reader.epubFixedLayout) return false;
        return true;
      });

      const hasPendingSelection = computed(() => Boolean(pendingSelection.value && pendingSelection.value.quote));

      const activeAnnoObj = computed(() => {
        if (!annoUi.activeId) return null;
        return (reader.annotations || []).find((a) => a.id === annoUi.activeId) || null;
      });

      const activeAnnoColor = computed(() => {
        if (activeAnnoObj.value && activeAnnoObj.value.color) return activeAnnoObj.value.color;
        return prefs.highlightColor || "red";
      });

      const notesOnlyCount = computed(() =>
        (reader.annotations || []).filter((a) => String(a.note || "").trim().length > 0).length
      );

      const filteredAnnotations = computed(() => {
        let list = Array.isArray(reader.annotations) ? reader.annotations.slice() : [];
        if (reader.notesFilter === "notes") {
          list = list.filter((a) => String(a.note || "").trim().length > 0);
        }
        const q = (reader.notesQuery || "").trim().toLowerCase();
        if (q) {
          list = list.filter((a) =>
            String(a.quote || "").toLowerCase().includes(q) ||
            String(a.note || "").toLowerCase().includes(q) ||
            String(a.label || "").toLowerCase().includes(q)
          );
        }
        return list.sort((a, b) => Number(b.updated_at || b.created_at || 0) - Number(a.updated_at || a.created_at || 0));
      });

      function annotationColorLabel(key) {
        const found = ANNOTATION_COLORS.find((c) => c.key === key);
        return found ? found.label : "粉红（默认）";
      }

      function copyTextToClipboard(text) {
        return copyTextUtil(text, showToast);
      }

      function clearAllWindowSelections() {
        try {
          const s = window.getSelection ? window.getSelection() : null;
          if (s && s.removeAllRanges) s.removeAllRanges();
        } catch (_e) { /* ignore */ }
        try {
          if (epubRenditionInstance && typeof epubRenditionInstance.getContents === "function") {
            (epubRenditionInstance.getContents() || []).forEach((c) => {
              const s = c && c.window && c.window.getSelection ? c.window.getSelection() : null;
              if (s && s.removeAllRanges) s.removeAllRanges();
            });
          }
        } catch (_e) { /* ignore */ }
        pendingSelection.value = null;
        reader.epubSelecting = false;
      }

      function closeAnnoBar() {
        annoUi.barOpen = false;
        annoUi.activeId = "";
      }

      function closeNoteEditor() {
        annoUi.editorOpen = false;
        annoUi.editingId = "";
        annoUi.draftNote = "";
        annoUi.initialNote = "";
        annoUi.draftQuote = "";
        annoUi.draftLocator = null;
      }

      function requestCloseNoteEditor() {
        if (!annoUi.editorOpen) return;
        const dirty = String(annoUi.draftNote || "") !== String(annoUi.initialNote || "");
        if (dirty && String(annoUi.draftNote || "").trim().length > 0) {
          if (!window.confirm("当前笔记内容尚未保存，确定放弃修改吗？")) {
            return;
          }
        }
        closeNoteEditor();
      }

      function openExistingAnnotationBar(annoId) {
        if (!annoId) return;
        const found = (reader.annotations || []).find((a) => a.id === annoId);
        if (!found) return;
        reader.aaOpen = false;
        reader.toolbarVisible = true;
        annoUi.activeId = found.id;
        annoUi.barOpen = true;
      }

      /* 计算 node 内某点到容器起点的纯文本字符偏移 */
      function getTextOffsetInRoot(rootEl, targetNode, targetOffset) {
        try {
          const r = document.createRange();
          r.setStart(rootEl, 0);
          r.setEnd(targetNode, targetOffset);
          return r.toString().length;
        } catch (_e) {
          return 0;
        }
      }

      function normalizePdfRects(range, slotEl) {
        const slotRect = slotEl.getBoundingClientRect();
        if (!slotRect || slotRect.width <= 0 || slotRect.height <= 0) return [];
        const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
        const norm = [];
        for (let i = 0; i < rawRects.length; i++) {
          const r = rawRects[i];
          const x = clamp((r.left - slotRect.left) / slotRect.width, 0, 1);
          const y = clamp((r.top - slotRect.top) / slotRect.height, 0, 1);
          const x2 = clamp((r.right - slotRect.left) / slotRect.width, 0, 1);
          const y2 = clamp((r.bottom - slotRect.top) / slotRect.height, 0, 1);
          const w = x2 - x;
          const h = y2 - y;
          if (w < 0.002 || h < 0.002) continue;
          norm.push({ x, y, w, h });
        }
        /* 合并同行紧邻碎块，减少 DOM 数量并让高亮色块圆润连续 */
        norm.sort((a, b) => (Math.abs(a.y - b.y) < 0.008 ? a.x - b.x : a.y - b.y));
        const merged = [];
        for (let i = 0; i < norm.length; i++) {
          const cur = norm[i];
          const prev = merged.length ? merged[merged.length - 1] : null;
          if (
            prev &&
            Math.abs(prev.y - cur.y) < Math.max(prev.h, cur.h) * 0.55 &&
            Math.abs(prev.h - cur.h) < Math.max(prev.h, cur.h) * 0.65 &&
            cur.x <= prev.x + prev.w + 0.012
          ) {
            const nx = Math.min(prev.x, cur.x);
            const ny = Math.min(prev.y, cur.y);
            const nx2 = Math.max(prev.x + prev.w, cur.x + cur.w);
            const ny2 = Math.max(prev.y + prev.h, cur.y + cur.h);
            prev.x = nx;
            prev.y = ny;
            prev.w = nx2 - nx;
            prev.h = ny2 - ny;
          } else {
            merged.push({
              x: Math.round(cur.x * 10000) / 10000,
              y: Math.round(cur.y * 10000) / 10000,
              w: Math.round(cur.w * 10000) / 10000,
              h: Math.round(cur.h * 10000) / 10000,
            });
          }
        }
        return merged.map((m) => ({
          x: Math.round(m.x * 10000) / 10000,
          y: Math.round(m.y * 10000) / 10000,
          w: Math.round(m.w * 10000) / 10000,
          h: Math.round(m.h * 10000) / 10000,
        }));
      }

      /* 从当前主文档捕获 TXT / MD / PDF 的精确选区快照 */
      function captureCurrentWindowSelection() {
        if (!canAnnotateCurrentBook.value) return null;
        if (reader.kind === "epub") {
          return captureCurrentEpubSelection();
        }
        const sel = window.getSelection ? window.getSelection() : null;
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
        const quote = String(sel.toString() || "").replace(/\r\n?/g, "\n").trim();
        if (!quote) return null;
        const range = sel.getRangeAt(0);

        if (reader.kind === "text") {
          const pageEl = readerScrollEl.value ? readerScrollEl.value.querySelector(".text-page") : null;
          if (!pageEl || !pageEl.contains(range.commonAncestorContainer)) return null;
          const paras = Array.from(pageEl.querySelectorAll("p[data-para-idx]"));
          if (!paras.length) return null;

          const findParaEl = (node) => {
            const el = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
            return el && el.closest ? el.closest("p[data-para-idx]") : null;
          };
          let sParaEl = findParaEl(range.startContainer);
          let eParaEl = findParaEl(range.endContainer);
          let startOffset = 0;
          let endOffset = 0;

          if (!sParaEl) {
            sParaEl = paras.find((p) => range.intersectsNode(p));
            startOffset = 0;
          } else {
            startOffset = getTextOffsetInRoot(sParaEl, range.startContainer, range.startOffset);
          }
          if (!eParaEl) {
            for (let i = paras.length - 1; i >= 0; i--) {
              if (range.intersectsNode(paras[i])) {
                eParaEl = paras[i];
                break;
              }
            }
            endOffset = eParaEl ? (eParaEl.textContent || "").length : 0;
          } else {
            endOffset = getTextOffsetInRoot(eParaEl, range.endContainer, range.endOffset);
          }
          if (!sParaEl || !eParaEl) return null;
          let startPara = Number(sParaEl.getAttribute("data-para-idx"));
          let endPara = Number(eParaEl.getAttribute("data-para-idx"));
          if (startPara > endPara || (startPara === endPara && startOffset > endOffset)) {
            const tp = startPara; startPara = endPara; endPara = tp;
            const to = startOffset; startOffset = endOffset; endOffset = to;
          }
          if (startPara === endPara && startOffset === endOffset) return null;

          return {
            kind: "text",
            quote: quote,
            label: buildCurrentBookmarkLabel(),
            progress: Number(reader.progress || 0),
            locator: {
              type: "text",
              chapter: reader.current || 0,
              startPara: startPara,
              startOffset: startOffset,
              endPara: endPara,
              endOffset: endOffset,
              block: startPara + 1,
              blockOffset: 0,
            },
          };
        }

        if (reader.kind === "md") {
          const mdEl = readerScrollEl.value ? (readerScrollEl.value.querySelector(".md-content-host") || readerScrollEl.value.querySelector(".markdown-body")) : null;
          if (!mdEl || !mdEl.contains(range.commonAncestorContainer)) return null;
          let start = getTextOffsetInRoot(mdEl, range.startContainer, range.startOffset);
          let end = getTextOffsetInRoot(mdEl, range.endContainer, range.endOffset);
          if (start > end) { const t = start; start = end; end = t; }
          if (start === end) return null;
          const blocks = readerBlocks();
          let blockIdx = 0;
          for (let i = 0; i < blocks.length; i++) {
            if (range.intersectsNode(blocks[i])) { blockIdx = i; break; }
          }
          return {
            kind: "md",
            quote: quote,
            label: buildCurrentBookmarkLabel(),
            progress: Number(reader.progress || 0),
            locator: {
              type: "md",
              chapter: reader.current || 0,
              start: start,
              end: end,
              block: blockIdx,
              blockOffset: 0,
            },
          };
        }

        if (reader.kind === "pdf") {
          const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
          const textLayer = startEl && startEl.closest ? startEl.closest(".pdf-text-layer") : null;
          if (!textLayer) return null;
          const slotEl = textLayer.closest(".pdf-page-slot");
          if (!slotEl) return null;
          const pageNum = Number(textLayer.getAttribute("data-pdf-page") || reader.current || 1);
          const rects = normalizePdfRects(range, slotEl);
          if (!rects.length) return null;
          const topVal = rects.reduce((minY, r) => Math.min(minY, r.y), 1);
          return {
            kind: "pdf",
            quote: quote,
            label: "第 " + pageNum + " 页",
            progress: Math.round((pageNum / Math.max(reader.total || 1, 1)) * 1000) / 10,
            locator: {
              type: "pdf",
              page: pageNum,
              top: Math.round(topVal * 10000) / 10000,
              rects: rects,
            },
          };
        }
        return null;
      }

      function captureCurrentEpubSelection() {
        if (!epubRenditionInstance || typeof epubRenditionInstance.getContents !== "function") return null;
        const list = epubRenditionInstance.getContents() || [];
        for (let i = 0; i < list.length; i++) {
          const c = list[i];
          if (!c || !c.window || !c.document) continue;
          const sel = c.window.getSelection ? c.window.getSelection() : null;
          if (!sel || sel.rangeCount === 0 || sel.isCollapsed) continue;
          const quote = String(sel.toString() || "").replace(/\r\n?/g, "\n").trim();
          if (!quote) continue;
          const range = sel.getRangeAt(0);
          let cfi = "";
          try {
            cfi = typeof c.cfiFromRange === "function" ? c.cfiFromRange(range) : "";
          } catch (_e) {
            cfi = "";
          }
          if (!cfi) continue;
          return {
            kind: "epub",
            quote: quote,
            label: buildCurrentBookmarkLabel(),
            progress: Number(reader.progress || 0),
            locator: {
              type: "epub",
              cfi: cfi,
              href: reader.epubCurrentHref || "",
            },
          };
        }
        return null;
      }

      /* 全局选区监听：仅缓存选区并滑出顶部工具栏，绝不自动弹出标记/笔记气泡 */
      function handleSelectionChangeNow(epubSnap) {
        if (!canAnnotateCurrentBook.value || annoUi.editorOpen) return;
        const activeTag = (document.activeElement && document.activeElement.tagName) || "";
        if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;
        const snap = epubSnap !== undefined ? epubSnap : captureCurrentWindowSelection();
        if (snap && snap.quote) {
          pendingSelection.value = snap;
          if (!reader.toolbarVisible) {
            reader.toolbarVisible = true;
          }
        }
      }

      function onDocumentSelectionChange() {
        if (!reader.open || reader.kind === "epub") return;
        clearTimeout(selectionSyncTimer);
        selectionSyncTimer = setTimeout(() => {
          handleSelectionChangeNow(undefined);
        }, 65);
      }

      function getEffectiveSelectionSnapshot() {
        const live = captureCurrentWindowSelection();
        if (live && live.quote) {
          pendingSelection.value = live;
          return live;
        }
        return pendingSelection.value;
      }

      /* 加载当前书籍的全部标记与笔记 */
      async function loadBookAnnotations(book) {
        if (!book || !book.rel_key) return;
        const targetKey = book.rel_key;
        try {
          const url = "/api/annotations?path=" + encodeURIComponent(targetKey) + "&title=" + encodeURIComponent(book.title || "");
          const res = await apiFetch(url, null, 8000);
          if (res && Array.isArray(res.annotations) && reader.book && reader.book.rel_key === targetKey) {
            reader.annotations = res.annotations;
            refreshCurrentFormatAnnotations(true);
          }
        } catch (_e) { /* ignore */ }
      }

      /* 同步刷新当前格式正文上的高亮显示 */
      function refreshCurrentFormatAnnotations(preserveScroll) {
        if (!reader.open) return;
        if (reader.kind === "md") {
          rebuildMarkdownWithAnnotations(Boolean(preserveScroll));
        } else if (reader.kind === "epub") {
          syncEpubAnnotations();
        } else if (reader.kind === "pdf" && !reader.pdfNativeMode) {
          refreshPdfHighlightLayers();
        }
      }

      async function saveAnnotationToServer(action, payload) {
        if (!reader.book || !reader.book.rel_key) return null;
        const reqBody = Object.assign({
          action: action,
          rel_key: reader.book.rel_key,
          book_title: reader.title || reader.book.title || "",
        }, payload || {});
        const prevLen = (reader.annotations || []).length;
        const res = await postJson("/api/annotations", reqBody, 12000);
        if (res && Array.isArray(res.annotations)) {
          reader.annotations = res.annotations;
          refreshCurrentFormatAnnotations(true);
          if (reader.book && reader.book.rel_key) {
            const nextLen = res.annotations.length;
            patchBookAnnotationCount(reader.book.rel_key, nextLen);
            if (prevLen === 0 && nextLen > 0) serverCounts.noted_books += 1;
            else if (prevLen > 0 && nextLen === 0) serverCounts.noted_books = Math.max(0, serverCounts.noted_books - 1);
          }
        }
        return res;
      }

      /* 顶栏「标记」按钮点击：有选中文字则立刻按默认色高亮并展开颜色/复制操作条；无选中文字则展开/收起色盘 */
      async function onHighlightBtnClick() {
        if (!canAnnotateCurrentBook.value) return;
        reader.aaOpen = false;
        const snap = getEffectiveSelectionSnapshot();
        if (snap && snap.quote && snap.locator) {
          try {
            const colorKey = prefs.highlightColor || "red";
            const res = await saveAnnotationToServer("add", {
              color: colorKey,
              quote: snap.quote,
              note: "",
              label: snap.label || buildCurrentBookmarkLabel(),
              locator: snap.locator,
              progress: snap.progress !== undefined ? snap.progress : Number(reader.progress || 0),
            });
            clearAllWindowSelections();
            if (res && res.annotation && res.annotation.id) {
              annoUi.activeId = res.annotation.id;
              annoUi.barOpen = true;
            }
            showToast("已标记（" + annotationColorLabel(colorKey) + "）", "success");
          } catch (err) {
            showToast("保存标记失败：" + err.message, "error");
          }
          return;
        }
        annoUi.barOpen = !annoUi.barOpen;
      }

      /* 顶栏「笔记」按钮点击：有选中文字则打开笔记编辑框（保存时自动标色+落盘）；若已聚焦标记则编辑该条 */
      function onNoteBtnClick() {
        if (!canAnnotateCurrentBook.value) return;
        reader.aaOpen = false;
        const snap = getEffectiveSelectionSnapshot();
        if (snap && snap.quote && snap.locator) {
          annoUi.barOpen = false;
          annoUi.editingId = "";
          annoUi.draftColor = prefs.highlightColor || "red";
          annoUi.draftQuote = snap.quote;
          annoUi.draftNote = "";
          annoUi.initialNote = "";
          annoUi.draftLocator = snap.locator;
          annoUi.draftLabel = snap.label || buildCurrentBookmarkLabel();
          annoUi.draftProgress = snap.progress !== undefined ? snap.progress : Number(reader.progress || 0);
          annoUi.editorOpen = true;
          nextTick(() => {
            if (noteTextareaEl.value) noteTextareaEl.value.focus();
          });
          return;
        }
        if (activeAnnoObj.value) {
          openNoteEditorForExisting(activeAnnoObj.value);
          return;
        }
        showToast("请先选中一段文字，再点击「笔记」", "info");
      }

      function openNoteEditorFromBar() {
        if (activeAnnoObj.value) {
          openNoteEditorForExisting(activeAnnoObj.value);
        } else {
          onNoteBtnClick();
        }
      }

      function openNoteEditorForExisting(item) {
        if (!item) return;
        annoUi.barOpen = false;
        annoUi.activeId = item.id;
        annoUi.editingId = item.id;
        annoUi.draftColor = item.color || "red";
        annoUi.draftQuote = item.quote || "";
        annoUi.draftNote = item.note || "";
        annoUi.initialNote = item.note || "";
        annoUi.draftLocator = item.locator || null;
        annoUi.draftLabel = item.label || "";
        annoUi.draftProgress = Number(item.progress || 0);
        annoUi.editorOpen = true;
        nextTick(() => {
          if (noteTextareaEl.value) noteTextareaEl.value.focus();
        });
      }

      async function pickAnnotationColor(colorKey) {
        prefs.highlightColor = colorKey;
        if (activeAnnoObj.value) {
          try {
            await saveAnnotationToServer("update", {
              id: activeAnnoObj.value.id,
              color: colorKey,
            });
            showToast("已切换为" + annotationColorLabel(colorKey), "success");
          } catch (err) {
            showToast("修改颜色失败：" + err.message, "error");
          }
          return;
        }
        const snap = getEffectiveSelectionSnapshot();
        if (snap && snap.quote && snap.locator) {
          await onHighlightBtnClick();
        } else {
          showToast("默认标记颜色已设为" + annotationColorLabel(colorKey), "info");
        }
      }

      async function saveNoteEditor() {
        if (annoUi.saving) return;
        annoUi.saving = true;
        try {
          prefs.highlightColor = annoUi.draftColor || "red";
          if (annoUi.editingId) {
            await saveAnnotationToServer("update", {
              id: annoUi.editingId,
              color: annoUi.draftColor || "red",
              note: annoUi.draftNote || "",
            });
            showToast("笔记已更新（同步更新 .md）", "success");
          } else {
            const res = await saveAnnotationToServer("add", {
              color: annoUi.draftColor || "red",
              quote: annoUi.draftQuote || "",
              note: annoUi.draftNote || "",
              label: annoUi.draftLabel || buildCurrentBookmarkLabel(),
              locator: annoUi.draftLocator || {},
              progress: annoUi.draftProgress,
            });
            clearAllWindowSelections();
            if (res && res.annotation && res.annotation.id) {
              annoUi.activeId = res.annotation.id;
            }
            showToast("标记与笔记已保存（已生成 .md）", "success");
          }
          closeNoteEditor();
        } catch (err) {
          showToast("保存笔记失败：" + err.message, "error");
        } finally {
          annoUi.saving = false;
        }
      }

      async function removeAnnotation(item) {
        if (!item || !item.id) return;
        try {
          await saveAnnotationToServer("remove", { id: item.id });
          if (annoUi.activeId === item.id) closeAnnoBar();
          if (annoUi.editingId === item.id) closeNoteEditor();
          showToast("已移除标记与笔记", "info");
        } catch (err) {
          showToast("删除失败：" + err.message, "error");
        }
      }

      async function deleteActiveAnnotation() {
        if (activeAnnoObj.value) {
          await removeAnnotation(activeAnnoObj.value);
        }
      }

      async function deleteEditingAnnotation() {
        if (!annoUi.editingId) return;
        const found = (reader.annotations || []).find((a) => a.id === annoUi.editingId);
        if (found) await removeAnnotation(found);
        else closeNoteEditor();
      }

      function copyActiveText() {
        if (activeAnnoObj.value && activeAnnoObj.value.quote) {
          copyTextToClipboard(activeAnnoObj.value.quote);
          return;
        }
        const snap = getEffectiveSelectionSnapshot();
        if (snap && snap.quote) {
          copyTextToClipboard(snap.quote);
          return;
        }
        showToast("当前没有可复制的选中文字", "info");
      }

      /* ---------------- TXT 段落级精确高亮渲染（响应式安全转义） ---------------- */
      function renderAnnotatedParagraph(para, paraIdx) {
        const text = String(para || "");
        const len = text.length;
        if (!len) return "";
        const annos = reader.annotations || [];
        const spans = [];
        for (let i = 0; i < annos.length; i++) {
          const a = annos[i];
          const loc = a && a.locator ? a.locator : null;
          if (!loc || loc.type !== "text") continue;
          if (Number(loc.chapter) !== Number(reader.current)) continue;
          const sp = Number(loc.startPara);
          const ep = Number(loc.endPara);
          if (Number.isNaN(sp) || Number.isNaN(ep)) continue;
          if (paraIdx < sp || paraIdx > ep) continue;
          const s = clamp(paraIdx === sp ? Number(loc.startOffset || 0) : 0, 0, len);
          const e = clamp(paraIdx === ep ? Number(loc.endOffset || len) : len, 0, len);
          if (s >= e) continue;
          spans.push({
            s: s,
            e: e,
            id: a.id,
            color: a.color || "red",
            hasNote: Boolean(String(a.note || "").trim()),
            isTailPara: paraIdx === ep,
            ts: Number(a.updated_at || a.created_at || 0),
          });
        }
        if (!spans.length) return escapeHtml(text);

        const cuts = new Set([0, len]);
        spans.forEach((sp) => { cuts.add(sp.s); cuts.add(sp.e); });
        const pts = Array.from(cuts).sort((a, b) => a - b);

        let html = "";
        for (let i = 0; i < pts.length - 1; i++) {
          const segS = pts[i];
          const segE = pts[i + 1];
          if (segS >= segE) continue;
          const segText = escapeHtml(text.slice(segS, segE));
          let hit = null;
          for (let j = 0; j < spans.length; j++) {
            const sp = spans[j];
            if (sp.s <= segS && sp.e >= segE) {
              if (!hit || sp.ts >= hit.ts) hit = sp;
            }
          }
          if (!hit) {
            html += segText;
          } else {
            const tailClass = (hit.hasNote && hit.isTailPara && segE === hit.e) ? " rbook-hl-note-tail" : "";
            html +=
              '<mark class="rbook-hl rbook-hl-' + escapeHtml(hit.color) + tailClass +
              '" data-anno-id="' + escapeHtml(hit.id) + '">' + segText + "</mark>";
          }
        }
        return html;
      }

      /* ---------------- Markdown 非破坏性离屏 DOM 高亮包裹 ---------------- */
      function rebuildMarkdownWithAnnotations(preservePos) {
        if (reader.kind !== "md" || !reader.mdRawHtml) return;
        const anchor = preservePos
          ? ((isPagedDom() && pagedAnchor && Number.isInteger(pagedAnchor.block)) ? Object.assign({}, pagedAnchor) : captureAnchor())
          : null;

        const mdAnnos = (reader.annotations || []).filter((a) => {
          if (!a || !a.locator || a.locator.type !== "md") return false;
          if (reader.total > 1) {
            const ch = Number.isInteger(a.locator.chapter) ? a.locator.chapter : Number(a.locator.chapter || 0);
            return ch === (reader.current || 0);
          }
          return true;
        });
        if (!mdAnnos.length) {
          reader.mdHtml = reader.mdRawHtml;
        } else {
          const doc = document.implementation.createHTMLDocument("");
          const box = doc.createElement("div");
          box.innerHTML = reader.mdRawHtml;

          const walker = doc.createTreeWalker(box, NodeFilter.SHOW_TEXT, null);
          const textNodes = [];
          let fullText = "";
          let curNode = walker.nextNode();
          while (curNode) {
            const val = curNode.nodeValue || "";
            if (val.length > 0) {
              textNodes.push({ node: curNode, start: fullText.length, end: fullText.length + val.length });
              fullText += val;
            }
            curNode = walker.nextNode();
          }

          /* 计算每个标注的精确全局区间（偏移偏差时使用 quote 校准） */
          const ranges = [];
          mdAnnos.forEach((a) => {
            let s = Number(a.locator.start);
            let e = Number(a.locator.end);
            const q = String(a.quote || "").trim();
            if (Number.isNaN(s) || Number.isNaN(e) || s < 0 || e <= s || e > fullText.length) {
              if (q) {
                const idx = fullText.indexOf(q);
                if (idx >= 0) { s = idx; e = idx + q.length; }
              }
            } else if (q && fullText.slice(s, e).replace(/\s+/g, "") !== q.replace(/\s+/g, "")) {
              const near = fullText.indexOf(q, Math.max(0, s - 120));
              if (near >= 0) { s = near; e = near + q.length; }
            }
            if (!Number.isNaN(s) && !Number.isNaN(e) && e > s && s >= 0 && e <= fullText.length) {
              ranges.push({
                s: s,
                e: e,
                id: a.id,
                color: a.color || "red",
                hasNote: Boolean(String(a.note || "").trim()),
                ts: Number(a.updated_at || a.created_at || 0),
              });
            }
          });

          if (ranges.length > 0) {
            textNodes.forEach((tn) => {
              const overlapping = ranges.filter((r) => r.s < tn.end && r.e > tn.start);
              if (!overlapping.length) return;
              const val = tn.node.nodeValue || "";
              const cuts = new Set([0, val.length]);
              overlapping.forEach((r) => {
                cuts.add(clamp(r.s - tn.start, 0, val.length));
                cuts.add(clamp(r.e - tn.start, 0, val.length));
              });
              const pts = Array.from(cuts).sort((a, b) => a - b);
              const frag = doc.createDocumentFragment();
              for (let i = 0; i < pts.length - 1; i++) {
                const ls = pts[i];
                const le = pts[i + 1];
                if (ls >= le) continue;
                const gs = tn.start + ls;
                const ge = tn.start + le;
                let hit = null;
                for (let j = 0; j < overlapping.length; j++) {
                  const r = overlapping[j];
                  if (r.s <= gs && r.e >= ge) {
                    if (!hit || r.ts >= hit.ts) hit = r;
                  }
                }
                const piece = val.slice(ls, le);
                if (!hit) {
                  frag.appendChild(doc.createTextNode(piece));
                } else {
                  const mark = doc.createElement("mark");
                  const isTail = hit.hasNote && ge === hit.e;
                  mark.className = "rbook-hl rbook-hl-" + hit.color + (isTail ? " rbook-hl-note-tail" : "");
                  mark.setAttribute("data-anno-id", hit.id);
                  mark.textContent = piece;
                  frag.appendChild(mark);
                }
              }
              if (tn.node.parentNode) tn.node.parentNode.replaceChild(frag, tn.node);
            });
          }
          reader.mdHtml = box.innerHTML;
        }

        if (preservePos && anchor && anchor.block !== undefined) {
          nextTick(() => {
            scrollToAnchor(anchor.block, anchor.blockOffset);
            updateReaderProgress();
          });
        }
      }

      /* ---------------- EPUB 高亮同步与 iframe 内部选字/翻页交互 ---------------- */
      function epubSvgStylesForColor(colorKey) {
        const dark = readerThemeObj.value && readerThemeObj.value.dark;
        const map = dark
          ? {
              red: { fill: "#ff6982", "fill-opacity": "0.34" },
              yellow: { fill: "#ffd232", "fill-opacity": "0.28" },
              green: { fill: "#62d478", "fill-opacity": "0.28" },
              blue: { fill: "#5ac4fa", "fill-opacity": "0.30" },
              purple: { fill: "#c482f8", "fill-opacity": "0.30" },
              underline: { stroke: "#ff6961", "stroke-width": "2.2", "stroke-opacity": "0.95", fill: "none" },
            }
          : {
              red: { fill: "#ff6682", "fill-opacity": "0.36" },
              yellow: { fill: "#ffd60a", "fill-opacity": "0.42" },
              green: { fill: "#69db7c", "fill-opacity": "0.38" },
              blue: { fill: "#5ac8fa", "fill-opacity": "0.36" },
              purple: { fill: "#bf7af0", "fill-opacity": "0.32" },
              underline: { stroke: "#ff3b30", "stroke-width": "2.2", "stroke-opacity": "0.92", fill: "none" },
            };
        return map[colorKey] || map.red;
      }

      function clearEpubRenderedAnnotations() {
        if (!epubRenditionInstance || !epubRenditionInstance.annotations) {
          epubRenderedAnnos.clear();
          return;
        }
        epubRenderedAnnos.forEach((meta) => {
          try {
            epubRenditionInstance.annotations.remove(meta.cfi, meta.type);
          } catch (_e) { /* ignore */ }
        });
        epubRenderedAnnos.clear();
      }

      function findEpubAnnotationAtViewportPoint(vx, vy) {
        if (!epubRenditionInstance || typeof epubRenditionInstance.views !== "function") return "";
        try {
          const views = epubRenditionInstance.views() || [];
          for (let i = 0; i < views.length; i++) {
            const v = views[i];
            const svg = v && v.pane ? v.pane.element : null;
            if (!svg) continue;
            const groups = svg.querySelectorAll("g[data-id]");
            for (let g = groups.length - 1; g >= 0; g--) {
              const aid = groups[g].getAttribute("data-id") || "";
              if (!aid) continue;
              const rects = groups[g].querySelectorAll("rect");
              for (let r = 0; r < rects.length; r++) {
                const b = rects[r].getBoundingClientRect();
                if (vx >= b.left - 4 && vx <= b.right + 4 && vy >= b.top - 4 && vy <= b.bottom + 4) {
                  return aid;
                }
              }
            }
          }
        } catch (_e) { /* ignore */ }
        return "";
      }

      function resolveEpubRelativeHref(baseHref, relHref) {
        const raw = String(relHref || "").trim();
        if (!raw) return "";
        if (raw.startsWith("#")) {
          return String(baseHref || "").split("#")[0] + raw;
        }
        const parts = String(baseHref || "").split("#")[0].split("/");
        parts.pop();
        const relParts = raw.split("#");
        const pathSegs = relParts[0].split("/");
        for (let i = 0; i < pathSegs.length; i++) {
          const s = pathSegs[i];
          if (!s || s === ".") continue;
          if (s === "..") parts.pop();
          else parts.push(s);
        }
        return parts.join("/") + (relParts.length > 1 ? "#" + relParts.slice(1).join("#") : "");
      }

      function findEpubContentAtViewportPoint(vx, vy) {
        if (!epubRenditionInstance || typeof epubRenditionInstance.getContents !== "function") return null;
        const list = epubRenditionInstance.getContents() || [];
        for (let i = 0; i < list.length; i++) {
          const c = list[i];
          if (!c || !c.window || !c.document) continue;
          const frameEl = c.window.frameElement;
          if (!frameEl) continue;
          const r = frameEl.getBoundingClientRect();
          if (vx >= r.left && vx <= r.right && vy >= r.top && vy <= r.bottom) {
            return { contents: c, doc: c.document, win: c.window, ix: vx - r.left, iy: vy - r.top };
          }
        }
        return null;
      }

      function findEpubLinkAtViewportPoint(vx, vy) {
        const hit = findEpubContentAtViewportPoint(vx, vy);
        if (!hit) return null;
        try {
          const el = hit.doc.elementFromPoint(hit.ix, hit.iy);
          const a = el && el.closest ? el.closest("a[href]") : null;
          if (!a) return null;
          const rawHref = (a.getAttribute("href") || "").trim();
          if (!rawHref) return null;
          if (/^(https?:|mailto:)/i.test(rawHref)) {
            return { external: true, href: rawHref };
          }
          const baseHref = (hit.contents.section && hit.contents.section.href) || reader.epubCurrentHref || "";
          return { external: false, href: resolveEpubRelativeHref(baseHref, rawHref) };
        } catch (_e) {
          return null;
        }
      }

      function tryStartEpubSelectionAtPoint(vx, vy) {
        if (epubIsFixedLayout || annoUi.editorOpen) return false;
        const hit = findEpubContentAtViewportPoint(vx, vy);
        if (!hit || typeof hit.doc.caretRangeFromPoint !== "function") return false;
        try {
          const probes = [
            [hit.ix, hit.iy],
            [hit.ix - 10, hit.iy],
            [hit.ix + 10, hit.iy],
            [hit.ix, hit.iy - 8],
            [hit.ix, hit.iy + 8],
          ];
          let range = null;
          for (let i = 0; i < probes.length; i++) {
            const cand = hit.doc.caretRangeFromPoint(probes[i][0], probes[i][1]);
            if (cand && cand.startContainer && cand.startContainer.nodeType === 3 && (cand.startContainer.nodeValue || "").trim().length > 0) {
              range = cand;
              break;
            }
          }
          if (!range) return false;
          const node = range.startContainer;
          const text = node.nodeValue || "";
          const len = text.length;
          if (!len) return false;
          const off = clamp(range.startOffset, 0, len);
          let s = off;
          let e = off;
          if (/[A-Za-z0-9_-]/.test(text.charAt(Math.min(off, len - 1)))) {
            while (s > 0 && /[A-Za-z0-9_-]/.test(text.charAt(s - 1))) s--;
            while (e < len && /[A-Za-z0-9_-]/.test(text.charAt(e))) e++;
          } else {
            s = Math.max(0, off - 1);
            e = Math.min(len, off + 2);
            if (s === e && s > 0) s--;
            if (s === e && e < len) e++;
          }
          if (s >= e || !text.slice(s, e).trim()) return false;
          const selRange = hit.doc.createRange();
          selRange.setStart(node, s);
          selRange.setEnd(node, e);
          const sel = hit.win.getSelection ? hit.win.getSelection() : null;
          if (!sel) return false;
          sel.removeAllRanges();
          sel.addRange(selRange);
          reader.epubSelecting = true;
          const snap = captureCurrentEpubSelection();
          if (snap && snap.quote) {
            handleSelectionChangeNow(snap);
          }
          return true;
        } catch (_e) {
          return false;
        }
      }

      function handleEpubViewportTap(vx, vy) {
        if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error) return;
        if (reader.aaOpen) { reader.aaOpen = false; return; }
        if (annoUi.barOpen) { closeAnnoBar(); return; }
        if (reader.tocOpen) { reader.tocOpen = false; return; }

        const hitAid = !epubIsFixedLayout ? findEpubAnnotationAtViewportPoint(vx, vy) : "";
        if (hitAid) {
          openExistingAnnotationBar(hitAid);
          return;
        }

        if (!epubIsFixedLayout) {
          const linkHit = findEpubLinkAtViewportPoint(vx, vy);
          if (linkHit && linkHit.href) {
            if (linkHit.external) {
              window.open(linkHit.href, "_blank", "noopener,noreferrer");
            } else {
              goEpubHref(linkHit.href);
            }
            return;
          }
        }

        pendingSelection.value = null;
        const viewW = window.innerWidth || document.documentElement.clientWidth || 1;
        const ratio = vx / Math.max(1, viewW);
        if (ratio < 0.30) {
          if (reader.toolbarVisible) reader.toolbarVisible = false;
          epubPrevPage();
        } else if (ratio > 0.70) {
          if (reader.toolbarVisible) reader.toolbarVisible = false;
          epubNextPage();
        } else {
          reader.toolbarVisible = !reader.toolbarVisible;
        }
      }

      let epubOverlaySwipe = null;

      function clearEpubOverlayLongPress() {
        if (epubOverlaySwipe && epubOverlaySwipe.lpTimer) {
          clearTimeout(epubOverlaySwipe.lpTimer);
          epubOverlaySwipe.lpTimer = null;
        }
      }

      function onEpubOverlayTouchStart(e) {
        clearEpubOverlayLongPress();
        epubOverlaySwipe = null;
        if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error) return;
        if (!e.touches || e.touches.length !== 1) return;
        const p = e.touches[0];
        const state = {
          x: p.clientX,
          y: p.clientY,
          dx: 0,
          dir: "",
          moved: false,
          longPressFired: false,
          lpTimer: null,
          t: Date.now(),
        };
        if (!epubIsFixedLayout && !reader.aaOpen && !annoUi.barOpen && !reader.tocOpen) {
          state.lpTimer = setTimeout(() => {
            if (epubOverlaySwipe !== state || state.moved) return;
            if (tryStartEpubSelectionAtPoint(state.x, state.y)) {
              state.longPressFired = true;
              suppressTapUntil = Date.now() + 500;
            }
          }, 380);
        }
        epubOverlaySwipe = state;
      }

      function onEpubOverlayTouchMove(e) {
        const s = epubOverlaySwipe;
        if (!s || !e.touches || e.touches.length !== 1) return;
        const p = e.touches[0];
        const dx = p.clientX - s.x;
        const dy = p.clientY - s.y;
        if (!s.moved && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
          s.moved = true;
          clearEpubOverlayLongPress();
        }
        if (s.longPressFired) return;
        if (!s.dir) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          s.dir = Math.abs(dx) > Math.abs(dy) * 1.15 ? "h" : "v";
        }
        if (s.dir !== "h") return;
        if (e.cancelable) e.preventDefault();
        s.dx = dx;
        setEpubMountTransform(dx * 0.85, 1, 0);
      }

      function onEpubOverlayTouchEnd(e) {
        const s = epubOverlaySwipe;
        clearEpubOverlayLongPress();
        epubOverlaySwipe = null;
        if (!s || !e.changedTouches || !e.changedTouches.length) return;
        if (s.longPressFired) return;
        const p = e.changedTouches[0];
        const dx = p.clientX - s.x;
        const dy = p.clientY - s.y;
        const dt = Math.max(1, Date.now() - s.t);
        if (!s.moved && Math.hypot(dx, dy) < 12 && dt < 420) {
          suppressTapUntil = Date.now() + 500;
          handleEpubViewportTap(p.clientX, p.clientY);
          return;
        }
        if (s.dir !== "h" || Math.abs(dx) <= Math.abs(dy) * 1.15) {
          setEpubMountTransform(0, 1, 180);
          return;
        }
        if (Math.abs(dx) > 40 || (Math.abs(dx) > 15 && Math.abs(dx) / dt > 0.28)) {
          suppressTapUntil = Date.now() + 500;
          if (reader.aaOpen) reader.aaOpen = false;
          if (annoUi.barOpen) closeAnnoBar();
          if (reader.toolbarVisible) reader.toolbarVisible = false;
          animateEpubTurn(dx < 0 ? "next" : "prev", dx);
        } else {
          setEpubMountTransform(0, 1, 180);
        }
      }

      function onEpubOverlayTouchCancel() {
        clearEpubOverlayLongPress();
        epubOverlaySwipe = null;
        setEpubMountTransform(0, 1, 180);
      }

      function onEpubOverlayClick(e) {
        if (Date.now() < suppressTapUntil) return;
        if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error || !e) return;
        handleEpubViewportTap(e.clientX, e.clientY);
      }

      watch(epubOverlayEl, (el, _prev, onCleanup) => {
        if (!el) return;
        const onMove = (ev) => {
          ev.stopPropagation();
          onEpubOverlayTouchMove(ev);
        };
        const onWheel = (ev) => {
          ev.stopPropagation();
          handleEpubWheel(ev);
        };
        el.addEventListener("touchmove", onMove, { passive: false });
        el.addEventListener("wheel", onWheel, { passive: false });
        onCleanup(() => {
          el.removeEventListener("touchmove", onMove);
          el.removeEventListener("wheel", onWheel);
        });
      }, { immediate: true });

      const epubWheelState = { accum: 0, lastTs: 0, cooldownUntil: 0 };

      function consumeWheelStep(state, mag, threshold, cooldownMs) {
        if (!mag) return 0;
        const now = Date.now();
        if (now < state.cooldownUntil) {
          state.accum = 0;
          return 0;
        }
        if (now - state.lastTs > 220 || (state.accum && state.accum * mag < 0)) {
          state.accum = 0;
        }
        state.accum += mag;
        state.lastTs = now;
        if (Math.abs(state.accum) < threshold) return 0;
        const dir = state.accum > 0 ? 1 : -1;
        state.accum = 0;
        state.cooldownUntil = now + cooldownMs;
        return dir;
      }

      function handleEpubWheel(e) {
        if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error) return;
        if (reader.tocOpen || reader.aaOpen || annoUi.editorOpen) return;
        if (e.ctrlKey || e.metaKey) return;
        const { dx, dy } = normalizeWheelDelta(e);
        const mag = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        if (e.cancelable) e.preventDefault();
        const dir = consumeWheelStep(epubWheelState, mag, 28, 220);
        if (!dir) return;
        if (reader.toolbarVisible) reader.toolbarVisible = false;
        if (dir > 0) epubNextPage();
        else epubPrevPage();
      }

      function syncEpubAnnotations() {
        if (!epubRenditionInstance || !epubRenditionInstance.annotations || reader.kind !== "epub") return;
        clearEpubRenderedAnnotations();
        const annos = reader.annotations || [];
        for (let i = 0; i < annos.length; i++) {
          const a = annos[i];
          const loc = a && a.locator ? a.locator : null;
          if (!loc || loc.type !== "epub" || !loc.cfi) continue;
          const colorKey = a.color || "red";
          const isUnderline = colorKey === "underline";
          const annoType = isUnderline ? "underline" : "highlight";
          const styles = epubSvgStylesForColor(colorKey);
          const annoId = a.id;
          try {
            const onClickHl = (ev) => {
              /* 禁止 touchstart 触发（避免手指滑屏经过高亮区域时误弹出操作条） */
              if (ev && ev.type === "touchstart") return;
              suppressTapUntil = Date.now() + 360;
              openExistingAnnotationBar(annoId);
            };
            if (isUnderline && typeof epubRenditionInstance.annotations.underline === "function") {
              epubRenditionInstance.annotations.underline(loc.cfi, { id: annoId }, onClickHl, "rbook-epub-ul", styles);
            } else {
              epubRenditionInstance.annotations.highlight(loc.cfi, { id: annoId }, onClickHl, "rbook-epub-hl", styles);
            }
            epubRenderedAnnos.set(annoId, { cfi: loc.cfi, type: annoType });
          } catch (_e) { /* 章节未挂载或 CFI 失效时静默跳过 */ }
        }
      }

      /* 绑定 EPUB 章节 iframe 内部的轻触三区翻页、左右滑屏翻页、滚轮翻页与选字监听 */
      function bindEpubContentInteractions(contents) {
        if (!contents || !contents.document || !contents.window) return;
        const doc = contents.document;
        const win = contents.window;
        if (doc.__rbookBound) return;
        doc.__rbookBound = true;

        let innerSwipe = null;
        let innerSelTimer = null;
        let mouseDownPt = null;

        const hasSelection = () => {
          const sel = win.getSelection ? win.getSelection() : null;
          return Boolean(sel && !sel.isCollapsed && String(sel.toString() || "").trim().length > 0);
        };

        const toOuterPoint = (pt) => {
          const frameEl = win.frameElement;
          const r = frameEl ? frameEl.getBoundingClientRect() : { left: 0, top: 0 };
          return { x: r.left + pt.clientX, y: r.top + pt.clientY };
        };

        doc.addEventListener("selectionchange", () => {
          if (epubIsFixedLayout || annoUi.editorOpen) return;
          clearTimeout(innerSelTimer);
          clearTimeout(epubOverlayClearSelTimer);
          innerSelTimer = setTimeout(() => {
            const snap = captureCurrentEpubSelection();
            if (snap && snap.quote) {
              handleSelectionChangeNow(snap);
            } else if (reader.epubSelecting) {
              epubOverlayClearSelTimer = setTimeout(() => {
                const live = captureCurrentEpubSelection();
                if (!live || !live.quote) {
                  reader.epubSelecting = false;
                }
              }, 140);
            }
          }, 70);
        });

        doc.addEventListener("mousedown", (e) => {
          mouseDownPt = e.button === 0 ? toOuterPoint(e) : null;
        }, { passive: true });

        doc.addEventListener("click", (e) => {
          const down = mouseDownPt;
          mouseDownPt = null;
          if (Date.now() < suppressTapUntil) return;
          if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error) return;
          const target = e.target;
          if (target && target.closest && target.closest("a[href], button, input, textarea, select")) return;
          if (hasSelection()) return;
          const pt = toOuterPoint(e);
          if (down && Math.hypot(pt.x - down.x, pt.y - down.y) > 8) return;
          handleEpubViewportTap(pt.x, pt.y);
        });

        doc.addEventListener("wheel", handleEpubWheel, { passive: false });

        doc.addEventListener("touchstart", (e) => {
          innerSwipe = null;
          if (!e.touches || e.touches.length !== 1 || reader.loading) return;
          const target = e.target;
          if (target && target.closest && target.closest("a[href], button, input, textarea, select")) return;
          const pt = toOuterPoint(e.touches[0]);
          innerSwipe = {
            x: pt.x,
            y: pt.y,
            dx: 0,
            dir: "",
            moved: false,
            t: Date.now(),
            hadSelAtStart: hasSelection(),
          };
        }, { passive: true });

        doc.addEventListener("touchmove", (e) => {
          if (!innerSwipe || !e.touches || e.touches.length !== 1) return;
          if (innerSwipe.hadSelAtStart || hasSelection()) {
            innerSwipe = null;
            setEpubMountTransform(0, 1, 140);
            return;
          }
          const pt = toOuterPoint(e.touches[0]);
          const dx = pt.x - innerSwipe.x;
          const dy = pt.y - innerSwipe.y;
          if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
            innerSwipe.moved = true;
          }
          if (!innerSwipe.dir) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            innerSwipe.dir = Math.abs(dx) > Math.abs(dy) * 1.15 ? "h" : "v";
          }
          if (innerSwipe.dir !== "h") return;
          /* 拦截 Safari / Edge 横向边缘返回与橡皮筋滚动，确保流畅跟手翻页 */
          if (e.cancelable) e.preventDefault();
          innerSwipe.dx = dx;
          setEpubMountTransform(dx * 0.85, 1, 0);
        }, { passive: false });

        doc.addEventListener("touchend", (e) => {
          const s = innerSwipe;
          innerSwipe = null;
          if (!s || !e.changedTouches || !e.changedTouches.length) return;
          const pt = toOuterPoint(e.changedTouches[0]);
          const dx = pt.x - s.x;
          const dy = pt.y - s.y;
          const dt = Math.max(1, Date.now() - s.t);

          if (s.hadSelAtStart || hasSelection()) {
            setEpubMountTransform(0, 1, 140);
            return;
          }

          /* 轻触翻页（iOS / iPadOS WebKit 对 iframe 内普通文本常不派发 click，由 touchend 精准接管） */
          if (!s.moved && Math.hypot(dx, dy) < 10 && dt < 450) {
            suppressTapUntil = Date.now() + 480;
            handleEpubViewportTap(pt.x, pt.y);
            return;
          }

          if (s.dir !== "h" || Math.abs(dx) <= Math.abs(dy) * 1.15) {
            setEpubMountTransform(0, 1, 180);
            return;
          }
          if (Math.abs(dx) > 42 || (Math.abs(dx) > 16 && Math.abs(dx) / dt > 0.30)) {
            suppressTapUntil = Date.now() + 480;
            if (reader.aaOpen) reader.aaOpen = false;
            if (annoUi.barOpen) closeAnnoBar();
            if (reader.toolbarVisible) reader.toolbarVisible = false;
            animateEpubTurn(dx < 0 ? "next" : "prev", dx);
          } else {
            setEpubMountTransform(0, 1, 180);
          }
        });

        doc.addEventListener("touchcancel", () => {
          innerSwipe = null;
          setEpubMountTransform(0, 1, 180);
        });
      }

      /* ---------------- PDF 高亮层与透明文本层 (TextLayer) ---------------- */
      function renderPdfHighlightLayer(pageNum, hlLayerEl) {
        if (!hlLayerEl) return;
        hlLayerEl.innerHTML = "";
        if (!pageNum || pageNum < 1) return;
        const annos = (reader.annotations || []).filter(
          (a) => a && a.locator && a.locator.type === "pdf" && Number(a.locator.page) === Number(pageNum)
        );
        annos.forEach((a) => {
          const rects = Array.isArray(a.locator.rects) ? a.locator.rects : [];
          const color = a.color || "red";
          const hasNote = Boolean(String(a.note || "").trim());
          rects.forEach((r, idx) => {
            const div = document.createElement("div");
            div.className = "pdf-hl-rect pdf-hl-" + color;
            div.setAttribute("data-anno-id", a.id);
            div.style.left = (Number(r.x || 0) * 100) + "%";
            div.style.top = (Number(r.y || 0) * 100) + "%";
            div.style.width = (Number(r.w || 0) * 100) + "%";
            div.style.height = (Number(r.h || 0) * 100) + "%";
            if (hasNote && idx === rects.length - 1) {
              const badge = document.createElement("span");
              badge.className = "pdf-hl-note-badge";
              badge.textContent = "📝";
              badge.title = "点击查看/编辑笔记";
              badge.setAttribute("data-anno-id", a.id);
              div.appendChild(badge);
            }
            hlLayerEl.appendChild(div);
          });
        });
      }

      function refreshPdfHighlightLayers() {
        renderPdfHighlightLayer(reader.current || 0, document.getElementById("pdf-hl-layer-1"));
        renderPdfHighlightLayer(
          (isTwoPageMode.value && reader.pdfRightPage > 0) ? reader.pdfRightPage : 0,
          document.getElementById("pdf-hl-layer-2")
        );
      }

      /* 检测点击坐标是否落在 PDF 高亮矩形上（因 TextLayer 位于 z-index 3 上方） */
      function findPdfAnnotationAtPoint(clientX, clientY) {
        const layers = [document.getElementById("pdf-hl-layer-1"), document.getElementById("pdf-hl-layer-2")];
        for (let i = 0; i < layers.length; i++) {
          const layer = layers[i];
          if (!layer) continue;
          const rects = layer.querySelectorAll(".pdf-hl-rect");
          for (let j = rects.length - 1; j >= 0; j--) {
            const r = rects[j].getBoundingClientRect();
            if (clientX >= r.left - 3 && clientX <= r.right + 3 && clientY >= r.top - 3 && clientY <= r.bottom + 3) {
              return rects[j].getAttribute("data-anno-id") || "";
            }
          }
        }
        return "";
      }

      async function renderPdfTextLayerForSlot(page, viewport, pageNum, slotNum, renderSeq) {
        const textLayerEl = document.getElementById("pdf-text-layer-" + slotNum);
        const hlLayerEl = document.getElementById("pdf-hl-layer-" + slotNum);
        if (hlLayerEl) {
          hlLayerEl.style.width = Math.round(viewport.width) + "px";
          hlLayerEl.style.height = Math.round(viewport.height) + "px";
          renderPdfHighlightLayer(pageNum, hlLayerEl);
        }
        if (!textLayerEl || !window.pdfjsLib || typeof window.pdfjsLib.renderTextLayer !== "function") return;
        textLayerEl.innerHTML = "";
        textLayerEl.style.width = Math.round(viewport.width) + "px";
        textLayerEl.style.height = Math.round(viewport.height) + "px";
        textLayerEl.style.setProperty("--scale-factor", String(viewport.scale));
        textLayerEl.setAttribute("data-pdf-page", String(pageNum));

        try {
          const textContent = await page.getTextContent();
          if (renderSeq !== pdfRenderSeq || !reader.open || reader.kind !== "pdf") return;
          const task = window.pdfjsLib.renderTextLayer({
            textContentSource: textContent,
            container: textLayerEl,
            viewport: viewport,
            textDivs: [],
          });
          if (task) {
            pdfTextLayerTasks.push(task);
            if (task.promise) await task.promise;
          }
        } catch (_e) { /* 取消或扫描页无文字时静默跳过 */ }
      }

      /* ---------------- 从左侧抽屉「笔记」标签页跳转回原文 ---------------- */
      function flashMarkById(annoId) {
        const el = readerScrollEl.value ? readerScrollEl.value.querySelector('mark[data-anno-id="' + CSS.escape(annoId) + '"]') : null;
        if (!el) return;
        el.classList.add("rbook-hl-flash");
        setTimeout(() => { el.classList.remove("rbook-hl-flash"); }, 1400);
      }

      async function jumpToAnnotation(item) {
        if (!item || !reader.open) return;
        if (window.innerWidth <= 820) reader.tocOpen = false;
        const loc = item.locator || {};
        isRestoringProgress = true;
        try {
          if (reader.kind === "pdf") {
            const targetPage = clamp(Number(loc.page) || 1, 1, reader.total || 1);
            await renderPdfPage(targetPage);
          } else if (reader.kind === "epub") {
            if (epubRenditionInstance && (loc.cfi || loc.href)) {
              await epubRenditionInstance.display(loc.cfi || loc.href);
            }
          } else if (reader.kind === "md") {
            const ch = Number.isInteger(loc.chapter) ? loc.chapter : Number(loc.chapter || 0);
            if (reader.total > 1 && ch !== reader.current) {
              await loadMarkdown(ch, loc, true);
            }
            await nextTick();
            const markEl = readerScrollEl.value ? readerScrollEl.value.querySelector('mark[data-anno-id="' + CSS.escape(item.id) + '"]') : null;
            if (markEl) {
              if (isPagedDom()) {
                setPage(pageOfNode(markEl), true);
                afterPageTurn();
              } else {
                markEl.scrollIntoView({ behavior: "smooth", block: "center" });
              }
              flashMarkById(item.id);
            } else {
              restorePosition(loc);
              updateReaderProgress();
            }
          } else {
            const ch = Number.isInteger(loc.chapter) ? loc.chapter : Number(loc.chapter || 0);
            if (ch !== reader.current) {
              await loadChapter(ch, loc, true);
            }
            await nextTick();
            const markEl = readerScrollEl.value ? readerScrollEl.value.querySelector('mark[data-anno-id="' + CSS.escape(item.id) + '"]') : null;
            if (markEl) {
              if (isPagedDom()) {
                setPage(pageOfNode(markEl), true);
                afterPageTurn();
              } else {
                markEl.scrollIntoView({ behavior: "smooth", block: "center" });
              }
              flashMarkById(item.id);
            } else {
              restorePosition(loc);
              updateReaderProgress();
            }
          }
          openExistingAnnotationBar(item.id);
          triggerResumeBanner("已定位至标记：" + (item.label || "笔记"));
        } finally {
          isRestoringProgress = false;
          scheduleSave();
        }
      }

      /* ==================================================================
         Apple Books Zen Reader：全格式阅读内核 (TXT / UMD / MD / EPUB / PDF)
         ================================================================== */
      /* 实际生效的阅读主题：主页处于「墨」模式且阅读主题为浅色时，临时切换为「烛影」防止整屏白闪（不改写已保存偏好） */
      const readerThemeKey = computed(() => {
        if (themeMode.value === "oled" && !reader.themePicked && (prefs.theme === "original" || prefs.theme === "paper")) {
          return "bold";
        }
        return prefs.theme;
      });
      const readerThemeObj = computed(() => READER_THEMES.find((t) => t.key === readerThemeKey.value) || READER_THEMES[0]);

      function pickReaderTheme(key) {
        reader.themePicked = true;
        prefs.theme = key;
      }

      const readerStyle = computed(() => ({
        "--reader-font-size": prefs.fontSize + "px",
        "--reader-line-height": String(prefs.lineHeight),
        "--reader-width": READER_WIDTHS[prefs.width] || READER_WIDTHS.medium,
      }));

      /* 智能重排被固定列宽硬折行切断的段落（解决双页窄栏下长短交错的多余换行，同时保留古诗/结构化文本原貌） */
      function splitSmartParagraphs(rawContent) {
        const lines = (rawContent || "").replace(/\r\n?/g, "\n").split("\n");
        let nonEmpty = 0;
        let hardBreaks = 0;
        let indentStarts = 0;
        for (let i = 0; i < lines.length; i++) {
          const t = lines[i].replace(/^[\s\u00a0\u3000]+|[\s\u00a0\u3000]+$/g, "");
          if (!t) continue;
          nonEmpty++;
          if (/^[\s\u00a0\u3000]*[\u00a0\u3000]{2,}/.test(lines[i]) || /^ {4,}\S/.test(lines[i])) indentStarts++;
          if (t.length >= 24 && !/[。！？…”」』：:!?.]$/.test(t)) {
            const nextRaw = i + 1 < lines.length ? lines[i + 1] : "";
            const nextTrim = nextRaw.replace(/^[\s\u00a0\u3000]+|[\s\u00a0\u3000]+$/g, "");
            if (nextTrim && !/^[\s\u00a0\u3000]*[\u00a0\u3000]{2,}/.test(nextRaw) && !/^ {4,}\S/.test(nextRaw)) {
              hardBreaks++;
            }
          }
        }

        const shouldReflow = hardBreaks >= 3 && (indentStarts >= 2 || hardBreaks / Math.max(1, nonEmpty) >= 0.15);
        if (!shouldReflow) {
          return lines
            .map((line) => line.replace(/^[\s\u00a0\u3000]+|[\s\u00a0\u3000]+$/g, ""))
            .filter((line) => line.length > 0);
        }

        const paras = [];
        let buf = "";
        let prevEndedPara = false;
        for (let i = 0; i < lines.length; i++) {
          const raw = lines[i];
          const hasIndent = /^[\s\u00a0\u3000]*[\u00a0\u3000]{2,}/.test(raw) || /^ {4,}\S/.test(raw);
          const t = raw.replace(/^[\s\u00a0\u3000]+|[\s\u00a0\u3000]+$/g, "");
          if (!t) {
            if (buf) { paras.push(buf); buf = ""; }
            prevEndedPara = true;
            continue;
          }
          const isShortHeading = t.length <= 20 && !/[，、；,;]$/.test(t) && (!hasIndent || /^ {8,}\S/.test(raw));
          if (!buf || prevEndedPara || hasIndent || isShortHeading) {
            if (buf) paras.push(buf);
            buf = t;
            prevEndedPara = isShortHeading;
          } else {
            const prevChar = buf.slice(-1);
            const nextChar = t.charAt(0);
            const needSpace = /[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar);
            buf += (needSpace ? " " : "") + t;
            if (indentStarts < 2 && t.length < 24 && /[。！？…”」』：:!?.]$/.test(t)) {
              paras.push(buf);
              buf = "";
              prevEndedPara = true;
            } else {
              prevEndedPara = false;
            }
          }
        }
        if (buf) paras.push(buf);
        return paras;
      }

      const readerParagraphs = computed(() => splitSmartParagraphs(reader.content || ""));

      const filteredChapters = computed(() => {
        const q = reader.tocQuery.trim().toLowerCase();
        if (!q) return reader.chapters;
        return reader.chapters.filter((ch) => (ch.title || "").toLowerCase().includes(q) || String(ch.index + 1) === q);
      });

      const filteredMdToc = computed(() => {
        const q = reader.tocQuery.trim().toLowerCase();
        if (!q) return reader.mdToc;
        return reader.mdToc.filter((h) => h.text.toLowerCase().includes(q));
      });

      const filteredEpubToc = computed(() => {
        const q = reader.tocQuery.trim().toLowerCase();
        if (!q) return reader.epubToc;
        return reader.epubToc.filter((item) => (item.label || "").toLowerCase().includes(q));
      });

      const filteredPdfToc = computed(() => {
        const q = reader.tocQuery.trim().toLowerCase();
        if (!q) return reader.pdfToc;
        return reader.pdfToc.filter((item) => (item.title || "").toLowerCase().includes(q));
      });

      const tocTotalCount = computed(() => {
        if (reader.chmWeb && reader.chmInfo) return (reader.chmInfo.toc || []).length;
        if (reader.kind === "md" && reader.total <= 1) return reader.mdToc.length;
        if (reader.kind === "epub") return reader.epubToc.length;
        if (reader.kind === "pdf") return reader.pdfToc.length;
        return reader.total;
      });

      const tocFilteredCount = computed(() => {
        if (reader.kind === "md" && reader.total <= 1) return filteredMdToc.value.length;
        if (reader.kind === "epub") return filteredEpubToc.value.length;
        if (reader.kind === "pdf") return filteredPdfToc.value.length;
        return filteredChapters.value.length;
      });

      const isPdfNightInverted = computed(() => {
        if (reader.pdfInvertManual !== null) return reader.pdfInvertManual;
        return readerThemeObj.value.dark;
      });

      const viewportWidth = ref(typeof window !== "undefined" ? window.innerWidth : 1200);
      const viewportHeight = ref(typeof window !== "undefined" ? window.innerHeight : 800);
      const epubCanSpread = computed(() => viewportWidth.value >= 860 && viewportHeight.value >= 500);

      /* 统一双页模式判定（EPUB / TXT / MD / UMD / AZW / PDF 画布通用，CHM 原版网页与窄屏/矮横屏手机除外） */
      const isTwoPageMode = computed(() => {
        if (prefs.epubSpread === "none" || !epubCanSpread.value || reader.chmWeb) return false;
        if (reader.kind === "epub") return true;
        if (reader.kind === "pdf") return !reader.pdfNativeMode;
        if (reader.kind === "text" || reader.kind === "md") return prefs.layoutMode === "paged";
        return false;
      });

      const readerSubtitle = computed(() => {
        if (reader.chmWeb) {
          return reader.chmPageTitle || "原版网页模式";
        }
        if (reader.kind === "md") {
          const h = reader.mdToc.find((x) => x.id === reader.activeHeading);
          if (reader.total > 1) {
            return (reader.chapterTitle || (h ? h.text : "")) + " · " + (reader.current + 1) + "/" + reader.total;
          }
          return h ? h.text : (reader.author || "Markdown");
        }
        if (reader.kind === "epub") {
          return reader.chapterTitle || reader.author || "EPUB";
        }
        if (reader.kind === "pdf") {
          if (reader.pdfNativeMode) return "浏览器原生 PDF 预览";
          if (!reader.total) return "PDF";
          const pageLabel = reader.pdfRightPage > 0 ? (reader.current + "-" + reader.pdfRightPage) : String(reader.current);
          return "第 " + pageLabel + " / " + reader.total + " 页";
        }
        if (!reader.total) return reader.author || "";
        return (reader.chapterTitle || "") + " · " + (reader.current + 1) + "/" + reader.total;
      });

      function buildCurrentEpubFrameCss() {
        const themeObj = readerThemeObj.value;
        const fontObj = READER_FONTS.find((f) => f.key === prefs.font) || READER_FONTS[0];
        return buildFrameThemeCss(themeObj, {
          isEpub: true,
          preserveImageBrightness: epubIsFixedLayout,
          fontCss: fontObj.css,
          fontSize: prefs.fontSize,
          lineHeight: prefs.lineHeight,
        });
      }

      /* 将阅读主题、字体、字号、行高实时注入 EPUB rendition.themes，并向每个章节 iframe 写入完整主题样式 */
      function applyEpubThemeAndTypography() {
        if (!epubRenditionInstance) return;
        try {
          const themeObj = readerThemeObj.value;
          const fontObj = READER_FONTS.find((f) => f.key === prefs.font) || READER_FONTS[0];
          const themes = epubRenditionInstance.themes;
          if (!themes) return;

          if (!epubIsFixedLayout) {
            themes.fontSize(prefs.fontSize + "px");
            themes.override("font-family", fontObj.css, true);
            themes.override("line-height", String(prefs.lineHeight), true);
          }
          themes.override("color", themeObj.fg, true);
          themes.override("background", themeObj.bg, true);

          const css = buildCurrentEpubFrameCss();
          const list = typeof epubRenditionInstance.getContents === "function" ? epubRenditionInstance.getContents() : [];
          (list || []).forEach((c) => {
            try {
              if (epubIsFixedLayout) ensureFixedLayoutDocument(c.document, null, true);
              injectFrameTheme(c.document, css);
            } catch (_e) { /* ignore */ }
          });
          if (typeof epubRenditionInstance.views === "function") {
            (epubRenditionInstance.views() || []).forEach((v) => {
              if (v && v.iframe) v.iframe.style.backgroundColor = themeObj.bg;
              if (v && v.element) v.element.style.backgroundColor = themeObj.bg;
            });
          }
        } catch (_e) {
          /* ignore */
        }
      }

      watch(readerThemeKey, () => {
        if (!reader.open) return;
        if (reader.kind === "epub") {
          applyEpubThemeAndTypography();
          syncEpubAnnotations();
        }
        if (reader.chmWeb) applyChmFrameTheme();
        syncThemeColorMeta();
      });

      /* 调整字号/行高/字体后重排并锚定回调整前的 CFI，防止章节缩短后卡在末尾空白页 */
      watch([() => prefs.font, () => prefs.fontSize, () => prefs.lineHeight], () => {
        if (!reader.open || reader.kind !== "epub" || !epubRenditionInstance || epubIsFixedLayout) return;
        if (!epubTypoAnchorCfi) {
          const loc = epubRenditionInstance.location;
          epubTypoAnchorCfi = (loc && loc.start && loc.start.cfi) || reader.epubCurrentCfi || "";
        }
        applyEpubThemeAndTypography();
        clearTimeout(epubTypoTimer);
        epubTypoTimer = setTimeout(() => {
          const anchor = epubTypoAnchorCfi;
          epubTypoAnchorCfi = "";
          if (reader.open && reader.kind === "epub" && epubRenditionInstance) {
            relayoutEpubReader(true, anchor);
          }
        }, 150);
      });

      watch(prefs, (val) => {
        try { localStorage.setItem(READER_PREFS_KEY, JSON.stringify(val)); } catch (_e) { /* ignore */ }
        /* 字号/行高/翻页模式变化前（DOM 尚未重排）记下段落锚点，重排后精准回到同一段落 */
        if (reader.open && (reader.kind === "text" || reader.kind === "md")) {
          const anchor = (isPagedDom() && pagedAnchor && Number.isInteger(pagedAnchor.block))
            ? Object.assign({}, pagedAnchor)
            : captureAnchor();
          nextTick(() => {
            const el = readerScrollEl.value;
            if (el && !isPagedDom()) {
              el.style.removeProperty("--pg-x");
              el.style.removeProperty("--pg-dur");
            }
            if (anchor.block !== undefined) {
              scrollToAnchor(anchor.block, anchor.blockOffset);
            } else if (isPagedDom() && layoutPaged()) {
              setPage(0, false);
            }
            updateReaderProgress();
          });
        }
      }, { deep: true });

      function adjustFontSize(delta) {
        prefs.fontSize = clamp(Number(prefs.fontSize) + delta, 15, 30);
      }

      function fetchChapter(relKey, idx) {
        return apiFetch("/api/read/text?path=" + encodeURIComponent(relKey) + "&chapter=" + idx, null, 20000);
      }

      function scrollFraction() {
        if (isPagedDom()) return reader.pages > 1 ? reader.page / (reader.pages - 1) : 0;
        const el = readerScrollEl.value;
        if (!el) return 0;
        const max = el.scrollHeight - el.clientHeight;
        if (max <= 4) return 0;
        return clamp(el.scrollTop / max, 0, 1);
      }

      function restoreScroll(frac) {
        const el = readerScrollEl.value;
        if (!el) return;
        const ratio = clamp(Number(frac) || 0, 0, 1);
        if (isPagedDom()) {
          layoutPaged();
          setPage(Math.round(ratio * (reader.pages - 1)), false);
          reader.currentScrollRatio = ratio;
          pagedAnchor = captureAnchor();
          return;
        }
        const max = el.scrollHeight - el.clientHeight;
        el.scrollTop = max > 0 ? Math.round(ratio * max) : 0;
        reader.currentScrollRatio = ratio;
      }

      /* ------------------------------ 段落锚点定位 (TXT / UMD / MD) ------------------------------
         以视口顶部第一个块（TXT/UMD：章节标题 + 各段 <p>；MD：正文顶层块元素）的序号 + 块内偏移比例
         记录位置，不受字号、行高、屏幕宽度与图片懒加载影响。旧的 scrollRatio 仍保留作兼容回退。 */
      let anchorHold = null;

      function readerBlocks() {
        const el = readerScrollEl.value;
        const page = el ? el.querySelector(".reader-page") : null;
        if (!page) return [];
        if (reader.kind === "md") {
          const host = page.querySelector(":scope > .md-content-host");
          return Array.from((host || page).children);
        }
        return Array.from(page.querySelectorAll(":scope > h2, :scope > p"));
      }

      function captureAnchor() {
        const el = readerScrollEl.value;
        const blocks = readerBlocks();
        if (!el || !blocks.length) return {};
        if (isPagedDom()) return capturePagedAnchor(blocks);
        reader.pageEndBlock = -1;
        const viewTop = el.getBoundingClientRect().top;
        let lo = 0;
        let hi = blocks.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (blocks[mid].getBoundingClientRect().bottom > viewTop + 1) hi = mid;
          else lo = mid + 1;
        }
        const rect = blocks[lo].getBoundingClientRect();
        const offset = rect.height > 0 ? clamp((viewTop - rect.top) / rect.height, 0, 1) : 0;
        return { block: lo, blockOffset: Math.round(offset * 10000) / 10000 };
      }

      function scrollToAnchor(block, offset) {
        const el = readerScrollEl.value;
        const blocks = readerBlocks();
        if (!el || !blocks.length) return false;
        const node = blocks[clamp(Number(block) || 0, 0, blocks.length - 1)];
        if (isPagedDom()) return scrollToPagedAnchor(node, block, offset);
        const rect = node.getBoundingClientRect();
        if (anchorHold) anchorHold.selfScroll = true;
        el.scrollTop += rect.top - el.getBoundingClientRect().top + clamp(Number(offset) || 0, 0, 1) * rect.height;
        return true;
      }

      /* MD 中上方图片懒加载完成会把正文往下推：在用户手动滚动前，图片每加载一张就重新对齐锚点 */
      function holdAnchorWhileImagesLoad(block, offset) {
        anchorHold = null;
        const el = readerScrollEl.value;
        if (!el || reader.kind !== "md" || isPagedDom()) return;
        const pending = Array.from(el.querySelectorAll(".reader-page img")).filter((img) => !img.complete);
        if (!pending.length) return;
        const hold = { selfScroll: false, until: Date.now() + 8000 };
        anchorHold = hold;
        const realign = () => {
          if (anchorHold === hold && Date.now() < hold.until) scrollToAnchor(block, offset);
        };
        pending.forEach((img) => {
          img.addEventListener("load", realign, { once: true });
          img.addEventListener("error", realign, { once: true });
        });
      }

      /* 统一恢复入口：有段落锚点按锚点定位，旧数据回退到滚动比例 */
      function restorePosition(loc) {
        const pos = loc && typeof loc === "object" ? loc : { scrollRatio: loc };
        if (pos.lastPage) {
          anchorHold = null;
          restoreScroll(1);
          return;
        }
        if (Number.isInteger(pos.block) && scrollToAnchor(pos.block, pos.blockOffset)) {
          reader.currentScrollRatio = scrollFraction();
          holdAnchorWhileImagesLoad(pos.block, pos.blockOffset);
          return;
        }
        anchorHold = null;
        restoreScroll(extractScrollRatio(pos));
      }

      /* ------------------------------ 自适应屏幕分页与手势划屏引擎 (TXT / UMD / MD + EPUB / PDF) ------------------------------
         CSS 多栏排版：每栏宽高严格贴合当前手机屏幕可用视口，栏距 = 左右内边距之和，
         翻一页正好平移一个容器宽度 (pageStride)。同时归一化缩放比 visualStride，兼容入场缩放动画与双指缩放。 */
      const isPaged = computed(() =>
        prefs.layoutMode === "paged" && (reader.kind === "text" || reader.kind === "md"));
      let pageStride = 0;
      let pagedColStride = 0;
      let pagedColsPerPage = 1;
      let pagedAnchor = null;   // 当前页锚点：图片加载、转屏、地址栏伸缩重排后据此回到原段落
      let relayoutTimer = null;
      let swipe = null;
      let stageSwipe = null;
      let suppressTapUntil = 0;

      /* 以 DOM 实际类名判断当前是否已完成分页挂载（防止模式切换瞬间 DOM 尚未更新） */
      function isPagedDom() {
        const el = readerScrollEl.value;
        return !!(el && el.classList.contains("paged"));
      }

      function startColOfRect(r, origin, vStride) {
        return Math.max(0, Math.floor((r.left - origin) / vStride + 0.02));
      }

      function endColOfRect(r, origin, vStride) {
        if ((r.right - r.left) / vStride > 0.96) {
          return Math.max(0, Math.floor((r.right - origin) / vStride - 0.002));
        }
        return startColOfRect(r, origin, vStride);
      }

      function measurePagedGeometry() {
        const el = readerScrollEl.value;
        const page = el ? el.querySelector(".reader-page") : null;
        const vp = el ? el.querySelector(".paged-viewport") : null;
        if (!el || !page) return null;
        const scale = (vp && vp.clientWidth > 0)
          ? (vp.getBoundingClientRect().width / vp.clientWidth)
          : (el.clientWidth > 0 ? (el.getBoundingClientRect().width / el.clientWidth) : 1);
        const vStride = (pagedColStride || el.getBoundingClientRect().width || pageStride || 1) * scale;
        const origin = page.getBoundingClientRect().left;
        const cols = pagedColsPerPage || 1;
        return { el, page, origin, vStride, cols };
      }

      function layoutPaged() {
        const el = readerScrollEl.value;
        const page = el ? el.querySelector(".reader-page") : null;
        if (!el || !page) return false;
        const clientW = el.clientWidth || Math.round(el.getBoundingClientRect().width) || 360;
        const twoCol = prefs.epubSpread !== "none" && clientW >= 860 && viewportHeight.value >= 500;
        pagedColsPerPage = twoCol ? 2 : 1;

        let colW;
        let colGap;
        if (twoCol) {
          const spreadMax = { narrow: 1080, medium: 1280, wide: 1520 }[prefs.width] || 1280;
          const targetSpread = Math.min(clientW - 48, spreadMax);
          colGap = clientW >= 1100 ? 56 : 44;
          colW = Math.max(240, Math.floor((targetSpread - colGap) / 2));
          const actualSpread = colW * 2 + colGap;
          const padX = Math.max(24, Math.floor((clientW - actualSpread) / 2));
          el.style.setProperty("--pg-pad-x", padX + "px");
          el.style.setProperty("--pg-vp-w", actualSpread + "px");
        } else {
          el.style.removeProperty("--pg-pad-x");
          el.style.removeProperty("--pg-vp-w");
          const cs = getComputedStyle(el);
          const padX = Math.max(12, Math.round(parseFloat(cs.paddingLeft) || 20));
          colW = Math.max(120, clientW - padX * 2);
          colGap = clientW - colW;
        }

        const csY = getComputedStyle(el);
        const padY = (parseFloat(csY.paddingTop) || 0) + (parseFloat(csY.paddingBottom) || 0);
        pagedColStride = colW + colGap;
        pageStride = pagedColStride * pagedColsPerPage;
        el.style.setProperty("--pg-w", colW + "px");
        el.style.setProperty("--pg-gap", colGap + "px");
        el.style.setProperty("--pg-h", Math.max(120, Math.floor(el.clientHeight - padY)) + "px");
        el.scrollTop = 0;
        el.scrollLeft = 0;

        /* 横向多栏下原生 lazy 图片在视口右侧不会触发加载：改为 eager 并在加载后自动重排回锚点 */
        page.querySelectorAll("img").forEach((img) => {
          if (img.dataset.pgBound) return;
          img.dataset.pgBound = "1";
          if (img.loading === "lazy") img.loading = "eager";
          if (!img.complete) {
            img.addEventListener("load", scheduleRelayout, { once: true });
            img.addEventListener("error", scheduleRelayout, { once: true });
          }
        });

        const geo = measurePagedGeometry();
        let maxCol = 0;
        if (geo) {
          const mdHost = reader.kind === "md" ? page.querySelector(":scope > .md-content-host") : null;
          const tailNodes = [];
          if (mdHost) tailNodes.push(...Array.from(mdHost.children));
          Array.from(page.children).forEach((ch) => {
            if (ch !== mdHost) tailNodes.push(ch);
          });
          for (let i = tailNodes.length - 1; i >= 0; i--) {
            const rs = tailNodes[i].getClientRects();
            if (rs.length > 0) {
              maxCol = endColOfRect(rs[rs.length - 1], geo.origin, geo.vStride);
              break;
            }
          }
        }
        reader.pages = Math.max(1, Math.floor(maxCol / pagedColsPerPage) + 1);
        if (reader.page > reader.pages - 1) reader.page = reader.pages - 1;
        return true;
      }

      function setPage(n, animate) {
        const el = readerScrollEl.value;
        if (!el) return;
        reader.page = clamp(Number(n) || 0, 0, Math.max(0, reader.pages - 1));
        el.style.setProperty("--pg-dur", animate ? "260ms" : "0ms");
        el.style.setProperty("--pg-x", (-reader.page * pageStride) + "px");
      }

      function pageOfNode(node) {
        const geo = measurePagedGeometry();
        const rects = node ? node.getClientRects() : [];
        if (!geo || !rects.length) return 0;
        return clamp(Math.floor(startColOfRect(rects[0], geo.origin, geo.vStride) / geo.cols), 0, reader.pages - 1);
      }

      /* 记录当前页首个可见块 + 块内已排在前面页的高度比例，并同步计算本页末尾块序号供书签高亮使用 */
      function capturePagedAnchor(blocks) {
        if (!pageStride) layoutPaged();
        const geo = measurePagedGeometry();
        if (!geo) return {};
        const curPage = reader.page;
        const endColOf = (node) => {
          const rs = node.getClientRects();
          return rs.length ? Math.floor(endColOfRect(rs[rs.length - 1], geo.origin, geo.vStride) / geo.cols) : -1;
        };
        const startColOf = (node) => {
          const rs = node.getClientRects();
          return rs.length ? Math.floor(startColOfRect(rs[0], geo.origin, geo.vStride) / geo.cols) : 999999;
        };

        let lo = 0;
        let hi = blocks.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (endColOf(blocks[mid]) >= curPage) hi = mid;
          else lo = mid + 1;
        }

        let eLo = lo;
        let eHi = blocks.length - 1;
        while (eLo < eHi) {
          const mid = (eLo + eHi + 1) >> 1;
          if (startColOf(blocks[mid]) <= curPage) eLo = mid;
          else eHi = mid - 1;
        }
        reader.pageEndBlock = eLo;

        let total = 0;
        let before = 0;
        Array.from(blocks[lo].getClientRects()).forEach((r) => {
          total += r.height;
          if (Math.floor(endColOfRect(r, geo.origin, geo.vStride) / geo.cols) < curPage) before += r.height;
        });
        const offset = total > 0 ? clamp(before / total, 0, 1) : 0;
        return { block: lo, blockOffset: Math.round(offset * 10000) / 10000 };
      }

      function scrollToPagedAnchor(node, block, offset) {
        layoutPaged();
        const geo = measurePagedGeometry();
        const rects = Array.from(node.getClientRects());
        if (!geo || !rects.length) return false;
        const total = rects.reduce((sum, r) => sum + r.height, 0);
        const target = clamp(Number(offset) || 0, 0, 1) * total;
        let acc = 0;
        let hit = rects[rects.length - 1];
        for (let i = 0; i < rects.length; i++) {
          if (acc + rects[i].height > target) { hit = rects[i]; break; }
          acc += rects[i].height;
        }
        setPage(Math.floor(startColOfRect(hit, geo.origin, geo.vStride) / geo.cols), false);
        pagedAnchor = { block: Number(block) || 0, blockOffset: Number(offset) || 0 };
        capturePagedAnchor(readerBlocks());
        return true;
      }

      function scheduleRelayout() {
        clearTimeout(relayoutTimer);
        relayoutTimer = setTimeout(() => {
          if (!reader.open || !isPagedDom() || swipe) return;
          const a = pagedAnchor;
          if (!(a && Number.isInteger(a.block) && scrollToAnchor(a.block, a.blockOffset))) {
            if (layoutPaged()) setPage(reader.page, false);
          }
          updateReaderProgress();
        }, 100);
      }

      const pagedResizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleRelayout()) : null;
      watch(readerScrollEl, (el) => {
        if (!pagedResizeObserver) return;
        pagedResizeObserver.disconnect();
        if (el) pagedResizeObserver.observe(el);
      });

      /* 仅在分页模式下挂载非 passive 的 touchmove 与 wheel：拦截横向划屏回弹并支持桌面鼠标滚轮翻页，同时保留代码块/表格内部滚动 */
      const pagedWheelState = { accum: 0, lastTs: 0, cooldownUntil: 0 };
      const pdfWheelState = { accum: 0, lastTs: 0, cooldownUntil: 0 };

      function normalizeWheelDelta(e) {
        let dx = Number(e.deltaX || 0);
        let dy = Number(e.deltaY || 0);
        if (e.deltaMode === 1) { dx *= 32; dy *= 32; }
        else if (e.deltaMode === 2) { dx *= 400; dy *= 400; }
        return { dx, dy };
      }

      function onReaderWheel(e) {
        if (!reader.open || !isPagedDom() || reader.loading || reader.error) return;
        if (reader.tocOpen || reader.aaOpen || annoUi.editorOpen) return;
        if (e.ctrlKey || e.metaKey) return;
        const { dx, dy } = normalizeWheelDelta(e);
        const mag = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        const target = e.target;
        const scroller = target && target.closest ? target.closest("pre, .table-wrap") : null;
        if (scroller) {
          const horiz = Math.abs(dx) > Math.abs(dy);
          if (horiz && scroller.scrollWidth > scroller.clientWidth + 2) {
            const atLeft = scroller.scrollLeft <= 1;
            const atRight = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 2;
            if ((dx < 0 && !atLeft) || (dx > 0 && !atRight)) return;
          } else if (!horiz && scroller.scrollHeight > scroller.clientHeight + 2) {
            const atTop = scroller.scrollTop <= 1;
            const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
            if ((dy < 0 && !atTop) || (dy > 0 && !atBottom)) return;
          }
        }
        if (e.cancelable) e.preventDefault();
        const dir = consumeWheelStep(pagedWheelState, mag, 28, 160);
        if (!dir) return;
        if (reader.toolbarVisible) reader.toolbarVisible = false;
        goPage(reader.page + dir);
      }

      function onPdfWheel(e) {
        if (!reader.open || reader.kind !== "pdf" || reader.pdfNativeMode || reader.loading || reader.error || reader.pdfRendering) return;
        if (reader.tocOpen || reader.aaOpen || annoUi.editorOpen) return;
        if (e.ctrlKey || e.metaKey) return;
        const scroller = e.currentTarget;
        const { dx, dy } = normalizeWheelDelta(e);
        const mag = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        if (scroller && scroller.scrollHeight > scroller.clientHeight + 4) {
          const atTop = scroller.scrollTop <= 2;
          const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
          if ((dy < 0 && !atTop) || (dy > 0 && !atBottom)) return;
        }
        if (e.cancelable) e.preventDefault();
        const dir = consumeWheelStep(pdfWheelState, mag, 28, 220);
        if (!dir) return;
        if (reader.toolbarVisible) reader.toolbarVisible = false;
        if (dir > 0) pdfNextPage();
        else pdfPrevPage();
      }

      watch([readerScrollEl, isPaged], ([el, paged], _prev, onCleanup) => {
        if (!el || !paged) return;
        const onMove = (ev) => onReaderTouchMove(ev);
        const onWheel = (ev) => onReaderWheel(ev);
        el.addEventListener("touchmove", onMove, { passive: false });
        el.addEventListener("wheel", onWheel, { passive: false });
        onCleanup(() => {
          el.removeEventListener("touchmove", onMove);
          el.removeEventListener("wheel", onWheel);
        });
      }, { immediate: true });

      function afterPageTurn() {
        pagedAnchor = captureAnchor();
        updateReaderProgress();
        scheduleSave();
      }

      /* 翻页：TXT/UMD/多章 MD 越过本章首尾自动平滑进入上一章末页 / 下一章首页；单章到头阻尼回弹 */
      async function goPage(n) {
        if (!isPagedDom()) return;
        anchorHold = null;
        if (reader.aaOpen) reader.aaOpen = false;
        if (n < 0 || n >= reader.pages) {
          const forward = n >= reader.pages;
          const canCross = (reader.kind === "text" || reader.kind === "md") && !reader.loading &&
            (forward ? reader.current < reader.total - 1 : reader.current > 0);
          if (!canCross) {
            setPage(reader.page, true);
            showToast(forward ? "已是最后一页" : "已是第一页", "info");
            return;
          }
          const nextIdx = reader.current + (forward ? 1 : -1);
          const nextPos = forward ? 0 : { lastPage: true };
          if (reader.kind === "md") {
            await loadMarkdown(nextIdx, nextPos, false);
          } else {
            await loadChapter(nextIdx, nextPos, false);
          }
          pagedAnchor = captureAnchor();
          scheduleSave();
          return;
        }
        setPage(n, true);
        afterPageTurn();
      }

      /* ------------------------------ 手机划屏翻页手势（TXT/UMD/MD 跟手平移 + EPUB/PDF 划屏翻页） ------------------------------ */
      function onReaderTouchStart(e) {
        swipe = null;
        if (!isPagedDom() || !e.touches || e.touches.length !== 1 || reader.loading) return;
        const t = e.target;
        if (t && t.closest && t.closest("button, a, input, textarea, select, label, .aa-panel, .toc-drawer")) return;
        const scroller = t && t.closest ? t.closest("pre, .table-wrap") : null;
        if (scroller && scroller.scrollWidth > scroller.clientWidth + 2) return;
        const p = e.touches[0];
        swipe = { x: p.clientX, y: p.clientY, t: Date.now(), dx: 0, dir: "" };
      }

      function onReaderTouchMove(e) {
        if (!swipe) return;
        if (!e.touches || e.touches.length !== 1) { onReaderTouchCancel(); return; }
        const p = e.touches[0];
        const dx = p.clientX - swipe.x;
        const dy = p.clientY - swipe.y;
        if (!swipe.dir) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          swipe.dir = Math.abs(dx) > Math.abs(dy) * 1.15 ? "h" : "v";
        }
        if (swipe.dir !== "h") return;
        const sel = window.getSelection ? String(window.getSelection()).trim() : "";
        if (sel) { onReaderTouchCancel(); return; }
        if (e.cancelable) e.preventDefault();
        swipe.dx = dx;
        const atStart = reader.page === 0 && !((reader.kind === "text" || reader.kind === "md") && reader.current > 0);
        const atEnd = reader.page >= reader.pages - 1 && !((reader.kind === "text" || reader.kind === "md") && reader.current < reader.total - 1);
        const shift = (dx > 0 && atStart) || (dx < 0 && atEnd) ? dx * 0.28 : dx;
        const el = readerScrollEl.value;
        if (el) {
          el.style.setProperty("--pg-dur", "0ms");
          el.style.setProperty("--pg-x", (-reader.page * pageStride + shift) + "px");
        }
      }

      function onReaderTouchEnd() {
        const s = swipe;
        swipe = null;
        if (!s || s.dir !== "h") return;
        suppressTapUntil = Date.now() + 420;   // 屏蔽划屏松手后浏览器补发的合成 click
        const speed = Math.abs(s.dx) / Math.max(1, Date.now() - s.t);
        if (Math.abs(s.dx) > 46 || (Math.abs(s.dx) > 18 && speed > 0.35)) {
          if (reader.toolbarVisible) reader.toolbarVisible = false;
          goPage(reader.page + (s.dx < 0 ? 1 : -1));
        } else {
          setPage(reader.page, true);
        }
      }

      function onReaderTouchCancel() {
        if (swipe && swipe.dir === "h") setPage(reader.page, true);
        swipe = null;
      }

      /* EPUB 舞台与 PDF 画布区的跟手轻扫翻页手势（统一使用 clientX/clientY 坐标，规避横屏 screenX 坐标系错乱） */
      function onStageSwipeStart(e) {
        stageSwipe = null;
        if (!reader.open || !e.touches || e.touches.length !== 1 || reader.loading) return;
        const target = e.target;
        if (target && target.closest && target.closest("button, a[href], input, textarea, select")) return;
        if (reader.kind === "pdf") {
          if (reader.pdfNativeMode || reader.pdfRendering) return;
          const sel = window.getSelection ? String(window.getSelection()).trim() : "";
          if (sel) return;
          const scroller = e.currentTarget;
          if (scroller && scroller.scrollWidth > scroller.clientWidth + 6) return;
        }
        const p = e.touches[0];
        stageSwipe = { x: p.clientX, y: p.clientY, dx: 0, dir: "", moved: false, t: Date.now() };
      }

      function onStageSwipeMove(e) {
        if (!stageSwipe || !e.touches || e.touches.length !== 1) return;
        const p = e.touches[0];
        const dx = p.clientX - stageSwipe.x;
        const dy = p.clientY - stageSwipe.y;
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
          stageSwipe.moved = true;
        }
        if (!stageSwipe.dir) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          stageSwipe.dir = Math.abs(dx) > Math.abs(dy) * 1.15 ? "h" : "v";
        }
        if (stageSwipe.dir !== "h") return;
        if (e.cancelable) e.preventDefault();
        stageSwipe.dx = dx;
        if (reader.kind === "epub") {
          setEpubMountTransform(dx * 0.85, 1, 0);
        }
      }

      function onStageSwipeEnd(e) {
        const s = stageSwipe;
        stageSwipe = null;
        if (!s || !e.changedTouches || !e.changedTouches.length) return;
        const p = e.changedTouches[0];
        const dx = p.clientX - s.x;
        const dy = p.clientY - s.y;
        const dt = Math.max(1, Date.now() - s.t);
        if (reader.kind === "epub" && !s.moved && Math.hypot(dx, dy) < 10 && dt < 450) {
          if (Date.now() < suppressTapUntil) return;
          suppressTapUntil = Date.now() + 480;
          handleEpubViewportTap(p.clientX, p.clientY);
          return;
        }
        if (s.dir === "v" || Math.abs(dx) <= Math.abs(dy) * 1.15) {
          if (reader.kind === "epub") setEpubMountTransform(0, 1, 180);
          return;
        }
        if (Math.abs(dx) > 42 || (Math.abs(dx) > 16 && Math.abs(dx) / dt > 0.3)) {
          suppressTapUntil = Date.now() + 480;
          if (reader.aaOpen) reader.aaOpen = false;
          if (annoUi.barOpen) closeAnnoBar();
          if (reader.toolbarVisible) reader.toolbarVisible = false;
          if (reader.kind === "epub") {
            animateEpubTurn(dx < 0 ? "next" : "prev", dx);
          } else {
            if (dx < 0) readerNextAction(false);
            else readerPrevAction(false);
          }
        } else if (reader.kind === "epub") {
          setEpubMountTransform(0, 1, 180);
        }
      }

      function onStageSwipeCancel() {
        stageSwipe = null;
        if (reader.kind === "epub") setEpubMountTransform(0, 1, 180);
      }

      function onEpubStageClick(e) {
        if (Date.now() < suppressTapUntil) return;
        if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error || !e) return;
        const target = e.target;
        if (target && target.closest && target.closest("button, a[href], input, textarea, select, .reader-status")) return;
        handleEpubViewportTap(e.clientX, e.clientY);
      }

      watch(epubStageEl, (el, _prev, onCleanup) => {
        if (!el) return;
        const onMove = (ev) => {
          if (reader.kind === "epub") onStageSwipeMove(ev);
        };
        const onWheel = (ev) => {
          if (reader.kind === "epub") handleEpubWheel(ev);
        };
        el.addEventListener("touchmove", onMove, { passive: false });
        el.addEventListener("wheel", onWheel, { passive: false });
        onCleanup(() => {
          el.removeEventListener("touchmove", onMove);
          el.removeEventListener("wheel", onWheel);
        });
      }, { immediate: true });

      const epubStageResizeObserver = typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            if (!reader.open || reader.kind !== "epub" || !epubRenditionInstance) return;
            clearTimeout(epubRelayoutTimer);
            epubRelayoutTimer = setTimeout(() => {
              if (reader.open && reader.kind === "epub" && epubRenditionInstance) {
                relayoutEpubReader(false);
              }
            }, 120);
          })
        : null;
      watch(epubStageEl, (el) => {
        if (!epubStageResizeObserver) return;
        epubStageResizeObserver.disconnect();
        if (el) epubStageResizeObserver.observe(el);
      });

      function updateActiveHeading() {
        const el = readerScrollEl.value;
        if (!el || reader.mdToc.length === 0) return;
        if (isPagedDom()) {
          const geo = measurePagedGeometry();
          if (!geo) return;
          let activeId = reader.mdToc[0].id;
          for (let i = 0; i < reader.mdToc.length; i++) {
            const node = el.querySelector("#" + reader.mdToc[i].id);
            if (!node) continue;
            const rects = node.getClientRects();
            const pg = rects.length ? clamp(Math.floor(startColOfRect(rects[0], geo.origin, geo.vStride) / geo.cols), 0, reader.pages - 1) : 0;
            if (pg <= reader.page) activeId = reader.mdToc[i].id;
            else break;
          }
          reader.activeHeading = activeId;
          return;
        }
        const threshold = el.scrollTop + 96;
        let active = reader.mdToc[0].id;
        for (let i = 0; i < reader.mdToc.length; i++) {
          const node = el.querySelector("#" + reader.mdToc[i].id);
          if (node && node.offsetTop <= threshold) {
            active = reader.mdToc[i].id;
          } else if (node) {
            break;
          }
        }
        reader.activeHeading = active;
      }

      function updateReaderProgress() {
        const frac = scrollFraction();
        reader.currentScrollRatio = frac;
        const anchor = captureAnchor();
        reader.currentBlock = anchor.block !== undefined ? anchor.block : -1;
        let pct;
        if (reader.kind === "md") {
          if (reader.total > 1) {
            pct = ((reader.current + frac) / Math.max(reader.total, 1)) * 100;
          } else {
            const el = readerScrollEl.value;
            const max = el ? (el.scrollHeight - el.clientHeight) : 0;
            const singleScreen = isPagedDom() ? reader.pages <= 1 : max <= 4;
            pct = singleScreen ? 100 : frac * 100;
          }
          updateActiveHeading();
        } else {
          const total = Math.max(reader.total, 1);
          pct = ((reader.current + frac) / total) * 100;
        }
        reader.progress = Math.round(clamp(pct, 0, 100) * 10) / 10;
      }

      function buildReaderPayload() {
        if (reader.book && reader.chmWeb && !isRestoringProgress) {
          return buildChmWebPayload();
        }
        if (!reader.book || reader.loading || reader.error || isRestoringProgress) return null;
        const effectiveProgress = Math.max(Number(reader.progress) || 0, 1);
        if (reader.kind === "text") {
          if (!reader.total) return null;
          const frac = Math.round(scrollFraction() * 10000) / 10000;
          return {
            rel_key: reader.book.rel_key,
            progress: effectiveProgress,
            locator: Object.assign({
              type: "text",
              chapter: reader.current,
              scrollRatio: frac,
              scroll: frac,
            }, captureAnchor(), reader.chmInfo ? { chmWeb: false, chmPage: reader.chmPage || "" } : {}),
          };
        }
        if (reader.kind === "md") {
          if (!reader.mdHtml) return null;
          const frac = Math.round(scrollFraction() * 10000) / 10000;
          return {
            rel_key: reader.book.rel_key,
            progress: effectiveProgress,
            locator: Object.assign({
              type: "md",
              chapter: reader.current || 0,
              scrollRatio: frac,
              scroll: frac,
              heading: reader.activeHeading,
            }, captureAnchor()),
          };
        }
        if (reader.kind === "epub") {
          return {
            rel_key: reader.book.rel_key,
            progress: effectiveProgress,
            locator: {
              type: "epub",
              cfi: reader.epubCurrentCfi || "",
              href: reader.epubCurrentHref || "",
            },
          };
        }
        if (reader.kind === "pdf") {
          if (!reader.total && !reader.pdfNativeMode) return null;
          return {
            rel_key: reader.book.rel_key,
            progress: effectiveProgress,
            locator: {
              type: "pdf",
              page: reader.current || 1,
              scale: reader.pdfScale,
            },
          };
        }
        return null;
      }

      async function saveReaderState(payload) {
        const body = payload || buildReaderPayload();
        if (!body) return;
        try {
          const res = await postJson("/api/state", body, 10000);
          if (res && res.state) patchLocalBook(body.rel_key, res.state);
        } catch (_e) {
          /* 进度保存失败时静默忽略 */
        }
      }

      function scheduleSave() {
        if (isRestoringProgress) return;
        clearTimeout(readerSaveTimer);
        readerSaveTimer = setTimeout(() => {
          if (!isRestoringProgress) {
            saveReaderState();
          }
        }, 800);
      }

      function onReaderScroll() {
        if (anchorHold) {
          if (anchorHold.selfScroll) anchorHold.selfScroll = false;
          else anchorHold = null;
        }
        if (isRestoringProgress) return;
        if (reader.kind !== "text" && reader.kind !== "md") return;
        if (readerScrollRaf) return;
        readerScrollRaf = requestAnimationFrame(() => {
          readerScrollRaf = 0;
          if (isRestoringProgress) return;
          updateReaderProgress();
          scheduleSave();
        });
      }

      /* ------------------------------ 安全销毁 EPUB / PDF 实例 ------------------------------ */
      async function destroyNativeInstances() {
        pdfRenderSeq++;
        if (Array.isArray(pdfRenderTasks) && pdfRenderTasks.length) {
          pdfRenderTasks.forEach((t) => {
            if (t && typeof t.cancel === "function") {
              try { t.cancel(); } catch (_e) { /* ignore */ }
            }
          });
        }
        pdfRenderTasks = [];
        if (Array.isArray(pdfTextLayerTasks) && pdfTextLayerTasks.length) {
          pdfTextLayerTasks.forEach((t) => {
            if (t && typeof t.cancel === "function") {
              try { t.cancel(); } catch (_e) { /* ignore */ }
            }
          });
        }
        pdfTextLayerTasks = [];

        if (pdfDocInstance && typeof pdfDocInstance.destroy === "function") {
          try { await pdfDocInstance.destroy(); } catch (_e) { /* ignore */ }
        }
        pdfDocInstance = null;

        clearTimeout(epubLocationsTimer);
        clearTimeout(epubRelayoutTimer);
        clearTimeout(epubTypoTimer);
        clearTimeout(epubTransformResetTimer);
        clearTimeout(epubOverlayClearSelTimer);
        clearEpubOverlayLongPress();
        epubOverlaySwipe = null;
        epubTypoAnchorCfi = "";
        epubTurning = false;

        clearEpubRenderedAnnotations();
        if (epubBookInstance && epubBookInstance.locations) {
          try {
            clearTimeout(epubBookInstance.locations.processingTimeout);
            if (epubBookInstance.locations.q && typeof epubBookInstance.locations.q.stop === "function") {
              epubBookInstance.locations.q.stop();
            }
          } catch (_e) { /* ignore */ }
        }
        if (epubRenditionInstance && typeof epubRenditionInstance.destroy === "function") {
          try { epubRenditionInstance.destroy(); } catch (_e) { /* ignore */ }
        }
        epubRenditionInstance = null;
        epubIsFixedLayout = false;
        reader.epubFixedLayout = false;
        reader.epubIsTwoPage = false;
        reader.epubSelecting = false;

        if (epubBookInstance && typeof epubBookInstance.destroy === "function") {
          try { epubBookInstance.destroy(); } catch (_e) { /* ignore */ }
        }
        epubBookInstance = null;

        const epubMount = document.getElementById("epub-viewer-mount");
        if (epubMount) epubMount.innerHTML = "";

        ["pdf-canvas-mount", "pdf-canvas-mount-2"].forEach((cid) => {
          const c = document.getElementById(cid);
          if (c) {
            const ctx = c.getContext("2d");
            if (ctx) ctx.clearRect(0, 0, c.width, c.height);
          }
        });
        ["pdf-text-layer-1", "pdf-text-layer-2", "pdf-hl-layer-1", "pdf-hl-layer-2"].forEach((lid) => {
          const l = document.getElementById(lid);
          if (l) l.innerHTML = "";
        });
      }

      /* ------------------------------ TXT / UMD 加载 ------------------------------ */
      async function loadChapter(idx, position, keepRestoreLock) {
        if (!reader.book) return false;
        const seq = ++readerLoadSeq;
        reader.pendingChapter = idx;
        reader.pendingScroll = position;
        pagedAnchor = null;
        reader.loading = true;
        reader.error = "";
        isRestoringProgress = true;

        try {
          const data = await fetchChapter(reader.book.rel_key, idx);
          if (seq !== readerLoadSeq || !reader.open) return false;
          reader.title = data.title || reader.title;
          reader.author = data.author || "";
          if (!reader.chapters.length || reader.chapters.length !== (data.chapters || []).length) {
            reader.chapters = Array.isArray(data.chapters) ? data.chapters : [];
          }
          reader.total = data.total_chapters || 1;
          reader.current = data.current_chapter || 0;
          reader.chapterTitle = data.chapter_title || "";
          reader.content = data.content || "";
          reader.loading = false;

          await nextTick();
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (seq !== readerLoadSeq || !reader.open) return false;

          restorePosition(position);
          updateReaderProgress();
          if (isPagedDom()) setTimeout(scheduleRelayout, 280);
          return true;
        } catch (err) {
          if (seq === readerLoadSeq) {
            reader.error = "读取失败：" + err.message;
            reader.loading = false;
          }
          return false;
        } finally {
          if (seq === readerLoadSeq && !keepRestoreLock) {
            isRestoringProgress = false;
          }
        }
      }

      /* ------------------------------ Markdown 加载 ------------------------------ */
      /* 清理 Pandoc/网页转 Markdown 留下的固定宽度 `\` 硬折行，避免在双页窄栏下产生碎行 */
      function normalizeNovelMarkdown(src) {
        if (!src || !src.includes("\\\n")) return { text: src, normalized: false };
        const lines = src.replace(/\r\n?/g, "\n").split("\n");
        let bsLines = 0;
        for (let i = 0; i < lines.length; i++) {
          if (/\\$/.test(lines[i])) bsLines++;
        }
        if (bsLines < 3) return { text: src, normalized: false };

        let stripFourSpaces = false;
        for (let i = 0; i < Math.min(6, lines.length); i++) {
          if (/^- -\s*\\?\s*$/.test(lines[i].trim())) { stripFourSpaces = true; break; }
        }

        const out = [];
        let inFence = false;
        let buf = "";
        const flushBuf = () => { if (buf) { out.push(buf); buf = ""; } };
        const isStructural = (s) => /^(?:#{1,6}\s|>|\s*[-*+]\s|\s*\d+\.\s|\||```|~~~|<\/?(?:table|tr|td|th|div|p|a|img|hr|br|ul|ol|li|blockquote|pre|h[1-6])\b)/i.test(s);

        for (let i = 0; i < lines.length; i++) {
          let raw = lines[i];
          if (/^\s*(```|~~~)/.test(raw)) {
            flushBuf();
            inFence = !inFence;
            out.push(raw);
            continue;
          }
          if (inFence) { out.push(raw); continue; }

          if (stripFourSpaces) {
            if (/^- -\s*\\?\s*$/.test(raw.trim())) { flushBuf(); continue; }
            if (raw.startsWith("    ")) raw = raw.slice(4);
          }

          if (/^[\s\u00a0\u3000]*\\?[\s\u00a0\u3000]*$/.test(raw)) {
            flushBuf();
            if (out.length > 0 && out[out.length - 1] !== "") out.push("");
            continue;
          }

          const hasHardBreak = /\\$/.test(raw);
          const line = hasHardBreak ? raw.slice(0, -1) : raw;

          if (isStructural(line)) {
            flushBuf();
            out.push(line);
            continue;
          }

          const hasParaIndent = /^[\s\u00a0\u3000]*[\u00a0\u3000]{2,}/.test(line);
          const cleanText = line
            .replace(/^[\s\u00a0\u3000]+|[\s\u00a0\u3000]+$/g, "")
            .replace(/[\s\u00a0\u3000]+(\*\*|__)$/, "$1");
          if (!cleanText) {
            flushBuf();
            if (out.length > 0 && out[out.length - 1] !== "") out.push("");
            continue;
          }
          if (/^[-=]{2,}$/.test(cleanText)) {
            flushBuf();
            if (out.length > 0 && out[out.length - 1] !== "") out.push("");
            out.push("---");
            out.push("");
            continue;
          }

          const formatted = hasParaIndent ? ("\u3000\u3000" + cleanText) : cleanText;
          if (!buf) {
            buf = formatted;
          } else if (hasParaIndent) {
            flushBuf();
            out.push("");
            buf = formatted;
          } else {
            const prevChar = buf.slice(-1);
            const nextChar = cleanText.charAt(0);
            const needSpace = /[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextChar);
            buf += (needSpace ? " " : "") + cleanText;
          }

          if (buf && !hasHardBreak && cleanText.length < 24 && !/[，、；,]$/.test(cleanText)) {
            flushBuf();
            out.push("");
          }
        }
        flushBuf();
        return { text: out.join("\n"), normalized: true };
      }

      function renderMarkdown(src, folder) {
        const norm = normalizeNovelMarkdown(src || "");
        let html;
        if (window.marked && typeof window.marked.parse === "function") {
          html = window.marked.parse(norm.text, { gfm: true, breaks: !norm.normalized });
        } else {
          html = "<pre><code>" + escapeHtml(norm.text) + "</code></pre>";
        }
        html = sanitizeHtml(html);

        const doc = document.implementation.createHTMLDocument("");
        const box = doc.createElement("div");
        box.innerHTML = html;

        const toc = [];
        box.querySelectorAll("h1, h2, h3").forEach((h, i) => {
          const id = "md-h-" + i;
          h.id = id;
          toc.push({ id: id, level: Number(h.tagName.slice(1)), text: (h.textContent || "").trim() });
        });
        box.querySelectorAll("a[href]").forEach((a) => {
          const href = a.getAttribute("href") || "";
          if (/^https?:/i.test(href)) {
            a.setAttribute("target", "_blank");
            a.setAttribute("rel", "noopener noreferrer");
          }
        });
        box.querySelectorAll("img[src]").forEach((img) => {
          const s = img.getAttribute("src") || "";
          if (!/^(https?:|data:|blob:|\/)/i.test(s)) {
            img.setAttribute("src", "/api/raw?path=" + encodeURIComponent(joinRelPath(folder, s)));
          }
          img.setAttribute("loading", "lazy");
        });
        if (window.hljs && typeof window.hljs.highlightElement === "function") {
          box.querySelectorAll("pre code").forEach((code) => {
            try { window.hljs.highlightElement(code); } catch (_e) { /* ignore */ }
          });
        }
        box.querySelectorAll("table").forEach((table) => {
          const wrap = doc.createElement("div");
          wrap.className = "table-wrap";
          table.parentNode.insertBefore(wrap, table);
          wrap.appendChild(table);
        });
        return { html: box.innerHTML, toc: toc };
      }

      async function loadMarkdown(idxOrPos, position, keepRestoreLock) {
        if (!reader.book) return false;
        let idx = 0;
        let pos = position;
        let keepLock = keepRestoreLock;
        if (typeof idxOrPos === "number" && Number.isFinite(idxOrPos)) {
          idx = Math.max(0, Math.floor(idxOrPos));
        } else {
          pos = idxOrPos;
          keepLock = Boolean(position);
        }
        const seq = ++readerLoadSeq;
        reader.pendingChapter = idx;
        reader.pendingScroll = pos;
        pagedAnchor = null;
        reader.loading = true;
        reader.error = "";
        isRestoringProgress = true;

        try {
          const data = await fetchChapter(reader.book.rel_key, idx);
          if (seq !== readerLoadSeq || !reader.open) return false;
          reader.title = data.title || reader.title;
          reader.author = data.author || "";
          if (!reader.chapters.length || reader.chapters.length !== (data.chapters || []).length) {
            reader.chapters = Array.isArray(data.chapters) ? data.chapters : [];
          }
          reader.total = data.total_chapters || 1;
          reader.current = data.current_chapter || 0;
          reader.chapterTitle = data.chapter_title || "";
          const rendered = renderMarkdown(data.content || "", reader.book.folder || "");
          reader.mdToc = rendered.toc;
          reader.activeHeading = rendered.toc.length ? rendered.toc[0].id : "";
          reader.mdRawHtml = rendered.html;
          rebuildMarkdownWithAnnotations(false);
          reader.loading = false;

          await nextTick();
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (seq !== readerLoadSeq || !reader.open) return false;

          restorePosition(pos);
          updateReaderProgress();
          if (isPagedDom()) setTimeout(scheduleRelayout, 280);
          return true;
        } catch (err) {
          if (seq === readerLoadSeq) {
            reader.error = "读取失败：" + err.message;
            reader.loading = false;
          }
          return false;
        } finally {
          if (seq === readerLoadSeq && !keepLock) {
            isRestoringProgress = false;
          }
        }
      }

      /* ------------------------------ EPUB 阅读内核 (jszip + epub.js) ------------------------------ */
      function flattenEpubNav(items, level, out) {
        if (!Array.isArray(items)) return out;
        items.forEach((item) => {
          if (!item) return;
          out.push({
            label: (item.label || "").trim() || "未命名章节",
            href: item.href || "",
            level: Math.min(3, level),
          });
          if (Array.isArray(item.subitems) && item.subitems.length > 0) {
            flattenEpubNav(item.subitems, level + 1, out);
          }
        });
        return out;
      }

      function normalizeEpubHrefBase(href) {
        const clean = String(href || "").split("#")[0].trim().replace(/^\.\//, "");
        try {
          return decodeURIComponent(clean).toLowerCase();
        } catch (_e) {
          return clean.toLowerCase();
        }
      }

      function isEpubTocActive(item) {
        if (!item || !item.href || !reader.epubCurrentHref) return false;
        if (item.href === reader.epubCurrentHref) return true;
        const a = normalizeEpubHrefBase(item.href);
        const b = normalizeEpubHrefBase(reader.epubCurrentHref);
        if (!a || !b) return false;
        return a === b || a.endsWith("/" + b) || b.endsWith("/" + a);
      }

      /* 精确计算 EPUB 挂载区偶像素尺寸与栏间距，消除奇数/小数宽度及 DPI 缩放导致的双栏偏移 */
      function computeEpubStageBox() {
        const stageEl = epubStageEl.value || document.querySelector(".epub-stage");
        const mountEl = document.getElementById("epub-viewer-mount");
        if (!stageEl || !mountEl) return null;
        const cs = getComputedStyle(stageEl);
        const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
        const rawStageW = stageEl.clientWidth || window.innerWidth || 360;
        const rawStageH = stageEl.clientHeight || window.innerHeight || 600;
        const availW = Math.max(240, rawStageW - padX);
        const availH = Math.max(200, rawStageH - padY);

        const wantTwoPage = viewportWidth.value >= 860 && viewportHeight.value >= 500 && prefs.epubSpread !== "none";
        const maxW = wantTwoPage ? 1160 : 760;
        const w = Math.max(240, Math.floor(Math.min(availW, maxW) / 2) * 2);
        const h = Math.max(200, Math.floor(availH));
        const gap = wantTwoPage ? (w >= 960 ? 56 : 44) : (w >= 600 ? 48 : 32);
        const spread = wantTwoPage ? "auto" : "none";
        const minSpreadWidth = wantTwoPage ? Math.min(700, w) : 99999;

        mountEl.style.width = w + "px";
        mountEl.style.height = h + "px";
        return { w, h, gap, spread, minSpreadWidth, wantTwoPage };
      }

      /* 修复 epub.js 在双栏翻页/跨章/缩放下因 1px 容差不足导致跳页、漂移或末页失灵的问题 */
      function patchEpubManagerPagination(manager) {
        if (!manager || manager.__rbookPatched) return;
        manager.__rbookPatched = true;

        const isHorizPaginatedLtr = () =>
          Boolean(
            manager.isPaginated &&
            manager.settings &&
            manager.settings.axis === "horizontal" &&
            (!manager.settings.direction || manager.settings.direction === "ltr")
          );

        const snapScrollLeft = () => {
          if (!isHorizPaginatedLtr() || !manager.container || !manager.layout || !manager.layout.delta) return;
          const delta = manager.layout.delta;
          const maxLeft = Math.max(0, Math.round((manager.container.scrollWidth - delta) / delta) * delta);
          const snapped = clamp(Math.round(manager.container.scrollLeft / delta) * delta, 0, maxLeft);
          if (Math.abs(manager.container.scrollLeft - snapped) > 0.5) {
            manager.scrollTo(snapped, 0, true);
          }
        };

        const origNext = manager.next.bind(manager);
        manager.next = function () {
          if (!isHorizPaginatedLtr() || !this.views || !this.views.length || !this.layout || !this.layout.delta) {
            return origNext();
          }
          const delta = this.layout.delta;
          const cur = Math.round(this.container.scrollLeft / delta) * delta;
          if (cur + delta + delta <= this.container.scrollWidth + 4) {
            this.scrollTo(cur + delta, 0, true);
            return Promise.resolve();
          }
          const res = origNext();
          if (res && typeof res.then === "function") {
            return res.then((v) => {
              snapScrollLeft();
              return v;
            });
          }
          return res;
        };

        const origPrev = manager.prev.bind(manager);
        manager.prev = function () {
          if (!isHorizPaginatedLtr() || !this.views || !this.views.length || !this.layout || !this.layout.delta) {
            return origPrev();
          }
          const delta = this.layout.delta;
          const cur = Math.round(this.container.scrollLeft / delta) * delta;
          if (cur > 4) {
            this.scrollTo(Math.max(0, cur - delta), 0, true);
            return Promise.resolve();
          }
          const res = origPrev();
          if (res && typeof res.then === "function") {
            return res.then((v) => {
              const maxLeft = Math.max(0, Math.round((this.container.scrollWidth - delta) / delta) * delta);
              this.scrollTo(maxLeft, 0, true);
              return v;
            });
          }
          return res;
        };

        const origMoveTo = manager.moveTo.bind(manager);
        manager.moveTo = function (offset, width) {
          origMoveTo(offset, width);
          snapScrollLeft();
        };
      }

      async function relayoutEpubReader(forceReload, overrideCfi) {
        if (!reader.open || reader.kind !== "epub" || !epubRenditionInstance || !epubBookInstance) return;
        const box = computeEpubStageBox();
        if (!box) return;
        const rendition = epubRenditionInstance;
        const curStage = rendition.manager && rendition.manager._stageSize;
        const sizeChanged = !curStage || curStage.width !== box.w || curStage.height !== box.h;
        const curGap = rendition.settings ? rendition.settings.gap : -1;
        const curSpread = rendition.settings ? rendition.settings.spread : "";
        const layoutChanged = sizeChanged || curGap !== box.gap || curSpread !== box.spread;
        if (!forceReload && !layoutChanged) return;

        const targetCfi =
          overrideCfi ||
          (rendition.location && rendition.location.start && rendition.location.start.cfi) ||
          reader.epubCurrentCfi ||
          reader.epubCurrentHref ||
          "";

        const wasRestoring = isRestoringProgress;
        isRestoringProgress = true;
        reader.epubSelecting = false;
        try {
          if (rendition.settings) {
            rendition.settings.width = box.w;
            rendition.settings.height = box.h;
            rendition.settings.gap = box.gap;
            rendition.settings.spread = box.spread;
            rendition.settings.minSpreadWidth = box.minSpreadWidth;
          }
          if (rendition._layout) {
            rendition._layout.spread(box.spread, box.minSpreadWidth);
          }
          if (sizeChanged) {
            const hadLoc = Boolean(rendition.location && rendition.location.start);
            rendition.resize(box.w, box.h, targetCfi || undefined);
            if (!hadLoc) {
              await rendition.display(targetCfi || undefined);
            } else {
              await rendition.q.enqueue(() => Promise.resolve());
            }
          } else {
            if (rendition.manager) {
              rendition.manager.clear();
              rendition.manager.updateLayout();
            }
            await rendition.display(targetCfi || undefined);
          }
          if (!reader.open || reader.kind !== "epub" || epubRenditionInstance !== rendition) return;
          applyEpubThemeAndTypography();
          syncEpubAnnotations();
          reader.epubIsTwoPage = Boolean(rendition._layout && rendition._layout.divisor === 2);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        } catch (_e) {
          /* ignore */
        } finally {
          isRestoringProgress = wasRestoring;
        }
      }

      async function loadEpubBook(initialCfiOrHref, keepRestoreLock) {
        if (!reader.book) return false;
        const seq = ++readerLoadSeq;
        const relKey = reader.book.rel_key;
        reader.loading = true;
        reader.error = "";
        isRestoringProgress = true;

        await destroyNativeInstances();

        /* 异步触发后端提取 EPUB 封面并缓存（4 秒超时保护） */
        postJson("/api/cover/extract", { path: relKey }, 6000)
          .then((res) => {
            if (res && res.has_cover && res.cover_url) {
              patchBookCover(relKey, res.cover_url);
            }
          })
          .catch(() => {});

        try {
          if (typeof window.ePub !== "function") {
            throw new Error("EPUB.js 组件尚未就绪");
          }

          const resp = await fetch("/api/raw?path=" + encodeURIComponent(relKey));
          if (!resp.ok) {
            throw new Error("HTTP " + resp.status);
          }
          const arrayBuffer = await resp.arrayBuffer();
          if (seq !== readerLoadSeq || !reader.open) return false;

          const mountEl = document.getElementById("epub-viewer-mount");
          if (!mountEl) {
            throw new Error("未找到 EPUB 原生挂载容器 #epub-viewer-mount");
          }
          mountEl.innerHTML = "";
          setEpubMountTransform(0, 1, 0);

          /* 创建非响应式 EPUB 实例，先解包 metadata / spine 以识别固定版式漫画与方向 */
          const bookInst = markRaw(window.ePub(arrayBuffer));
          epubBookInstance = bookInst;
          await bookInst.opened;
          if (seq !== readerLoadSeq || !reader.open) return false;

          const metaPkg = (bookInst.package && bookInst.package.metadata) || {};
          epubIsFixedLayout = metaPkg.layout === "pre-paginated";
          reader.epubFixedLayout = epubIsFixedLayout;

          /* 固定版式右开本（如日漫 RTL）统一转为与普通书一致的左→右翻页及双页排布，同时规避 epub.js RTL 双页卡死 */
          if (epubIsFixedLayout && metaPkg.direction === "rtl" && bookInst.spine && Array.isArray(bookInst.spine.spineItems)) {
            bookInst.spine.spineItems.forEach((sec) => {
              if (!sec || !Array.isArray(sec.properties)) return;
              sec.properties = sec.properties.map((p) => {
                if (p === "page-spread-right") return "page-spread-left";
                if (p === "page-spread-left") return "page-spread-right";
                return p;
              });
            });
          }

          /* 在 Contents.fit() 之前为缺失 viewport 的固定版式页面补齐元数据 */
          if (epubIsFixedLayout && bookInst.spine && bookInst.spine.hooks && bookInst.spine.hooks.content) {
            try {
              bookInst.spine.hooks.content.register((doc) => {
                try { ensureFixedLayoutDocument(doc, metaPkg.viewport, false); } catch (_e) { /* ignore */ }
              });
            } catch (_e) { /* ignore */ }
          }

          const box = computeEpubStageBox();
          const renderOpts = {
            width: box ? box.w : "100%",
            height: box ? box.h : "100%",
            spread: box ? box.spread : (prefs.epubSpread || "auto"),
            minSpreadWidth: box ? box.minSpreadWidth : 700,
            flow: "paginated",
          };
          if (box && !epubIsFixedLayout) {
            renderOpts.gap = box.gap;
          }
          if (epubIsFixedLayout && metaPkg.direction === "rtl") {
            renderOpts.direction = "ltr";
          }

          const rendition = markRaw(bookInst.renderTo(mountEl, renderOpts));
          epubRenditionInstance = rendition;

          /* 视图挂载时确保 manager 补丁生效，并防止电子书 OPF 的 spread 元数据强制覆盖用户单/双页设置 */
          rendition.on("attached", () => {
            if (seq !== readerLoadSeq) return;
            patchEpubManagerPagination(rendition.manager);
            if (!epubIsFixedLayout && box) {
              if (rendition.settings) {
                rendition.settings.spread = box.spread;
                rendition.settings.minSpreadWidth = box.minSpreadWidth;
                rendition.settings.gap = box.gap;
              }
              if (rendition._layout) {
                rendition._layout.spread(box.spread, box.minSpreadWidth);
              }
              if (rendition.manager) {
                rendition.manager.updateLayout();
              }
            }
            reader.epubIsTwoPage = Boolean(rendition._layout && rendition._layout.divisor === 2);
          });

          rendition.on("layout", (props) => {
            if (seq === readerLoadSeq) {
              reader.epubIsTwoPage = Boolean(props && props.divisor === 2);
            }
          });

          /* iframe 创建后第一时间同步底色，杜绝切章或初次加载瞬间闪白 */
          try {
            rendition.hooks.render.register((view) => {
              try {
                const bg = readerThemeObj.value.bg;
                if (view && view.iframe) view.iframe.style.backgroundColor = bg;
                if (view && view.element) view.element.style.backgroundColor = bg;
              } catch (_e) { /* ignore */ }
            });
          } catch (_e) { /* ignore */ }

          /* 每个章节 iframe 渲染时写入完整主题样式，并对固定版式单图漫画页进行全容器居中等比适配 */
          try {
            rendition.hooks.content.register((contents) => {
              try {
                if (epubIsFixedLayout) {
                  ensureFixedLayoutDocument(contents.document, metaPkg.viewport, true);
                }
                injectFrameTheme(contents.document, buildCurrentEpubFrameCss());
                if (!epubIsFixedLayout) {
                  bindEpubContentInteractions(contents);
                }
              } catch (_e) { /* ignore */ }
            });
          } catch (_e) { /* ignore */ }

          applyEpubThemeAndTypography();

          /* 提取元信息与目录 */
          try {
            const meta = await bookInst.loaded.metadata;
            if (seq === readerLoadSeq && meta) {
              if (meta.title) reader.title = meta.title;
              if (meta.creator) reader.author = meta.creator;
            }
          } catch (_e) { /* ignore */ }

          try {
            const nav = await bookInst.loaded.navigation;
            if (seq === readerLoadSeq && nav && Array.isArray(nav.toc)) {
              reader.epubToc = flattenEpubNav(nav.toc, 1, []);
              reader.total = reader.epubToc.length || 1;
            }
          } catch (_e) { /* ignore */ }

          rendition.on("relocated", (location) => {
            if (seq !== readerLoadSeq || !location || !location.start) return;
            const cfi = location.start.cfi || "";
            const href = location.start.href || "";
            reader.epubCurrentCfi = cfi;
            reader.epubCurrentHref = href;

            /* 匹配当前章节名 */
            const matchedToc = reader.epubToc.find((t) => href && t.href && (t.href === href || normalizeEpubHrefBase(t.href) === normalizeEpubHrefBase(href)));
            if (matchedToc) {
              reader.chapterTitle = matchedToc.label;
            }

            if (isRestoringProgress) {
              return;
            }

            /* 计算百分比进度 */
            let pct = reader.progress;
            if (!epubIsFixedLayout && bookInst.locations && bookInst.locations.length() > 0 && cfi) {
              const p = bookInst.locations.percentageFromCfi(cfi);
              if (typeof p === "number" && !Number.isNaN(p)) {
                pct = p * 100;
              }
            } else if (location.start.index !== undefined && bookInst.spine && bookInst.spine.length) {
              const totalSpine = Math.max(bookInst.spine.length, 1);
              if (epubIsFixedLayout) {
                pct = totalSpine <= 1
                  ? 100
                  : (location.start.index <= 0 ? 0 : ((location.start.index + 1) / totalSpine) * 100);
              } else if (location.atEnd) {
                pct = 100;
              } else {
                const disp = location.start.displayed || {};
                const dispPage = Math.max(1, Number(disp.page || 1));
                const dispTotal = Math.max(1, Number(disp.total || 1));
                pct = ((location.start.index + (dispPage - 1) / dispTotal) / totalSpine) * 100;
              }
            }
            reader.progress = Math.round(clamp(pct, 0, 100) * 10) / 10;
            scheduleSave();
          });

          /* EPUB 键盘快捷键支持 */
          rendition.on("keyup", (ev) => {
            if (!ev) return;
            if (ev.key === "ArrowLeft") epubPrevPage();
            else if (ev.key === "ArrowRight") epubNextPage();
            else if (ev.key === "Escape") closeReader();
          });

          if (initialCfiOrHref) {
            await rendition.display(initialCfiOrHref);
          } else {
            await rendition.display();
          }

          if (seq !== readerLoadSeq || !reader.open) return false;
          patchEpubManagerPagination(rendition.manager);
          applyEpubThemeAndTypography();
          syncEpubAnnotations();
          reader.epubIsTwoPage = Boolean(rendition._layout && rendition._layout.divisor === 2);
          reader.loading = false;

          /* 等待 reportLocation 的两帧 rAF 完成，避免解除恢复锁瞬间被旧 rAF 覆写进度 */
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

          /* 后台按需生成精确 locations 索引（超过 200 章节的超大合集采用轻量化章节页码估算，防止移动端卡死） */
          const spineLen = bookInst.spine && bookInst.spine.spineItems ? bookInst.spine.spineItems.length : 0;
          if (!epubIsFixedLayout && spineLen > 0 && spineLen <= 200) {
            clearTimeout(epubLocationsTimer);
            epubLocationsTimer = setTimeout(() => {
              if (seq !== readerLoadSeq || !reader.open || epubBookInstance !== bookInst) return;
              bookInst.ready
                .then(() => {
                  if (seq !== readerLoadSeq || !reader.open || epubBookInstance !== bookInst) return null;
                  return bookInst.locations.generate(1600);
                })
                .then(() => {
                  if (seq === readerLoadSeq && reader.epubCurrentCfi && bookInst.locations.length() > 0 && !isRestoringProgress) {
                    const p = bookInst.locations.percentageFromCfi(reader.epubCurrentCfi);
                    if (typeof p === "number" && !Number.isNaN(p)) {
                      reader.progress = Math.round(clamp(p * 100, 0, 100) * 10) / 10;
                    }
                  }
                })
                .catch(() => {});
            }, 900);
          }

          return true;
        } catch (err) {
          if (seq === readerLoadSeq) {
            reader.error = "EPUB 解析失败：" + err.message;
            reader.loading = false;
          }
          return false;
        } finally {
          if (seq === readerLoadSeq && !keepRestoreLock) {
            isRestoringProgress = false;
          }
        }
      }

      function setEpubMountTransform(tx, _op, durMs) {
        const el = document.getElementById("epub-viewer-mount");
        if (!el) return;
        clearTimeout(epubTransformResetTimer);
        const px = Math.round(tx || 0);
        const dur = Number(durMs || 0);
        el.style.setProperty("--epub-dur", dur + "ms");
        if (px === 0 && dur <= 0) {
          el.style.setProperty("--epub-transform", "none");
        } else {
          el.style.setProperty("--epub-transform", "translate3d(" + px + "px, 0, 0)");
          if (px === 0 && dur > 0) {
            epubTransformResetTimer = setTimeout(() => {
              const curEl = document.getElementById("epub-viewer-mount");
              if (curEl) {
                curEl.style.setProperty("--epub-dur", "0ms");
                curEl.style.setProperty("--epub-transform", "none");
              }
            }, dur + 20);
          }
        }
      }

      async function animateEpubTurn(dir) {
        if (!epubRenditionInstance) return;
        reader.epubSelecting = false;
        if (epubTurning) {
          setEpubMountTransform(0, 1, 160);
          return;
        }
        epubTurning = true;
        const isNext = dir === "next";
        const inShift = isNext ? 16 : -16;
        try {
          const turnPromise = isNext ? epubRenditionInstance.next() : epubRenditionInstance.prev();
          await Promise.race([
            turnPromise,
            new Promise((resolve) => setTimeout(resolve, 2500)),
          ]);
          setEpubMountTransform(inShift, 1, 0);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          setEpubMountTransform(0, 1, 160);
        } catch (_e) {
          setEpubMountTransform(0, 1, 0);
        } finally {
          setTimeout(() => { epubTurning = false; }, 90);
        }
      }

      function epubPrevPage() {
        animateEpubTurn("prev");
      }

      function epubNextPage() {
        animateEpubTurn("next");
      }

      function onEpubTap(e) {
        if (Date.now() < suppressTapUntil) return;
        if (!reader.open || reader.kind !== "epub" || reader.loading || reader.error || !e) return;
        handleEpubViewportTap(e.clientX, e.clientY);
      }

      function goEpubHref(href) {
        if (!href || !epubRenditionInstance) return;
        reader.epubSelecting = false;
        if (window.innerWidth <= 820) reader.tocOpen = false;
        try {
          if (epubBookInstance && epubBookInstance.spine && typeof epubBookInstance.spine.get === "function") {
            let resolved = epubBookInstance.spine.get(href);
            if (!resolved) {
              const targetBase = normalizeEpubHrefBase(href);
              const items = epubBookInstance.spine.spineItems || [];
              const hit = items.find((it) => {
                const itBase = normalizeEpubHrefBase(it && it.href);
                return itBase && (itBase === targetBase || itBase.endsWith("/" + targetBase) || targetBase.endsWith("/" + itBase));
              });
              if (hit && hit.href) {
                const hashIdx = String(href).indexOf("#");
                const frag = hashIdx >= 0 ? String(href).slice(hashIdx) : "";
                epubRenditionInstance.display(hit.href + frag);
                return;
              }
            }
          }
          epubRenditionInstance.display(href);
        } catch (_e) { /* ignore */ }
      }

      async function setEpubSpread(mode) {
        prefs.epubSpread = mode === "none" ? "none" : "auto";
        await nextTick();
        if (reader.open && reader.kind === "epub" && epubRenditionInstance) {
          await relayoutEpubReader(true);
        }
        if (reader.open && reader.kind === "pdf" && !reader.pdfNativeMode && pdfDocInstance) {
          nextTick(() => renderPdfPage(reader.current || 1));
        }
      }

      function toggleEpubSpread() {
        setEpubSpread(prefs.epubSpread === "auto" ? "none" : "auto");
      }

      watch(isTwoPageMode, () => {
        if (!reader.open) return;
        if (reader.kind === "pdf" && !reader.pdfNativeMode && pdfDocInstance) {
          nextTick(() => renderPdfPage(reader.current || 1));
        } else if ((reader.kind === "text" || reader.kind === "md") && isPaged.value) {
          scheduleRelayout();
        }
      });

      /* ------------------------------ PDF 阅读内核 (PDF.js + CMap 中文修复 + 64KB Range 流式 + 双页并排) ------------------------------ */
      async function renderSinglePdfCanvas(canvasId, pageNum, availW, twoPage, renderSeq, slotNum) {
        const page = await pdfDocInstance.getPage(pageNum);
        if (renderSeq !== pdfRenderSeq || !reader.open || reader.kind !== "pdf") return;
        const canvas = document.getElementById(canvasId);
        if (!canvas) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const fitWidth = twoPage
          ? Math.min(Math.max(200, Math.floor((availW - 16) / 2)), 820)
          : Math.min(availW, 1080);
        const fitScale = baseViewport.width > 0 ? (fitWidth / baseViewport.width) : 1;
        const userZoom = clamp(Number(reader.pdfScale) || 1.0, 0.5, 3.0);
        const actualScale = fitScale * userZoom;

        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const viewport = page.getViewport({ scale: actualScale });
        const cssW = Math.max(1, Math.round(viewport.width));
        const cssH = Math.max(1, Math.round(viewport.height));
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        canvas.style.width = cssW + "px";
        canvas.style.height = cssH + "px";

        const ctx = canvas.getContext("2d", { alpha: false });
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, viewport.width, viewport.height);

        const task = page.render({ canvasContext: ctx, viewport: viewport });
        pdfRenderTasks.push(task);
        await task.promise;
        if (renderSeq !== pdfRenderSeq || !reader.open || reader.kind !== "pdf") return;
        await renderPdfTextLayerForSlot(page, viewport, pageNum, slotNum || 1, renderSeq);
      }

      async function renderPdfPage(pageNum) {
        if (!pdfDocInstance || !reader.open || reader.kind !== "pdf" || reader.pdfNativeMode) return;
        const seq = ++pdfRenderSeq;
        const rawTarget = clamp(Math.round(Number(pageNum) || 1), 1, reader.total || 1);
        const twoPage = isTwoPageMode.value && (reader.total || 1) > 1;
        const leftPage = twoPage
          ? (rawTarget % 2 === 1 ? rawTarget : Math.max(1, rawTarget - 1))
          : rawTarget;
        const rightPage = (twoPage && leftPage < reader.total) ? leftPage + 1 : 0;

        reader.current = leftPage;
        reader.pdfRightPage = rightPage;
        reader.pdfPageInput = leftPage;
        reader.pdfRendering = true;

        try {
          if (pdfRenderTasks.length) {
            pdfRenderTasks.forEach((t) => {
              if (t && typeof t.cancel === "function") {
                try { t.cancel(); } catch (_e) { /* ignore */ }
              }
            });
            pdfRenderTasks = [];
          }
          if (pdfTextLayerTasks.length) {
            pdfTextLayerTasks.forEach((t) => {
              if (t && typeof t.cancel === "function") {
                try { t.cancel(); } catch (_e) { /* ignore */ }
              }
            });
            pdfTextLayerTasks = [];
          }

          const canvas = document.getElementById("pdf-canvas-mount");
          if (!canvas) return;
          const scroller = canvas.closest(".pdf-canvas-scroller") || canvas.parentElement;
          const padX = window.innerWidth <= 820 ? 16 : 32;
          const availW = scroller && scroller.clientWidth > 0
            ? Math.max(240, scroller.clientWidth - padX)
            : Math.max(240, window.innerWidth - padX);
          if (scroller && clamp(Number(reader.pdfScale) || 1.0, 0.5, 3.0) <= 1.0) {
            scroller.scrollLeft = 0;
          }

          await renderSinglePdfCanvas("pdf-canvas-mount", leftPage, availW, twoPage, seq, 1);
          if (seq !== pdfRenderSeq) return;

          if (rightPage > 0) {
            await renderSinglePdfCanvas("pdf-canvas-mount-2", rightPage, availW, true, seq, 2);
          } else {
            const c2 = document.getElementById("pdf-canvas-mount-2");
            if (c2) {
              const ctx2 = c2.getContext("2d");
              if (ctx2) ctx2.clearRect(0, 0, c2.width, c2.height);
            }
            const t2 = document.getElementById("pdf-text-layer-2");
            if (t2) t2.innerHTML = "";
            const h2 = document.getElementById("pdf-hl-layer-2");
            if (h2) h2.innerHTML = "";
          }
          if (seq !== pdfRenderSeq) return;

          const shownEnd = rightPage > 0 ? rightPage : leftPage;
          reader.progress = Math.round((shownEnd / Math.max(reader.total, 1)) * 1000) / 10;
          if (!isRestoringProgress) {
            scheduleSave();
          }
        } catch (err) {
          if (!err || err.name !== "RenderingCancelledException") {
            /* 单页渲染异常静默处理 */
          }
        } finally {
          if (seq === pdfRenderSeq) {
            pdfRenderTasks = [];
            reader.pdfRendering = false;
          }
        }
      }

      async function extractPdfOutline(doc) {
        const list = [];
        try {
          const outline = await doc.getOutline();
          if (!Array.isArray(outline) || outline.length === 0) {
            for (let p = 1; p <= doc.numPages; p++) {
              list.push({ title: "第 " + p + " 页", page: p });
            }
            return list;
          }
          for (let i = 0; i < outline.length; i++) {
            const item = outline[i];
            let pageNum = 1;
            try {
              let dest = item.dest;
              if (typeof dest === "string") {
                dest = await doc.getDestination(dest);
              }
              if (Array.isArray(dest) && dest[0]) {
                const idx = await doc.getPageIndex(dest[0]);
                pageNum = idx + 1;
              }
            } catch (_e) {
              pageNum = i + 1;
            }
            list.push({
              title: (item.title || "").trim() || ("书签 " + (i + 1)),
              page: clamp(pageNum, 1, doc.numPages),
            });
          }
        } catch (_e) {
          for (let p = 1; p <= doc.numPages; p++) {
            list.push({ title: "第 " + p + " 页", page: p });
          }
        }
        return list;
      }

      async function loadPdfBook(initialPage, initialScale, keepRestoreLock) {
        if (!reader.book) return false;
        const seq = ++readerLoadSeq;
        const relKey = reader.book.rel_key;
        reader.loading = true;
        reader.error = "";
        reader.pdfNativeMode = false;
        isRestoringProgress = true;

        await destroyNativeInstances();

        try {
          if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== "function") {
            throw new Error("PDF.js 组件尚未就绪");
          }
          /* 显式配置同版本 cMapUrl、cMapPacked、standardFontDataUrl 与 enableXfa，解决中文 PDF 缺字空白 */
          const loadingTask = window.pdfjsLib.getDocument(buildPdfDocumentParams(relKey));
          const doc = await loadingTask.promise;
          if (seq !== readerLoadSeq || !reader.open) {
            await doc.destroy();
            return false;
          }

          pdfDocInstance = markRaw(doc);
          reader.total = doc.numPages || 1;
          reader.pdfScale = clamp(Number(initialScale) || 1.0, 0.5, 3.0);
          const startPage = clamp(Number(initialPage) || 1, 1, reader.total);
          reader.current = startPage;
          reader.pdfPageInput = startPage;
          reader.loading = false;

          await nextTick();
          if (seq !== readerLoadSeq || !reader.open) return false;
          await renderPdfPage(startPage);

          /* 异步提取 PDF 书签目录 */
          extractPdfOutline(doc).then((toc) => {
            if (seq === readerLoadSeq) reader.pdfToc = toc;
          });
          return true;
        } catch (err) {
          if (seq === readerLoadSeq) {
            reader.error = "PDF 流式加载失败：" + err.message;
            reader.loading = false;
          }
          return false;
        } finally {
          if (seq === readerLoadSeq && !keepRestoreLock) {
            isRestoringProgress = false;
          }
        }
      }

      function goPdfPage(pageNum) {
        if (!pdfDocInstance) return;
        if (window.innerWidth <= 820) reader.tocOpen = false;
        renderPdfPage(pageNum);
      }

      function jumpPdfPageInput() {
        goPdfPage(reader.pdfPageInput);
      }

      function pdfPrevPage() {
        const step = isTwoPageMode.value ? 2 : 1;
        if (reader.current > 1) goPdfPage(Math.max(1, reader.current - step));
      }

      function pdfNextPage() {
        const shownEnd = reader.pdfRightPage > 0 ? reader.pdfRightPage : reader.current;
        if (shownEnd < reader.total) {
          const step = isTwoPageMode.value ? 2 : 1;
          goPdfPage(Math.min(reader.total, reader.current + step));
        }
      }

      function adjustPdfZoom(delta) {
        reader.pdfScale = Math.round(clamp(reader.pdfScale + delta, 0.6, 3.0) * 100) / 100;
        renderPdfPage(reader.current);
      }

      function togglePdfInvert() {
        reader.pdfInvertManual = !isPdfNightInverted.value;
      }

      function togglePdfNativeMode() {
        reader.pdfNativeMode = !reader.pdfNativeMode;
        if (!reader.pdfNativeMode && pdfDocInstance) {
          nextTick(() => renderPdfPage(reader.current || 1));
        }
      }

      /* ------------------------------ 打开阅读器与 100% 精准续读时序控制 ------------------------------ */
      async function openBook(book, targetAnnotation) {
        if (!book || !book.rel_key) return;
        menuKey.value = null;
        clearTimeout(readerSaveTimer);
        clearTimeout(resumeBannerTimer);

        /* 1. 严格在初始化前加锁，并向后端拉取该书最新状态防止多端旧列表反向覆盖进度 */
        isRestoringProgress = true;
        const openReqSeq = ++readerLoadSeq;
        try {
          const fresh = await apiFetch("/api/state?path=" + encodeURIComponent(book.rel_key), null, 2500);
          if (openReqSeq !== readerLoadSeq) return;
          if (fresh && fresh.state) {
            book = Object.assign({}, book, {
              progress: fresh.state.progress !== undefined ? fresh.state.progress : book.progress,
              status: fresh.state.status !== undefined ? fresh.state.status : book.status,
              favorite: fresh.state.favorite !== undefined ? fresh.state.favorite : book.favorite,
              locator: fresh.state.locator !== undefined ? fresh.state.locator : book.locator,
              bookmarks: Array.isArray(fresh.state.bookmarks) ? fresh.state.bookmarks : book.bookmarks,
            });
            patchLocalBook(book.rel_key, fresh.state);
          }
        } catch (_e) {
          /* 离线或超时时平滑回退到本地缓存条目 */
        }
        if (openReqSeq !== readerLoadSeq) return;

        const savedProgress = Number(book.progress || 0);
        const savedLocator = parseLocator(book.locator);
        const savedBookmarks = Array.isArray(book.bookmarks) ? book.bookmarks.slice() : [];

        await destroyNativeInstances();

        const ext = (book.ext || "").toLowerCase();
        const isKindle = KINDLE_EXTS.includes(ext);
        reader.book = book;
        if (ext === "epub") reader.kind = "epub";
        else if (ext === "pdf") reader.kind = "pdf";
        else if (ext === "md") reader.kind = "md";
        else reader.kind = "text";
        reader.kindlePrepared = !isKindle;

        reader.title = book.title;
        reader.author = "";
        reader.chapters = [];
        reader.current = 0;
        reader.total = 0;
        reader.chapterTitle = "";
        reader.content = "";
        reader.mdRawHtml = "";
        reader.mdHtml = "";
        reader.mdToc = [];
        reader.activeHeading = "";
        reader.epubToc = [];
        reader.epubCurrentCfi = "";
        reader.epubCurrentHref = "";
        reader.epubFixedLayout = false;
        reader.pdfToc = [];
        reader.pdfScale = 1.0;
        reader.pdfPageInput = 1;
        reader.pdfRightPage = 0;
        reader.pdfRendering = false;
        reader.pdfNativeMode = false;
        reader.pdfInvertManual = null;
        reader.themePicked = false;
        reader.chmInvert = loadChmInvertMap()[book.rel_key] === true;
        reader.error = "";
        reader.tocOpen = false;
        reader.drawerTab = "toc";
        reader.bookmarks = savedBookmarks;
        reader.annotations = [];
        reader.notesQuery = "";
        reader.notesFilter = "all";
        closeAnnoBar();
        closeNoteEditor();
        pendingSelection.value = null;
        reader.currentScrollRatio = 0;
        reader.currentBlock = -1;
        reader.pageEndBlock = -1;
        reader.page = 0;
        reader.pages = 1;
        reader.aaOpen = false;
        reader.tocQuery = "";
        reader.progress = savedProgress;
        reader.toolbarVisible = true;
        reader.resumeBanner = false;
        reader.chmWeb = false;
        reader.chmInfo = null;
        reader.chmPage = "";
        reader.chmPageTitle = "";
        reader.chmLoading = false;
        reader.chmCanBack = false;
        chmHistoryStack = [];
        reader.open = true;

        await nextTick();

        router.syncUrl(libraryStore.currentRoutePayload({ readerKey: book.rel_key, readerPushed: true }), false);

        /* CHM：并行拉取原版网页信息（从笔记直达纯文本标注时不自动切网页模式） */
        if (ext === "chm" && !targetAnnotation) {
          initChmWeb(book, savedLocator);
        }

        /* 后台静默同步本书最新书签列表与标记笔记列表 */
        apiFetch("/api/bookmarks?path=" + encodeURIComponent(book.rel_key), null, 6000)
          .then((res) => {
            if (res && Array.isArray(res.bookmarks) && reader.book && reader.book.rel_key === book.rel_key) {
              reader.bookmarks = res.bookmarks;
              book.bookmarks = res.bookmarks;
            }
          })
          .catch(() => {});
        const annoPromise = loadBookAnnotations(book);

        let restoredOk = false;
        let hadSavedPosition = false;

        try {
          if (isKindle) {
            const openSeq = ++readerLoadSeq;
            reader.loading = true;
            try {
              const prep = await apiFetch("/api/kindle/prepare?path=" + encodeURIComponent(book.rel_key), null, 50000);
              if (openSeq !== readerLoadSeq || !reader.open) return;
              reader.kind = prep.kind || "epub";
              if (prep.author) reader.author = prep.author;
              reader.kindlePrepared = true;
            } catch (err) {
              if (openSeq === readerLoadSeq) {
                reader.loading = false;
                reader.error = err.message || "Kindle 电子书解析失败";
              }
              return;
            }
          }

          if (reader.kind === "epub") {
            const targetCfi = savedLocator.cfi || savedLocator.href || "";
            hadSavedPosition = Boolean(targetCfi || savedProgress > 1);
            restoredOk = await loadEpubBook(targetCfi, true);
          } else if (reader.kind === "pdf") {
            const targetPage = Number(savedLocator.page) || 1;
            const rawSavedScale = Number(savedLocator.scale);
            const targetScale = (!rawSavedScale || Math.abs(rawSavedScale - 1.25) < 0.01) ? 1.0 : rawSavedScale;
            hadSavedPosition = Boolean(targetPage > 1 || savedProgress > 1);
            restoredOk = await loadPdfBook(targetPage, targetScale, true);
          } else if (reader.kind === "md") {
            const targetChapter = Number.isInteger(savedLocator.chapter)
              ? savedLocator.chapter
              : Math.max(0, Number(savedLocator.chapter || 0));
            const targetRatio = extractScrollRatio(savedLocator);
            hadSavedPosition = Boolean(targetChapter > 0 || targetRatio > 0.01 || savedProgress > 1);
            restoredOk = await loadMarkdown(targetChapter, savedLocator, true);
          } else {
            if (ext === "chm" && savedLocator.chmWeb === true) {
              restoredOk = true;
            } else {
              const targetChapter = Number.isInteger(savedLocator.chapter)
                ? savedLocator.chapter
                : Math.max(0, Number(savedLocator.chapter || 0));
              const targetRatio = extractScrollRatio(savedLocator);
              hadSavedPosition = Boolean(targetChapter > 0 || targetRatio > 0.01 || savedProgress > 1);
              restoredOk = await loadChapter(targetChapter, savedLocator, true);
            }
          }

          if (targetAnnotation && restoredOk && reader.open && reader.book && reader.book.rel_key === book.rel_key) {
            await annoPromise;
            if (reader.open && reader.book && reader.book.rel_key === book.rel_key) {
              await jumpToAnnotation(targetAnnotation);
            }
          } else if (restoredOk && hadSavedPosition) {
            triggerResumeBanner("已为您自动定位至上次阅读位置");
          }
        } finally {
          /* 释放恢复锁，允许后续翻页与滚动正常记录进度 */
          isRestoringProgress = false;
        }
      }

      /* ------------------------------ CHM 原版网页模式 ------------------------------ */
      const CHM_INVERT_KEY = "rbook.chmInvert";
      function loadChmInvertMap() {
        try { return JSON.parse(localStorage.getItem(CHM_INVERT_KEY) || "{}") || {}; } catch (_e) { return {}; }
      }

      /* 染色模式：向同源 CHM 网页注入主题样式；反色模式下移除注入，改由外层 CSS 滤镜 + 着色层处理 */
      function applyChmFrameTheme() {
        const frame = chmFrameEl.value;
        if (!frame) return;
        try {
          const doc = frame.contentWindow && frame.contentWindow.document;
          const css = (reader.chmInvert && readerThemeObj.value.dark) ? "" : buildFrameThemeCss(readerThemeObj.value);
          injectFrameTheme(doc, css);
        } catch (_e) { /* ignore */ }
      }

      function toggleChmInvert() {
        reader.chmInvert = !reader.chmInvert;
        const map = loadChmInvertMap();
        if (reader.book) {
          if (reader.chmInvert) map[reader.book.rel_key] = true;
          else delete map[reader.book.rel_key];
          try { localStorage.setItem(CHM_INVERT_KEY, JSON.stringify(map)); } catch (_e) { /* ignore */ }
        }
        applyChmFrameTheme();
        showToast(reader.chmInvert ? "已切换为反色模式（适合白底图片页面）" : "已切换为染色模式", "info");
      }

      function chmKeyToUrl(key, anchor) {
        const info = reader.chmInfo;
        if (!info || !key) return "about:blank";
        const encoded = String(key).split("/").map((seg) => encodeURIComponent(seg)).join("/");
        return info.base + (encoded.startsWith("/") ? "" : "/") + encoded + (anchor || "");
      }

      function chmUrlToKey(pathname) {
        const info = reader.chmInfo;
        if (!info || !pathname || pathname.indexOf(info.base) !== 0) return "";
        const rest = pathname.slice(info.base.length);
        try {
          return rest.split("/").map((seg) => decodeURIComponent(seg)).join("/");
        } catch (_e) {
          return rest;
        }
      }

      function chmChapterOfKey(key) {
        const info = reader.chmInfo;
        if (!info || !key || !info.chapter_map) return -1;
        if (Object.prototype.hasOwnProperty.call(info.chapter_map, key)) return info.chapter_map[key];
        const low = key.toLowerCase();
        for (const k in info.chapter_map) {
          if (k.toLowerCase() === low) return info.chapter_map[k];
        }
        return -1;
      }

      function chmKeyOfChapter(idx) {
        const info = reader.chmInfo;
        if (!info || !info.chapter_map) return "";
        for (const k in info.chapter_map) {
          if (info.chapter_map[k] === idx) return k;
        }
        return "";
      }

      async function initChmWeb(book, savedLocator) {
        reader.chmLoading = true;
        try {
          const info = await apiFetch("/api/chm/info?path=" + encodeURIComponent(book.rel_key), null, 70000);
          if (!reader.open || !reader.book || reader.book.rel_key !== book.rel_key) return;
          if (!info || !info.home) return;
          reader.chmInfo = info;
          const loc = savedLocator || {};
          const wantWeb = loc.chmWeb === true || (info.recommend_web && (!loc.chmPage || loc.chmWeb !== false)) || (loc.chmWeb === undefined && info.recommend_web);
          if (wantWeb) {
            enterChmWeb(loc.chmPage || info.home);
          }
        } catch (_e) {
          /* 网页模式不可用时静默保持纯文本阅读 */
        } finally {
          if (reader.book && reader.book.rel_key === book.rel_key) reader.chmLoading = false;
        }
      }

      async function enterChmWeb(targetKey) {
        if (!reader.chmInfo) return;
        reader.error = "";
        reader.loading = false;
        reader.aaOpen = false;
        reader.toolbarVisible = true;
        reader.chmWeb = true;
        chmHistoryStack = [];
        reader.chmCanBack = false;
        reader.chmPage = targetKey || reader.chmInfo.home;
        await nextTick();
        const frame = chmFrameEl.value;
        if (frame) frame.src = chmKeyToUrl(reader.chmPage);
      }

      async function toggleChmWeb() {
        if (!reader.chmInfo) {
          showToast(reader.chmLoading ? "正在打开原版网页，请稍候…" : "该 CHM 没有可浏览的网页主页", "info");
          return;
        }
        if (reader.chmWeb) {
          /* 退出网页模式：若当前网页对应某个文本章节，则直接定位到该章 */
          const idx = chmChapterOfKey(reader.chmPage);
          reader.chmWeb = false;
          await nextTick();
          if (idx >= 0 && idx !== reader.current) {
            await loadChapter(idx, 0, false);
          }
          scheduleSave();
          return;
        }
        const key = reader.current > 0 ? chmKeyOfChapter(reader.current) : "";
        await enterChmWeb(key || reader.chmInfo.home);
        scheduleSave();
      }

      function chmNavigate(key, anchor) {
        if (!key) return;
        const frame = chmFrameEl.value;
        if (!frame) return;
        if (window.innerWidth <= 820) reader.tocOpen = false;
        const url = chmKeyToUrl(key, anchor);
        try {
          frame.contentWindow.location.assign(url);
        } catch (_e) {
          frame.src = url;
        }
      }

      function chmGoHome() {
        if (reader.chmInfo) chmNavigate(reader.chmInfo.home, "");
      }

      function chmGoBack() {
        if (chmHistoryStack.length < 2) return;
        chmHistoryStack.pop();
        const prev = chmHistoryStack[chmHistoryStack.length - 1];
        chmNavigatingBack = true;
        const frame = chmFrameEl.value;
        if (!frame) return;
        try {
          frame.contentWindow.location.replace(chmKeyToUrl(prev));
        } catch (_e) {
          frame.src = chmKeyToUrl(prev);
        }
      }

      function onChmFrameLoad() {
        const frame = chmFrameEl.value;
        if (!frame || !reader.chmWeb) return;
        let key = "";
        let title = "";
        try {
          const win = frame.contentWindow;
          key = chmUrlToKey(win.location.pathname);
          title = (win.document && win.document.title) || "";
          applyChmFrameTheme();
          /* 页面内跳转时尽早给新文档注入主题，减少加载过程中的白屏闪烁 */
          const oldDoc = win.document;
          win.addEventListener("pagehide", () => {
            let tries = 0;
            const poll = () => {
              tries++;
              try {
                const d = frame.contentWindow && frame.contentWindow.document;
                if (d && d !== oldDoc && d.documentElement) { applyChmFrameTheme(); return; }
              } catch (_e) { return; }
              if (tries < 120) requestAnimationFrame(poll);
            };
            requestAnimationFrame(poll);
          });
          /* 网页内点击关闭 Aa 面板；按 Esc 也能关闭目录 / 返回书架 */
          win.document.addEventListener("click", () => {
            if (reader.aaOpen) reader.aaOpen = false;
          });
          win.document.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") {
              if (reader.tocOpen) reader.tocOpen = false;
              else closeReader();
            }
          });
        } catch (_e) { /* ignore */ }
        if (!key) return;
        if (chmNavigatingBack) {
          chmNavigatingBack = false;
        } else if (chmHistoryStack[chmHistoryStack.length - 1] !== key) {
          chmHistoryStack.push(key);
          if (chmHistoryStack.length > 200) chmHistoryStack.shift();
        }
        reader.chmCanBack = chmHistoryStack.length > 1;
        reader.chmPage = key;
        const tocHit = (reader.chmInfo.toc || []).find((t) => t.key === key);
        reader.chmPageTitle = (tocHit && tocHit.title) || title.trim() || key.split("/").pop();
        const idx = chmChapterOfKey(key);
        if (idx >= 0) {
          reader.current = idx;
          if (reader.total) {
            reader.progress = Math.round(clamp(((idx + 1) / reader.total) * 100, 0, 100) * 10) / 10;
          }
        }
        scheduleSave();
      }

      function buildChmWebPayload() {
        if (!reader.chmInfo || !reader.chmPage) return null;
        return {
          rel_key: reader.book.rel_key,
          progress: Math.max(Number(reader.progress) || 0, 1),
          locator: {
            type: "text",
            chapter: reader.current || 0,
            scrollRatio: 0,
            scroll: 0,
            chmWeb: true,
            chmPage: reader.chmPage,
          },
        };
      }

      const filteredChmToc = computed(() => {
        const info = reader.chmInfo;
        if (!info || !Array.isArray(info.toc)) return [];
        const q = (reader.tocQuery || "").trim().toLowerCase();
        if (!q) return info.toc;
        return info.toc.filter((t) => (t.title || "").toLowerCase().includes(q));
      });

      function retryReader() {
        if (reader.book && !reader.kindlePrepared) {
          openBook(reader.book);
          return;
        }
        const loc = reader.book ? parseLocator(reader.book.locator) : {};
        if (reader.kind === "epub") loadEpubBook(reader.epubCurrentCfi || loc.cfi || "", false);
        else if (reader.kind === "pdf") loadPdfBook(reader.current || loc.page || 1, reader.pdfScale, false);
        else if (reader.kind === "md") loadMarkdown(reader.pendingChapter || 0, reader.pendingScroll, false);
        else loadChapter(reader.pendingChapter, reader.pendingScroll, false);
      }

      async function goChapter(idx) {
        if (idx < 0 || (reader.total && idx >= reader.total)) return;
        if (window.innerWidth <= 820) reader.tocOpen = false;
        if (reader.kind === "md") {
          await loadMarkdown(idx, 0, false);
        } else {
          await loadChapter(idx, 0, false);
        }
        scheduleSave();
      }

      function prevChapter() {
        if (reader.current > 0) goChapter(reader.current - 1);
      }

      function nextChapter() {
        if (reader.current < reader.total - 1) goChapter(reader.current + 1);
      }

      function scrollToHeading(id) {
        const el = readerScrollEl.value;
        if (!el) return;
        const node = el.querySelector("#" + id);
        if (!node) return;
        if (isPagedDom()) {
          if (window.innerWidth <= 820) reader.tocOpen = false;
          setPage(pageOfNode(node), true);
          afterPageTurn();
          return;
        }
        el.scrollTo({ top: Math.max(0, node.offsetTop - 72), behavior: "smooth" });
        reader.activeHeading = id;
        if (window.innerWidth <= 820) reader.tocOpen = false;
      }

      async function openDrawerTab(tabName) {
        reader.aaOpen = false;
        closeAnnoBar();
        const targetTab = (tabName === "bookmarks" || tabName === "notes") ? tabName : "toc";
        if (reader.tocOpen && reader.drawerTab === targetTab) {
          reader.tocOpen = false;
          return;
        }
        reader.drawerTab = targetTab;
        reader.tocOpen = true;
        if (targetTab === "toc") {
          await nextTick();
          const active = document.querySelector(".toc-drawer .toc-item.active");
          if (active) active.scrollIntoView({ block: "center" });
        }
      }

      async function toggleToc() {
        await openDrawerTab(reader.drawerTab || "toc");
      }

      function isFullscreenActive() {
        return !!(document.fullscreenElement || document.webkitFullscreenElement);
      }

      function exitFullscreenSafe() {
        if (!isFullscreenActive()) return;
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) {
          try {
            const r = exit.call(document);
            if (r && typeof r.catch === "function") r.catch(() => {});
          } catch (_e) { /* ignore */ }
        }
      }

      function toggleFullscreen() {
        if (isFullscreenActive()) {
          exitFullscreenSafe();
          return;
        }
        const target = document.documentElement;
        const req = target.requestFullscreen || target.webkitRequestFullscreen;
        if (!req) {
          showToast("当前浏览器不支持全屏，可将网页添加到主屏幕获得沉浸体验", "info");
          return;
        }
        try {
          let r;
          try {
            r = req.call(target, { navigationUI: "hide" });
          } catch (_optErr) {
            r = req.call(target);
          }
          if (r && typeof r.catch === "function") r.catch(() => showToast("无法进入全屏", "error"));
        } catch (_e) {
          showToast("无法进入全屏", "error");
        }
      }

      let fullscreenRelayoutTimer = null;
      function onFullscreenChange() {
        const active = isFullscreenActive();
        reader.isFullscreen = active;
        if (active && reader.open) {
          reader.toolbarVisible = false;
          reader.aaOpen = false;
        }
        onPdfWindowResize();
        clearTimeout(fullscreenRelayoutTimer);
        fullscreenRelayoutTimer = setTimeout(() => {
          onPdfWindowResize();
        }, 220);
      }

      async function closeReader(opts) {
        const closeOpts = opts || {};
        clearTimeout(readerSaveTimer);
        clearTimeout(resumeBannerTimer);
        isRestoringProgress = false;
        const prevStatus = (reader.book && reader.book.status) || "new";
        const payload = buildReaderPayload();
        readerLoadSeq++;
        exitFullscreenSafe();
        await destroyNativeInstances();
        reader.open = false;
        reader.tocOpen = false;
        reader.aaOpen = false;
        closeAnnoBar();
        closeNoteEditor();
        pendingSelection.value = null;
        reader.resumeBanner = false;
        reader.chmWeb = false;
        reader.chmInfo = null;
        chmHistoryStack = [];
        const closedBookmarks = reader.bookmarks.slice();
        reader.book = null;
        if (payload) {
          const nextStatus = payload.progress >= 99.5
            ? "finished"
            : (prevStatus === "want" || prevStatus === "finished" ? prevStatus : "reading");
          patchLocalBook(payload.rel_key, {
            progress: payload.progress,
            status: nextStatus,
            locator: payload.locator,
            bookmarks: closedBookmarks,
            updated_at: Date.now() / 1000,
          });
          adjustStatusCounts(prevStatus, nextStatus);
          await saveReaderState(payload);
          refreshRecentBooks();
        }
        if (!closeOpts.fromPopstate && router.isReaderInHistory()) {
          ignoreNextPopstate = true;
          window.history.back();
        } else if (!closeOpts.fromPopstate) {
          libraryStore.syncRoute(true);
        }
        /* 若配置了 peer_sync_url，退出阅读器时后台静默触发一次双向同步 */
        if (config.peer_sync_url) {
          postJson("/api/sync/trigger", {}, 15000)
            .then((res) => {
              if (res && res.status === "ok" && res.updated_local > 0) {
                loadLibrary(false, false);
              }
            })
            .catch(() => {});
        }
      }

      /* ------------------------------ 阅读器键盘翻页与移动端三区手势 ------------------------------ */
      function readerPrevAction(preferPageScroll) {
        if (isPagedDom()) { goPage(reader.page - 1); return; }
        if (reader.kind === "epub") {
          epubPrevPage();
        } else if (reader.kind === "pdf") {
          pdfPrevPage();
        } else if (reader.kind === "text") {
          const el = readerScrollEl.value;
          if (preferPageScroll && el && el.scrollTop > 20) {
            el.scrollBy({ top: -Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          } else if (reader.current > 0) {
            prevChapter();
          } else if (el) {
            el.scrollBy({ top: -Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          }
        } else if (reader.kind === "md") {
          const el = readerScrollEl.value;
          if (preferPageScroll && el && el.scrollTop > 20) {
            el.scrollBy({ top: -Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          } else if (reader.total > 1 && reader.current > 0) {
            prevChapter();
          } else if (el) {
            el.scrollBy({ top: -Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          }
        }
      }

      function readerNextAction(preferPageScroll) {
        if (isPagedDom()) { goPage(reader.page + 1); return; }
        if (reader.kind === "epub") {
          epubNextPage();
        } else if (reader.kind === "pdf") {
          pdfNextPage();
        } else if (reader.kind === "text") {
          const el = readerScrollEl.value;
          const atBottom = el ? (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) : true;
          if (preferPageScroll && el && !atBottom) {
            el.scrollBy({ top: Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          } else if (reader.current < reader.total - 1) {
            nextChapter();
          } else if (el) {
            el.scrollBy({ top: Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          }
        } else if (reader.kind === "md") {
          const el = readerScrollEl.value;
          const atBottom = el ? (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) : true;
          if (preferPageScroll && el && !atBottom) {
            el.scrollBy({ top: Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          } else if (reader.total > 1 && reader.current < reader.total - 1) {
            nextChapter();
          } else if (el) {
            el.scrollBy({ top: Math.max(200, el.clientHeight * 0.85), behavior: "smooth" });
          }
        }
      }

      function onReaderStageTap(e) {
        if (!reader.open || !e) return;
        if (Date.now() < suppressTapUntil) return;
        const target = e.target;
        if (target && target.closest && target.closest("button, a, input, textarea, select, label, .chapter-nav, .pdf-bottom-bar, .md-outline, .aa-panel, .toc-drawer, .anno-bar, .note-editor-card")) {
          return;
        }
        const sel = window.getSelection ? window.getSelection() : null;
        if (sel && String(sel.toString()).trim().length > 0) {
          return;
        }
        /* 点击 TXT / MD 正文中已有的高亮标记，或 PDF 高亮块/笔记角标：展开顶栏与操作条 */
        const markHit = target && target.closest ? target.closest("mark.rbook-hl[data-anno-id], .pdf-hl-note-badge[data-anno-id], .pdf-hl-rect[data-anno-id]") : null;
        if (markHit) {
          const aid = markHit.getAttribute("data-anno-id");
          if (aid) {
            openExistingAnnotationBar(aid);
            return;
          }
        }
        if (reader.kind === "pdf" && !reader.pdfNativeMode) {
          const pdfHitId = findPdfAnnotationAtPoint(e.clientX, e.clientY);
          if (pdfHitId) {
            openExistingAnnotationBar(pdfHitId);
            return;
          }
        }
        pendingSelection.value = null;
        if (reader.aaOpen) {
          reader.aaOpen = false;
          return;
        }
        if (annoUi.barOpen) {
          closeAnnoBar();
          return;
        }
        if (reader.tocOpen) {
          reader.tocOpen = false;
          return;
        }
        const vw = window.innerWidth || document.documentElement.clientWidth || 1;
        const ratio = e.clientX / vw;
        if (ratio < 0.3333) {
          readerPrevAction(true);
        } else if (ratio > 0.6667) {
          readerNextAction(true);
        } else {
          reader.toolbarVisible = !reader.toolbarVisible;
        }
      }

      /* ------------------------------ 主页三态主题：浅 → 深 → 墨(OLED) ------------------------------ */
      function applyHomeTheme(mode) {
        const root = document.documentElement;
        root.classList.toggle("dark", mode !== "light");
        root.classList.toggle("oled", mode === "oled");
        syncThemeColorMeta();
      }

      /* 浏览器状态栏与根背景同步：消除 Safari/Edge/iOS 安全区、橡皮筋回弹与地址栏伸缩露出的白边/异色边 */
      function syncThemeColorMeta() {
        const color = reader.open ? readerThemeObj.value.bg : (HOME_THEME_COLORS[themeMode.value] || HOME_THEME_COLORS.light);
        const dark = reader.open ? Boolean(readerThemeObj.value.dark) : (themeMode.value !== "light");
        try {
          document.documentElement.style.backgroundColor = color;
          document.documentElement.style.colorScheme = dark ? "dark" : "light";
          if (document.body) document.body.style.backgroundColor = color;
          const meta = document.querySelector('meta[name="theme-color"]');
          if (meta) meta.setAttribute("content", color);
        } catch (_e) { /* ignore */ }
      }

      function toggleDark() {
        const idx = HOME_THEME_MODES.indexOf(themeMode.value);
        themeMode.value = HOME_THEME_MODES[(idx + 1) % HOME_THEME_MODES.length];
      }

      watch(themeMode, (val) => {
        applyHomeTheme(val);
        try {
          localStorage.setItem("rbook.theme", val);
          localStorage.setItem("rbook.dark", val === "light" ? "0" : "1");
        } catch (_e) { /* ignore */ }
      });

      watch(() => reader.open, () => syncThemeColorMeta());

    /* ------------------------------ 全局事件与生命周期 ------------------------------ */
    function onDocClick() {
      if (menuKey.value) menuKey.value = null;
      if (reader.aaOpen) reader.aaOpen = false;
    }

    function onKeydown(e) {
      const tag = (e.target && e.target.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if (e.key === "Escape") {
        if (annoUi.editorOpen) { requestCloseNoteEditor(); return; }
        if (annoUi.barOpen) { closeAnnoBar(); return; }
        if (menuKey.value) { menuKey.value = null; return; }
        if (reader.aaOpen) { reader.aaOpen = false; return; }
        if (reader.tocOpen) { reader.tocOpen = false; return; }
        if (reader.open) { closeReader(); return; }
        if (settingsStore.settingsOpen.value) { settingsStore.closeSettings(); return; }
        if (sidebarOpen.value) { sidebarOpen.value = false; }
        return;
      }
      if (reader.open && !typing && !reader.chmWeb) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          readerPrevAction(false);
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          readerNextAction(false);
          return;
        }
      }
      if (e.key === "/" && !typing && !settingsStore.settingsOpen.value && !reader.open) {
        e.preventDefault();
        const input = document.getElementById("search-input");
        if (input) input.focus();
      }
    }

    function onPageHide() {
      if (!reader.open || isRestoringProgress) return;
      const payload = buildReaderPayload();
      if (payload && navigator.sendBeacon) {
        try {
          navigator.sendBeacon("/api/state", new Blob([JSON.stringify(payload)], { type: "application/json" }));
        } catch (_e) { /* ignore */ }
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        onPageHide();
      }
    }

    async function onPopState(e) {
      if (ignoreNextPopstate) {
        ignoreNextPopstate = false;
        return;
      }
      router.setApplyingPopstate(true);
      try {
        const st = e.state || router.parseRouteFromHash() || { view: "library", filter: "all" };
        if (reader.open && !(st && st.readerKey)) {
          await closeReader({ fromPopstate: true });
        } else if (!reader.open) {
          libraryStore.applyRouteState(st);
        }
      } finally {
        router.setApplyingPopstate(false);
      }
    }

    let pdfResizeTimer = null;
    let pagedResizeTimer = null;
    function onPdfWindowResize() {
      viewportWidth.value = window.innerWidth || 1200;
      viewportHeight.value = window.innerHeight || 800;
      if (reader.open && (reader.kind === "text" || reader.kind === "md") && isPagedDom()) {
        clearTimeout(pagedResizeTimer);
        pagedResizeTimer = setTimeout(() => {
          if (!reader.open || !isPagedDom()) return;
          const anchor = (pagedAnchor && Number.isInteger(pagedAnchor.block))
            ? Object.assign({}, pagedAnchor)
            : captureAnchor();
          if (anchor && anchor.block !== undefined) {
            scrollToAnchor(anchor.block, anchor.blockOffset);
          } else if (layoutPaged()) {
            setPage(reader.page || 0, false);
          }
          updateReaderProgress();
        }, 120);
      }
      if (reader.open && reader.kind === "epub" && epubRenditionInstance) {
        clearTimeout(epubRelayoutTimer);
        epubRelayoutTimer = setTimeout(() => {
          if (reader.open && reader.kind === "epub" && epubRenditionInstance) {
            relayoutEpubReader(false);
          }
        }, 120);
      }
      if (!reader.open || reader.kind !== "pdf" || reader.pdfNativeMode || !pdfDocInstance) return;
      clearTimeout(pdfResizeTimer);
      clearTimeout(pagedResizeTimer);
      clearTimeout(fullscreenRelayoutTimer);
      pdfResizeTimer = setTimeout(() => {
        renderPdfPage(reader.current || 1);
      }, 180);
    }

    onMounted(() => {
      let storedMode = null;
      let stored = null;
      try {
        storedMode = localStorage.getItem("rbook.theme");
        stored = localStorage.getItem("rbook.dark");
      } catch (_e) { storedMode = null; stored = null; }
      if (HOME_THEME_MODES.includes(storedMode)) {
        themeMode.value = storedMode;
      } else if (stored === "1" || stored === "0") {
        themeMode.value = stored === "1" ? "dark" : "light";
      } else {
        themeMode.value = (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
      }
      applyHomeTheme(themeMode.value);
      document.addEventListener("click", onDocClick);
      document.addEventListener("keydown", onKeydown);
      document.addEventListener("selectionchange", onDocumentSelectionChange);
      document.addEventListener("fullscreenchange", onFullscreenChange);
      document.addEventListener("webkitfullscreenchange", onFullscreenChange);
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("pagehide", onPageHide);
      window.addEventListener("popstate", onPopState);
      window.addEventListener("resize", onPdfWindowResize);
      if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", onPdfWindowResize);
      }

      libraryStore.syncRoute(true);
      if (view.value === "folders") {
        browse(browseData.current_path || "", false).then(() => {
          loadLibrary(false, false);
        });
      } else if (view.value === "notes") {
        notesStore.loadGlobalNotes();
        loadLibrary(false, false);
      } else {
        loadLibrary(false, false);
      }
    });

    onBeforeUnmount(() => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeydown);
      document.removeEventListener("selectionchange", onDocumentSelectionChange);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("resize", onPdfWindowResize);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener("resize", onPdfWindowResize);
      }
      if (epubStageResizeObserver) epubStageResizeObserver.disconnect();
      clearTimeout(pdfResizeTimer);
      clearTimeout(epubLocationsTimer);
      clearTimeout(epubRelayoutTimer);
      clearTimeout(epubTypoTimer);
      clearTimeout(epubTransformResetTimer);
      clearTimeout(epubOverlayClearSelTimer);
      clearEpubOverlayLongPress();
      clearTimeout(selectionSyncTimer);
      clearTimeout(readerSaveTimer);
      clearTimeout(resumeBannerTimer);
      libraryStore.cleanupTimers();
      notesStore.cleanupTimers();
      destroyNativeInstances();
    });

    return {
      books, recentBooks, collections, config, scanStatus, folderRefreshing, loading, loadingMore,
      pagination, serverCounts, libraryContentEl, loadMoreSentinelEl,
      view, activeFilter, sortBy, sortOptions, searchQuery, browseRoot, browseData,
      coverFailed, menuKey, sidebarOpen, isDark, themeMode,
      toast, libraryNav,
      filterCounts, visibleBooks, visibleDirs, pageTitle, pageSubtitle, showContinueReading,
      coverTheme, shortTitle, sealChar, isNew, progressLabel,
      refreshLibrary, refreshCurrentFolder, loadNextPage, onLibraryScroll, selectFilter, changeSort,
      browse, loadMoreBrowse, openFolders, openContainingFolder, openNotesView,
      toggleMenu, setStatus, toggleFavorite, openBook, toggleDark,
      syncing: settingsStore.syncing,
      settingsOpen: settingsStore.settingsOpen,
      savingConfig: settingsStore.savingConfig,
      draft: settingsStore.draft,
      explorerOpen: settingsStore.explorerOpen,
      explorerTarget: settingsStore.explorerTarget,
      explorerLoading: settingsStore.explorerLoading,
      explorer: settingsStore.explorer,
      importOpen: settingsStore.importOpen,
      importText: settingsStore.importText,
      explorerShortcuts: settingsStore.explorerShortcuts,
      hostCrumbs: settingsStore.hostCrumbs,
      triggerSync: settingsStore.triggerSync,
      syncNowFromSettings: settingsStore.syncNowFromSettings,
      exportProgress: settingsStore.exportProgress,
      importProgress: settingsStore.importProgress,
      openSettings: settingsStore.openSettings,
      closeSettings: settingsStore.closeSettings,
      removeMediaDir: settingsStore.removeMediaDir,
      resetDefaultNotesDir: settingsStore.resetDefaultNotesDir,
      pickDir: settingsStore.pickDir,
      loadHostDir: settingsStore.loadHostDir,
      openExplorer: settingsStore.openExplorer,
      shortcutLabel: settingsStore.shortcutLabel,
      saveSettings: settingsStore.saveSettings,
      notesLoading: notesStore.notesLoading,
      notesQuery: notesStore.notesQuery,
      notesOnlyFlag: notesStore.notesOnlyFlag,
      notesBooks: notesStore.notesBooks,
      notesTotalBooks: notesStore.notesTotalBooks,
      notesTotalAnnotations: notesStore.notesTotalAnnotations,
      notesTotalWithNotes: notesStore.notesTotalWithNotes,
      notesDirPath: notesStore.notesDirPath,
      loadGlobalNotes: notesStore.loadGlobalNotes,
      openNoteInReader: notesStore.openNoteInReader,
      downloadBookNotesMd: notesStore.downloadBookNotesMd,
      deleteGlobalAnnotation: notesStore.deleteGlobalAnnotation,
      readerThemes, readerFonts, readerWidthOptions, annotationColors, prefs, reader, readerScrollEl, epubStageEl, epubOverlayEl, epubTouchMode, noteTextareaEl,
      readerThemeKey, readerThemeObj, pickReaderTheme, toggleChmInvert,
      isPaged, viewportWidth, epubCanSpread, isTwoPageMode,
      onReaderTouchStart, onReaderTouchEnd, onReaderTouchCancel, onPdfWheel,
      onStageSwipeStart, onStageSwipeMove, onStageSwipeEnd, onStageSwipeCancel, onEpubTap, onEpubStageClick,
      onEpubOverlayTouchStart, onEpubOverlayTouchEnd, onEpubOverlayTouchCancel, onEpubOverlayClick,
      readerStyle, readerParagraphs, filteredChapters, filteredMdToc,
      filteredEpubToc, filteredPdfToc, tocTotalCount, tocFilteredCount,
      isPdfNightInverted, readerSubtitle,
      sortedBookmarks, currentPositionBookmark, toggleCurrentBookmark, removeBookmark,
      jumpToBookmark, formatBookmarkTime, openDrawerTab,
      annoUi, canAnnotateCurrentBook, hasPendingSelection, activeAnnoObj, activeAnnoColor,
      notesOnlyCount, filteredAnnotations, annotationColorLabel, copyTextToClipboard,
      onHighlightBtnClick, onNoteBtnClick, openNoteEditorFromBar, openNoteEditorForExisting,
      pickAnnotationColor, saveNoteEditor, removeAnnotation, deleteActiveAnnotation,
      deleteEditingAnnotation, copyActiveText, closeAnnoBar, closeNoteEditor, requestCloseNoteEditor,
      renderAnnotatedParagraph, jumpToAnnotation,
      adjustFontSize, onReaderScroll, retryReader, goChapter, prevChapter, nextChapter,
      scrollToHeading, toggleToc, toggleFullscreen, closeReader, onReaderStageTap,
      epubPrevPage, epubNextPage, goEpubHref, isEpubTocActive, setEpubSpread, toggleEpubSpread,
      goPdfPage, jumpPdfPageInput, pdfPrevPage, pdfNextPage, adjustPdfZoom,
      togglePdfInvert, togglePdfNativeMode,
      chmFrameEl, toggleChmWeb, chmNavigate, chmGoHome, chmGoBack, onChmFrameLoad, filteredChmToc,
    };
  },
}).mount("#app");
