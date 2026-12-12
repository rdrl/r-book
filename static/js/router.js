/* ==========================================================================
   R-Book · History API 路由管理器（支持浏览器/移动端侧滑返回、刷新保留视图）
   ========================================================================== */

const VALID_FILTERS = new Set(["favorites", "all", "want", "finished", "books", "pdfs", "markdown"]);
const VALID_SORTS = new Set(["recent", "title", "mtime", "size"]);

export function parseRouteFromHash() {
  const raw = (window.location.hash || "").replace(/^#/, "");
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const view = params.get("view") || "library";
  const filter = params.get("filter") || "all";
  const folder = params.get("folder") || "";
  const sort = params.get("sort") || "recent";
  const q = params.get("q") || "";
  return {
    view: view === "folders" || view === "notes" ? view : "library",
    filter: VALID_FILTERS.has(filter) ? filter : "all",
    folder: folder,
    sort: VALID_SORTS.has(sort) ? sort : "recent",
    q: q,
  };
}

function buildHashFromState(state) {
  const params = new URLSearchParams();
  params.set("view", state.view || "library");
  if (state.view === "folders") {
    if (state.folder) params.set("folder", state.folder);
  } else if (state.view === "library") {
    if (state.filter && state.filter !== "all") params.set("filter", state.filter);
    if (state.sort && state.sort !== "recent") params.set("sort", state.sort);
  }
  if (state.q) params.set("q", state.q);
  if (state.readerKey) params.set("reader", state.readerKey);
  const qs = params.toString();
  return qs ? "#" + qs : "#";
}

export function createRouter() {
  let applyingPopstate = false;

  function syncUrl(state, replace) {
    if (applyingPopstate) return;
    const hash = buildHashFromState(state);
    const nextUrl = window.location.pathname + window.location.search + hash;
    try {
      if (replace) {
        window.history.replaceState(state, "", nextUrl);
      } else {
        const curHash = window.location.hash || "#";
        if (curHash !== hash) {
          window.history.pushState(state, "", nextUrl);
        } else {
          window.history.replaceState(state, "", nextUrl);
        }
      }
    } catch (_e) {
      /* ignore history errors in sandboxed frames */
    }
  }

  function isReaderInHistory() {
    return Boolean(window.history.state && window.history.state.readerPushed);
  }

  function setApplyingPopstate(flag) {
    applyingPopstate = Boolean(flag);
  }

  return {
    parseRouteFromHash,
    syncUrl,
    isReaderInHistory,
    setApplyingPopstate,
  };
}
