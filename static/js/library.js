/* ==========================================================================
   R-Book · 书库分页加载、排序、分类筛选、目录漫游与 PDF 本地封面队列
   ========================================================================== */
import { apiFetch, djb2, postJson } from "./api.js?v=20261207";
import {
  COVER_THEMES,
  PAGE_SIZE_DEFAULT,
  PDFJS_CMAP_URL,
  PDFJS_STANDARD_FONTS_URL,
} from "./themes.js?v=20261207d";

export const SORT_OPTIONS = [
  { key: "recent", label: "最近阅读" },
  { key: "title", label: "书名 A-Z" },
  { key: "mtime", label: "最新修改" },
  { key: "size", label: "文件大小" },
];

export const LIBRARY_NAV = [
  { key: "favorites", label: "Favorites", icon: "♥" },
  { key: "all", label: "All", icon: "📚" },
  { key: "want", label: "Want to Read", icon: "📌" },
  { key: "finished", label: "Finished", icon: "✅" },
  { key: "books", label: "Books", icon: "📖" },
  { key: "pdfs", label: "PDFs", icon: "📄" },
  { key: "markdown", label: "Markdown", icon: "📝" },
];

const ACTIVE_FILTER_STORAGE_KEY = "rbook.activeFilter";
const SORT_BY_STORAGE_KEY = "rbook.sortBy";

export function createLibraryStore({ Vue, showToast, router, getReaderHooks, onOpenNotes }) {
  const { ref, reactive, computed, watch, nextTick } = Vue;

  const initialRoute = router.parseRouteFromHash();
  let savedFilter = "";
  let savedSort = "recent";
  try {
    savedFilter = localStorage.getItem(ACTIVE_FILTER_STORAGE_KEY) || "";
    const s = localStorage.getItem(SORT_BY_STORAGE_KEY) || "recent";
    if (SORT_OPTIONS.some((o) => o.key === s)) savedSort = s;
  } catch (_e) {
    /* ignore */
  }

  const books = ref([]);
  const recentBooks = ref([]);
  const collections = ref([]);
  const config = reactive({
    media_dirs: [],
    cloud_restricted_mode: true,
    peer_sync_url: "",
    notes_dir: "",
    default_notes_dir: "",
  });
  const scanStatus = reactive({ scanning: false, found_books: 0 });
  const folderRefreshing = ref(false);
  const loading = ref(false);
  const loadingMore = ref(false);

  const pagination = reactive({
    page: 1,
    pageSize: PAGE_SIZE_DEFAULT,
    total: 0,
    hasMore: false,
  });
  const serverCounts = reactive({
    favorites: 0,
    all: 0,
    want: 0,
    finished: 0,
    books: 0,
    pdfs: 0,
    markdown: 0,
    noted_books: 0,
  });

  const libraryContentEl = ref(null);
  const loadMoreSentinelEl = ref(null);
  let sentinelObserver = null;
  let searchDebounceTimer = null;
  let scanPollTimer = null;
  let scanPollShowToast = false;
  let initialFallbackChecked = false;
  let suppressSearchWatch = false;

  let libraryReqSeq = 0;
  let libraryAbortCtrl = null;
  let browseReqSeq = 0;
  let browseAbortCtrl = null;
  const favoritePending = new Set();

  const view = ref(initialRoute ? initialRoute.view : "library");
  const activeFilter = ref(
    initialRoute && initialRoute.view === "library"
      ? initialRoute.filter
      : savedFilter || "favorites"
  );
  const sortBy = ref(initialRoute && initialRoute.sort ? initialRoute.sort : savedSort);
  const searchQuery = ref(initialRoute ? initialRoute.q : "");
  const browseRoot = ref(
    initialRoute && initialRoute.view === "folders"
      ? (initialRoute.folder || "").split("/")[0] || ""
      : ""
  );
  const browseData = reactive({
    current_path: initialRoute && initialRoute.view === "folders" ? initialRoute.folder || "" : "",
    breadcrumbs: [{ name: "全部文件夹", path: "" }],
    dirs: [],
    books: [],
    total: 0,
    page: 1,
    pageSize: 120,
    hasMore: false,
    fromCache: false,
    loadingMore: false,
  });

  const coverFailed = reactive({});
  const menuKey = ref(null);
  const sidebarOpen = ref(false);

  const pdfCoverAttempted = new Set();
  let pdfCoverQueueRunning = false;

  const sortOptions = SORT_OPTIONS;
  const libraryNav = LIBRARY_NAV;

  function currentRoutePayload(extra) {
    const hooks = getReaderHooks ? getReaderHooks() : null;
    const readerKey = hooks && hooks.getOpenRelKey ? hooks.getOpenRelKey() : "";
    return Object.assign(
      {
        view: view.value,
        filter: activeFilter.value,
        folder: browseData.current_path || "",
        sort: sortBy.value,
        q: searchQuery.value.trim(),
        readerKey: readerKey || "",
      },
      extra || {}
    );
  }

  function syncRoute(replace) {
    router.syncUrl(currentRoutePayload(), replace);
  }

  const filterCounts = computed(() => ({
    favorites: serverCounts.favorites,
    all: serverCounts.all,
    want: serverCounts.want,
    finished: serverCounts.finished,
    books: serverCounts.books,
    pdfs: serverCounts.pdfs,
    markdown: serverCounts.markdown,
  }));

  const visibleBooks = computed(() => {
    if (view.value === "folders") return browseData.books;
    return books.value;
  });

  const visibleDirs = computed(() => {
    if (view.value !== "folders") return [];
    return browseData.dirs;
  });

  const pageTitle = computed(() => {
    if (view.value === "notes") return "Notes";
    if (view.value === "folders") {
      const crumbs = browseData.breadcrumbs;
      return crumbs.length > 1 ? crumbs[crumbs.length - 1].name : "Folders";
    }
    const nav = libraryNav.find((n) => n.key === activeFilter.value);
    return nav ? nav.label : "All";
  });

  const pageSubtitle = computed(() => {
    if (view.value === "notes") return "全书库划重点与阅读笔记";
    if (view.value === "folders") {
      const totalPart =
        browseData.total > visibleBooks.value.length
          ? "已显示 " + visibleBooks.value.length + " / " + browseData.total + " 本"
          : visibleBooks.value.length + " 本";
      return visibleDirs.value.length + " 个文件夹 · " + totalPart + (browseData.fromCache ? " (缓存)" : "");
    }
    if (pagination.total > visibleBooks.value.length) {
      return "已显示 " + visibleBooks.value.length + " / 共 " + pagination.total + " 本";
    }
    return pagination.total + " 本";
  });

  const showContinueReading = computed(
    () =>
      view.value === "library" &&
      !searchQuery.value.trim() &&
      (activeFilter.value === "all" || activeFilter.value === "favorites") &&
      recentBooks.value.length > 0
  );

  function coverTheme(book) {
    return COVER_THEMES[djb2(book.name || book.title || "") % COVER_THEMES.length];
  }

  function shortTitle(title, maxLen) {
    const t = (title || "").trim();
    return t.length > maxLen ? t.slice(0, maxLen - 1) + "…" : t;
  }

  function sealChar(book) {
    const t = (book.title || "书").trim();
    return t.charAt(0) || "书";
  }

  function isNew(book) {
    return (!book.status || book.status === "new") && !book.progress;
  }

  function progressLabel(book) {
    if (book.status === "finished") return "100%";
    const p = Number(book.progress || 0);
    return Math.round(p) + "%";
  }

  function patchBookCover(relKey, coverUrl) {
    const apply = (list) => {
      list.forEach((b) => {
        if (b.rel_key === relKey) {
          b.has_cover = true;
          b.cover_url = coverUrl;
          coverFailed[relKey] = false;
        }
      });
    };
    apply(books.value);
    apply(recentBooks.value);
    apply(browseData.books);
  }

  function patchBookAnnotationCount(relKey, count) {
    const c = Math.max(0, Number(count || 0));
    const apply = (list) => {
      list.forEach((b) => {
        if (b.rel_key === relKey) {
          b.annotation_count = c;
        }
      });
    };
    apply(books.value);
    apply(recentBooks.value);
    apply(browseData.books);
  }

  function buildPdfDocumentParams(relKey) {
    return {
      url: "/api/raw?path=" + encodeURIComponent(relKey),
      rangeChunkSize: 65536,
      cMapUrl: PDFJS_CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: PDFJS_STANDARD_FONTS_URL,
      enableXfa: true,
    };
  }

  async function renderSinglePdfCoverToServer(book) {
    if (!window.pdfjsLib || !book || !book.rel_key) return;
    let doc = null;
    try {
      const loadingTask = window.pdfjsLib.getDocument(buildPdfDocumentParams(book.rel_key));
      doc = await loadingTask.promise;
      const page = await doc.getPage(1);
      const baseVp = page.getViewport({ scale: 1.0 });
      const scale = 360 / Math.max(baseVp.width, 1);
      const vp = page.getViewport({ scale: scale });

      const offCanvas = document.createElement("canvas");
      offCanvas.width = Math.round(vp.width);
      offCanvas.height = Math.round(vp.height);
      const ctx = offCanvas.getContext("2d", { alpha: false });
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, offCanvas.width, offCanvas.height);

      await page.render({ canvasContext: ctx, viewport: vp }).promise;

      const blob = await new Promise((resolve) => {
        offCanvas.toBlob((b) => resolve(b), "image/jpeg", 0.85);
      });
      if (!blob) return;

      const resp = await fetch("/api/cover/upload?path=" + encodeURIComponent(book.rel_key), {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: blob,
      });
      if (resp.ok) {
        const res = await resp.json();
        if (res && res.cover_url) {
          patchBookCover(book.rel_key, res.cover_url);
        }
      }
    } catch (_e) {
      /* 单个 PDF 封面生成失败静默跳过 */
    } finally {
      if (doc && typeof doc.destroy === "function") {
        try {
          await doc.destroy();
        } catch (_e) {
          /* ignore */
        }
      }
    }
  }

  async function runLocalPdfCoverQueue() {
    if (pdfCoverQueueRunning || config.cloud_restricted_mode || !window.pdfjsLib) return;
    pdfCoverQueueRunning = true;
    try {
      const candidates = books.value.filter(
        (b) => b.ext === "pdf" && !b.has_cover && !pdfCoverAttempted.has(b.rel_key)
      );
      for (let i = 0; i < candidates.length; i++) {
        if (config.cloud_restricted_mode) break;
        const b = candidates[i];
        pdfCoverAttempted.add(b.rel_key);
        await renderSinglePdfCoverToServer(b);
      }
    } finally {
      pdfCoverQueueRunning = false;
    }
  }

  function applyConfig(cfg) {
    if (!cfg) return;
    config.media_dirs = Array.isArray(cfg.media_dirs) ? cfg.media_dirs.slice() : [];
    config.cloud_restricted_mode = cfg.cloud_restricted_mode !== false;
    config.peer_sync_url = cfg.peer_sync_url || "";
    config.notes_dir = cfg.notes_dir || "";
    if (cfg.default_notes_dir) config.default_notes_dir = cfg.default_notes_dir;
  }

  function applyServerCounts(countsObj, fallbackTotal) {
    if (countsObj && typeof countsObj === "object") {
      serverCounts.favorites = Number(countsObj.favorites || 0);
      serverCounts.all = Number(countsObj.all || 0);
      serverCounts.want = Number(countsObj.want || 0);
      serverCounts.finished = Number(countsObj.finished || 0);
      serverCounts.books = Number(countsObj.books || 0);
      serverCounts.pdfs = Number(countsObj.pdfs || 0);
      serverCounts.markdown = Number(countsObj.markdown || 0);
      if (countsObj.noted_books !== undefined) {
        serverCounts.noted_books = Number(countsObj.noted_books || 0);
      }
    } else if (typeof fallbackTotal === "number") {
      serverCounts.all = fallbackTotal;
    }
  }

  function setupSentinelObserver() {
    if (sentinelObserver) {
      sentinelObserver.disconnect();
      sentinelObserver = null;
    }
    if (typeof IntersectionObserver !== "function" || !loadMoreSentinelEl.value) {
      return;
    }
    sentinelObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          if (view.value === "library" && pagination.hasMore && !loading.value && !loadingMore.value) {
            loadNextPage();
          } else if (view.value === "folders" && browseData.hasMore && !loading.value && !browseData.loadingMore) {
            loadMoreBrowse();
          }
        });
      },
      {
        root: libraryContentEl.value || null,
        rootMargin: "280px 0px",
        threshold: 0.01,
      }
    );
    sentinelObserver.observe(loadMoreSentinelEl.value);
  }

  function startScanPolling(opts) {
    if (opts && opts.showDoneToast) scanPollShowToast = true;
    if (scanPollTimer) return;
    scanPollTimer = setInterval(async () => {
      try {
        const st = await apiFetch("/api/library/status", null, 6000);
        scanStatus.scanning = !!st.scanning;
        scanStatus.found_books = st.found_books || 0;
        if (!st.scanning) {
          clearInterval(scanPollTimer);
          scanPollTimer = null;
          const notifyDone = scanPollShowToast;
          scanPollShowToast = false;
          await loadLibrary(false, false);
          if (view.value === "folders") await browse(browseData.current_path);
          if (notifyDone) {
            showToast("书库扫描完成：共 " + serverCounts.all + " 本", "success");
          }
        }
      } catch (_e) {
        clearInterval(scanPollTimer);
        scanPollTimer = null;
        scanPollShowToast = false;
      }
    }, 1500);
  }

  async function loadLibrary(forceRefresh, appendPage) {
    const isAppend = !!appendPage && !forceRefresh;
    const targetPage = isAppend ? pagination.page + 1 : 1;

    if (isAppend) {
      if (loadingMore.value || loading.value || !pagination.hasMore) return false;
      loadingMore.value = true;
    } else {
      if (libraryAbortCtrl) {
        try {
          libraryAbortCtrl.abort();
        } catch (_e) {
          /* ignore */
        }
      }
      libraryAbortCtrl = new AbortController();
      loading.value = true;
    }

    const reqSeq = ++libraryReqSeq;
    const snapFilter = activeFilter.value || "all";
    const snapSearch = searchQuery.value.trim();
    const snapSort = sortBy.value || "recent";
    const snapView = view.value;
    const signal = !isAppend && libraryAbortCtrl ? libraryAbortCtrl.signal : undefined;

    try {
      const params = new URLSearchParams();
      params.set("page", String(targetPage));
      params.set("page_size", String(pagination.pageSize));
      params.set("category", snapFilter);
      params.set("sort", snapSort);
      if (snapSearch) params.set("search", snapSearch);
      if (forceRefresh) params.set("refresh", "1");

      const data = await apiFetch("/api/library?" + params.toString(), { signal }, 20000);
      if (reqSeq !== libraryReqSeq) return false;
      if (isAppend && (view.value !== snapView || activeFilter.value !== snapFilter || searchQuery.value.trim() !== snapSearch || sortBy.value !== snapSort)) {
        return false;
      }

      const incomingBooks = Array.isArray(data.books) ? data.books : [];

      if (isAppend) {
        const existingKeys = new Set(books.value.map((b) => b.rel_key));
        const merged = books.value.slice();
        incomingBooks.forEach((b) => {
          if (!existingKeys.has(b.rel_key)) {
            existingKeys.add(b.rel_key);
            merged.push(b);
          }
        });
        books.value = merged;
      } else {
        books.value = incomingBooks;
        if (Array.isArray(data.recent_books)) {
          recentBooks.value = data.recent_books;
        } else if (!snapSearch && (snapFilter === "all" || snapFilter === "favorites")) {
          recentBooks.value = [];
        }
        if (libraryContentEl.value) {
          libraryContentEl.value.scrollTop = 0;
        }
      }

      pagination.page = Number(data.page || targetPage);
      pagination.total = Number(data.total !== undefined ? data.total : books.value.length);
      pagination.hasMore = Boolean(
        data.has_more !== undefined ? data.has_more : books.value.length < pagination.total
      );

      applyServerCounts(data.counts, pagination.total);
      collections.value = Array.isArray(data.collections) ? data.collections : [];
      applyConfig(data.config);

      if (data.scan_status) {
        scanStatus.scanning = !!data.scan_status.scanning;
        scanStatus.found_books = data.scan_status.found_books || 0;
        if (scanStatus.scanning) startScanPolling();
      }

      /* 首次访问且用户未手动记忆过 Favorites 时，若 Favorites 为空但总库有书，自动落到 All */
      if (
        !initialFallbackChecked &&
        !isAppend &&
        !initialRoute &&
        !savedFilter &&
        activeFilter.value === "favorites" &&
        !snapSearch &&
        serverCounts.favorites === 0 &&
        serverCounts.all > 0
      ) {
        initialFallbackChecked = true;
        activeFilter.value = "all";
        syncRoute(true);
        loading.value = false;
        loadingMore.value = false;
        return await loadLibrary(false, false);
      }
      initialFallbackChecked = true;

      await nextTick();
      setupSentinelObserver();

      if (!config.cloud_restricted_mode) {
        runLocalPdfCoverQueue();
      }
      return true;
    } catch (err) {
      if (err && err.abortedByCaller) return false;
      if (reqSeq === libraryReqSeq) {
        if (!isAppend) books.value = [];
        showToast("载入资料库失败：" + err.message, "error");
      }
      return false;
    } finally {
      if (reqSeq === libraryReqSeq) {
        loading.value = false;
        loadingMore.value = false;
      }
    }
  }

  function loadNextPage() {
    if (view.value !== "library" || !pagination.hasMore || loading.value || loadingMore.value) {
      return;
    }
    loadLibrary(false, true);
  }

  function onLibraryScroll(e) {
    const el = (e && e.target) || libraryContentEl.value;
    if (!el) return;
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (remaining >= 360) return;
    if (view.value === "library" && pagination.hasMore && !loading.value && !loadingMore.value) {
      loadNextPage();
    } else if (view.value === "folders" && browseData.hasMore && !loading.value && !browseData.loadingMore) {
      loadMoreBrowse();
    }
  }

  watch(searchQuery, (val) => {
    if (suppressSearchWatch) return;
    const trimmed = (val || "").trim();
    if (view.value === "folders" || view.value === "notes") {
      if (!trimmed) return;
      view.value = "library";
      activeFilter.value = "all";
    } else if (view.value === "library" && activeFilter.value === "favorites" && trimmed) {
      activeFilter.value = "all";
    }
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      syncRoute(true);
      loadLibrary(false, false);
    }, 220);
  });

  async function refreshLibrary() {
    Object.keys(coverFailed).forEach((k) => delete coverFailed[k]);
    const ok = await loadLibrary(true, false);
    if (!ok) return;
    if (view.value === "folders") {
      await browse(browseData.current_path, false);
    }
    if (scanStatus.scanning) {
      startScanPolling({ showDoneToast: true });
      showToast("已在后台启动扫描，完成后自动刷新书架", "info");
    } else {
      showToast("书库已刷新：共 " + serverCounts.all + " 本", "success");
    }
  }

  async function refreshCurrentFolder() {
    if (folderRefreshing.value || scanStatus.scanning) return;
    const targetPath = browseData.current_path || "";
    folderRefreshing.value = true;
    try {
      const res = await postJson(
        "/api/library/refresh-folder",
        { path: targetPath, recursive: Boolean(targetPath) },
        65000
      );
      Object.keys(coverFailed).forEach((k) => delete coverFailed[k]);
      if (res && res.counts) {
        applyServerCounts(res.counts, res.total_books);
      }
      if (res && Array.isArray(res.collections)) {
        collections.value = res.collections;
      }
      if (view.value === "folders" && (browseData.current_path || "") === targetPath) {
        await browse(targetPath, false);
      }
      const added = Number((res && res.added) || 0);
      const updated = Number((res && res.updated) || 0);
      const removed = Number((res && res.removed) || 0);
      const found = Number((res && res.found_books) || 0);
      const parts = [];
      if (added > 0) parts.push("新增 " + added + " 本");
      if (updated > 0) parts.push("更新 " + updated + " 本");
      if (removed > 0) parts.push("移除 " + removed + " 本");
      const diffMsg = parts.length ? parts.join("、") + " · " : "";
      const dirLabel = targetPath ? "当前目录" : "根目录";
      showToast(dirLabel + "已同步：" + diffMsg + "当前共 " + found + " 本", "success");
    } catch (err) {
      showToast("刷新目录失败：" + err.message, "error");
    } finally {
      folderRefreshing.value = false;
    }
  }

  function selectFilter(key) {
    const changed = view.value !== "library" || activeFilter.value !== key;
    view.value = "library";
    activeFilter.value = key;
    sidebarOpen.value = false;
    try {
      localStorage.setItem(ACTIVE_FILTER_STORAGE_KEY, key);
    } catch (_e) {
      /* ignore */
    }
    syncRoute(false);
    if (changed) {
      loadLibrary(false, false);
    }
  }

  function changeSort(nextSort) {
    const valid = SORT_OPTIONS.some((o) => o.key === nextSort) ? nextSort : "recent";
    if (sortBy.value === valid) return;
    sortBy.value = valid;
    try {
      localStorage.setItem(SORT_BY_STORAGE_KEY, valid);
    } catch (_e) {
      /* ignore */
    }
    syncRoute(true);
    if (view.value === "library") {
      loadLibrary(false, false);
    }
  }

  async function browse(path, appendPage) {
    const isAppend = !!appendPage;
    const targetPage = isAppend ? browseData.page + 1 : 1;

    if (isAppend) {
      if (browseData.loadingMore || loading.value || !browseData.hasMore) return false;
      browseData.loadingMore = true;
    } else {
      if (browseAbortCtrl) {
        try {
          browseAbortCtrl.abort();
        } catch (_e) {
          /* ignore */
        }
      }
      browseAbortCtrl = new AbortController();
      loading.value = true;
    }

    const reqSeq = ++browseReqSeq;
    const signal = !isAppend && browseAbortCtrl ? browseAbortCtrl.signal : undefined;

    try {
      const qs = new URLSearchParams({
        path: path || "",
        page: String(targetPage),
        page_size: String(browseData.pageSize),
      });
      const data = await apiFetch("/api/browse?" + qs.toString(), { signal }, 10000);
      if (reqSeq !== browseReqSeq) return false;

      const incoming = Array.isArray(data.books) ? data.books : [];
      browseData.current_path = data.current_path || "";
      browseData.breadcrumbs =
        Array.isArray(data.breadcrumbs) && data.breadcrumbs.length
          ? data.breadcrumbs
          : [{ name: "全部文件夹", path: "" }];
      browseData.dirs = Array.isArray(data.dirs) ? data.dirs : [];
      browseData.fromCache = Boolean(data.from_cache);
      browseData.page = Number(data.page || targetPage);
      browseData.total = Number(data.total !== undefined ? data.total : incoming.length);
      browseData.hasMore = Boolean(data.has_more);

      if (isAppend) {
        const seen = new Set(browseData.books.map((b) => b.rel_key));
        const merged = browseData.books.slice();
        incoming.forEach((b) => {
          if (!seen.has(b.rel_key)) {
            seen.add(b.rel_key);
            merged.push(b);
          }
        });
        browseData.books = merged;
      } else {
        browseData.books = incoming;
        if (libraryContentEl.value) {
          libraryContentEl.value.scrollTop = 0;
        }
      }

      view.value = "folders";
      syncRoute(isAppend);
      await nextTick();
      setupSentinelObserver();
      return true;
    } catch (err) {
      if (err && err.abortedByCaller) return false;
      if (reqSeq === browseReqSeq) {
        showToast("打开文件夹失败：" + err.message, "error");
      }
      return false;
    } finally {
      if (reqSeq === browseReqSeq) {
        loading.value = false;
        browseData.loadingMore = false;
      }
    }
  }

  function loadMoreBrowse() {
    if (view.value !== "folders" || !browseData.hasMore || loading.value || browseData.loadingMore) {
      return;
    }
    browse(browseData.current_path, true);
  }

  async function openFolders(rootPath) {
    browseRoot.value = rootPath || "";
    sidebarOpen.value = false;
    await browse(rootPath || "", false);
  }

  function openContainingFolder(book) {
    menuKey.value = null;
    const folder = book.folder || "";
    browseRoot.value = folder.split("/")[0] || "";
    browse(folder, false);
  }

  function openNotesView() {
    view.value = "notes";
    sidebarOpen.value = false;
    syncRoute(false);
    if (typeof onOpenNotes === "function") onOpenNotes();
  }

  function toggleMenu(book) {
    menuKey.value = menuKey.value === book.rel_key ? null : book.rel_key;
  }

  function patchLocalBook(relKey, state) {
    if (!relKey || !state) return;
    const apply = (list) => {
      list.forEach((b) => {
        if (b.rel_key === relKey) {
          if (state.status !== undefined) b.status = state.status;
          if (state.favorite !== undefined) b.favorite = !!state.favorite;
          if (state.progress !== undefined) b.progress = state.progress;
          if (state.locator !== undefined) b.locator = state.locator;
          if (Array.isArray(state.bookmarks)) b.bookmarks = state.bookmarks;
          if (state.updated_at !== undefined) b.updated_at = state.updated_at;
        }
      });
    };
    apply(books.value);
    apply(recentBooks.value);
    apply(browseData.books);
    const hooks = getReaderHooks ? getReaderHooks() : null;
    if (hooks && hooks.onPatchReaderBook) {
      hooks.onPatchReaderBook(relKey, state);
    }
  }

  function adjustStatusCounts(prevStatus, nextStatus) {
    if (prevStatus === nextStatus) return;
    if (prevStatus === "want") serverCounts.want = Math.max(0, serverCounts.want - 1);
    if (prevStatus === "finished") serverCounts.finished = Math.max(0, serverCounts.finished - 1);
    if (nextStatus === "want") serverCounts.want += 1;
    if (nextStatus === "finished") serverCounts.finished += 1;
  }

  async function setStatus(book, status) {
    menuKey.value = null;
    const prevStatus = book.status || "new";
    try {
      const res = await postJson("/api/state", { rel_key: book.rel_key, status: status });
      patchLocalBook(book.rel_key, res.state);
      const nextStatus = (res.state && res.state.status) || status;
      adjustStatusCounts(prevStatus, nextStatus);

      if (
        view.value === "library" &&
        ((activeFilter.value === "want" && nextStatus !== "want") ||
          (activeFilter.value === "finished" && nextStatus !== "finished"))
      ) {
        books.value = books.value.filter((b) => b.rel_key !== book.rel_key);
        pagination.total = Math.max(0, pagination.total - 1);
      }

      const labels = {
        want: "已加入 Want to Read",
        finished: "已标记为 Finished",
        new: "已重置为 NEW",
      };
      showToast(labels[status] || "状态已更新", "success");
    } catch (err) {
      showToast("更新状态失败：" + err.message, "error");
    }
  }

  async function toggleFavorite(book) {
    if (!book || !book.rel_key) return;
    if (favoritePending.has(book.rel_key)) return;
    menuKey.value = null;
    favoritePending.add(book.rel_key);
    const nextFav = !book.favorite;
    try {
      const res = await postJson("/api/state", { rel_key: book.rel_key, favorite: nextFav });
      patchLocalBook(book.rel_key, res.state);
      serverCounts.favorites = Math.max(0, Number(serverCounts.favorites || 0) + (nextFav ? 1 : -1));
      if (view.value === "library" && activeFilter.value === "favorites" && !nextFav) {
        books.value = books.value.filter((b) => b.rel_key !== book.rel_key);
        pagination.total = Math.max(0, pagination.total - 1);
      }
      showToast(nextFav ? "已加入 Favorites" : "已从 Favorites 移除", "success");
    } catch (err) {
      showToast("更新喜欢状态失败：" + err.message, "error");
    } finally {
      favoritePending.delete(book.rel_key);
    }
  }

  async function refreshRecentBooks() {
    try {
      const res = await apiFetch("/api/recent?limit=10", null, 8000);
      if (res && Array.isArray(res.books)) {
        recentBooks.value = res.books;
      }
    } catch (_e) {
      /* ignore */
    }
  }

  function applyRouteState(routeState) {
    if (!routeState) return;
    const targetView = routeState.view || "library";
    if (targetView === "notes") {
      view.value = "notes";
      if (typeof onOpenNotes === "function") onOpenNotes();
      return;
    }
    if (targetView === "folders") {
      const targetFolder = routeState.folder || "";
      browseRoot.value = targetFolder.split("/")[0] || "";
      browse(targetFolder, false);
      return;
    }
    view.value = "library";
    if (routeState.filter) activeFilter.value = routeState.filter;
    if (routeState.sort) sortBy.value = routeState.sort;
    if (routeState.q !== undefined) {
      suppressSearchWatch = true;
      searchQuery.value = routeState.q;
      setTimeout(() => {
        suppressSearchWatch = false;
      }, 0);
    }
    loadLibrary(false, false);
  }

  function cleanupTimers() {
    if (sentinelObserver) {
      sentinelObserver.disconnect();
      sentinelObserver = null;
    }
    clearInterval(scanPollTimer);
    clearTimeout(searchDebounceTimer);
  }

  return {
    books,
    recentBooks,
    collections,
    config,
    scanStatus,
    folderRefreshing,
    loading,
    loadingMore,
    pagination,
    serverCounts,
    libraryContentEl,
    loadMoreSentinelEl,
    view,
    activeFilter,
    sortBy,
    sortOptions,
    searchQuery,
    browseRoot,
    browseData,
    coverFailed,
    menuKey,
    sidebarOpen,
    libraryNav,
    filterCounts,
    visibleBooks,
    visibleDirs,
    pageTitle,
    pageSubtitle,
    showContinueReading,
    coverTheme,
    shortTitle,
    sealChar,
    isNew,
    progressLabel,
    patchBookCover,
    patchBookAnnotationCount,
    buildPdfDocumentParams,
    applyConfig,
    applyServerCounts,
    loadLibrary,
    loadNextPage,
    onLibraryScroll,
    startScanPolling,
    refreshLibrary,
    refreshCurrentFolder,
    selectFilter,
    changeSort,
    browse,
    loadMoreBrowse,
    openFolders,
    openContainingFolder,
    openNotesView,
    toggleMenu,
    patchLocalBook,
    adjustStatusCounts,
    setStatus,
    toggleFavorite,
    refreshRecentBooks,
    currentRoutePayload,
    syncRoute,
    applyRouteState,
    cleanupTimers,
  };
}
