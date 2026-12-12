/* ==========================================================================
   R-Book · 通用工具与 HTTP 请求模块
   ========================================================================== */

export async function apiFetch(url, options, timeoutMs) {
  const controller = new AbortController();
  const extSignal = options && options.signal ? options.signal : null;
  let abortedByCaller = false;
  let onExtAbort = null;

  if (extSignal) {
    if (extSignal.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      abortErr.abortedByCaller = true;
      throw abortErr;
    }
    onExtAbort = () => {
      abortedByCaller = true;
      controller.abort();
    };
    extSignal.addEventListener("abort", onExtAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
  try {
    const fetchOpts = Object.assign({}, options || {}, { signal: controller.signal });
    const resp = await fetch(url, fetchOpts);
    const isJson = (resp.headers.get("content-type") || "").includes("application/json");
    const body = isJson ? await resp.json() : await resp.text();
    if (!resp.ok) {
      const detail = isJson && body && body.detail ? body.detail : resp.statusText;
      throw new Error(detail || "HTTP " + resp.status);
    }
    return body;
  } catch (err) {
    if (abortedByCaller) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      abortErr.abortedByCaller = true;
      throw abortErr;
    }
    if (err && err.name === "AbortError") {
      throw new Error("请求超时");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (extSignal && onExtAbort) {
      extSignal.removeEventListener("abort", onExtAbort);
    }
  }
}

export function postJson(url, data, timeoutMs, options) {
  return apiFetch(
    url,
    Object.assign(
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data || {}),
      },
      options || {}
    ),
    timeoutMs
  );
}

export function djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  }
  return h;
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* DOMPurify 不可用时的兜底净化 */
export function sanitizeHtml(html) {
  if (window.DOMPurify && typeof window.DOMPurify.sanitize === "function") {
    return window.DOMPurify.sanitize(html);
  }
  const doc = document.implementation.createHTMLDocument("");
  const box = doc.createElement("div");
  box.innerHTML = html;
  box.querySelectorAll("script, iframe, object, embed, style, link, meta, form").forEach((el) => el.remove());
  box.querySelectorAll("*").forEach((el) => {
    Array.from(el.attributes).forEach((attr) => {
      const name = attr.name.toLowerCase();
      const value = (attr.value || "").trim().toLowerCase();
      if (name.startsWith("on")) el.removeAttribute(attr.name);
      if ((name === "href" || name === "src") && value.startsWith("javascript:")) el.removeAttribute(attr.name);
    });
  });
  return box.innerHTML;
}

export function joinRelPath(folder, rel) {
  let decoded = rel;
  try {
    decoded = decodeURIComponent(rel);
  } catch (_e) {
    decoded = rel;
  }
  const stack = (folder || "").split("/").filter(Boolean);
  decoded.split("/").forEach((seg) => {
    if (!seg || seg === ".") return;
    if (seg === "..") {
      stack.pop();
      return;
    }
    stack.push(seg);
  });
  return stack.join("/");
}

export function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function parseLocator(loc) {
  if (loc === null || loc === undefined) return {};
  if (typeof loc === "number" && !Number.isNaN(loc)) {
    return { chapter: loc, page: loc };
  }
  if (typeof loc === "object") return loc;
  if (typeof loc === "string") {
    const trimmed = loc.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed) || {};
      } catch (_e) {
        return {};
      }
    }
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return { chapter: n, page: n };
    }
    if (trimmed.startsWith("epubcfi(")) {
      return { type: "epub", cfi: trimmed };
    }
  }
  return {};
}

export function extractScrollRatio(locObj) {
  if (!locObj || typeof locObj !== "object") return 0;
  if (locObj.scrollRatio !== undefined && locObj.scrollRatio !== null) {
    return clamp(Number(locObj.scrollRatio) || 0, 0, 1);
  }
  if (locObj.scroll !== undefined && locObj.scroll !== null) {
    return clamp(Number(locObj.scroll) || 0, 0, 1);
  }
  return 0;
}

export function formatBookmarkTime(ts) {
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

export async function copyTextToClipboard(text, notifyFn) {
  const notify = typeof notifyFn === "function" ? notifyFn : () => {};
  const str = String(text || "").trim();
  if (!str) {
    notify("当前没有可复制的文字", "info");
    return false;
  }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function" && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
      notify("已复制到剪贴板", "success");
      return true;
    }
  } catch (_e) {
    /* fallback below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, str.length);
    const ok = document.execCommand("copy");
    ta.remove();
    if (ok) {
      notify("已复制到剪贴板", "success");
      return true;
    }
  } catch (_e) {
    /* ignore */
  }
  notify("复制失败，请长按手动拷贝", "error");
  return false;
}
