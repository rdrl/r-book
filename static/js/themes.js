/* ==========================================================================
   R-Book · 主题、排版偏好与本地托管 PDF.js 路径配置
   ========================================================================== */
import { clamp } from "./api.js?v=20261207";

export const PDFJS_VERSION = "3.11.174";
export const PDFJS_CDN_BASE = "/static/vendor/pdfjs/";
export const PDFJS_CMAP_URL = PDFJS_CDN_BASE + "cmaps/";
export const PDFJS_STANDARD_FONTS_URL = PDFJS_CDN_BASE + "standard_fonts/";

export function initPdfWorker() {
  if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_CDN_BASE + "pdf.worker.min.js";
  }
}

export const ANNOTATION_COLORS = [
  { key: "red", label: "粉红（默认）", lightFill: "rgba(255, 102, 130, 0.36)", darkFill: "rgba(255, 105, 130, 0.34)" },
  { key: "yellow", label: "明黄", lightFill: "rgba(255, 214, 10, 0.44)", darkFill: "rgba(255, 210, 50, 0.30)" },
  { key: "green", label: "翠绿", lightFill: "rgba(105, 219, 124, 0.40)", darkFill: "rgba(98, 212, 120, 0.30)" },
  { key: "blue", label: "天蓝", lightFill: "rgba(90, 200, 250, 0.38)", darkFill: "rgba(90, 196, 250, 0.32)" },
  { key: "purple", label: "浅紫", lightFill: "rgba(191, 122, 240, 0.34)", darkFill: "rgba(196, 130, 248, 0.32)" },
  { key: "underline", label: "红色下划线", lightFill: "#ff3b30", darkFill: "#ff6961" },
];

export const COVER_THEMES = ["white", "navy", "amber", "classic"];
export const KINDLE_EXTS = ["azw3", "azw", "mobi"];
export const PAGE_SIZE_DEFAULT = 60;

export const READER_PREFS_KEY = "rbook.readerPrefs";
export const READER_WIDTHS = { narrow: "600px", medium: "720px", wide: "920px" };

export const READER_THEMES = [
  { key: "original", label: "素白", bg: "#ffffff", fg: "#1d1d1f", heading: "#1d1d1f", link: "#0071e3", border: "rgba(0,0,0,.1)", sel: "rgba(0,113,227,.18)", dark: false, tint: false },
  { key: "paper", label: "宣纸", bg: "#f8f1e3", fg: "#4a3b28", heading: "#3a2d1c", link: "#a35d17", border: "rgba(90,64,30,.14)", sel: "rgba(176,108,34,.2)", dark: false, tint: false },
  { key: "quiet", label: "静夜", bg: "#3a3a3c", fg: "#e5e5ea", heading: "#f2f2f7", link: "#64a8ff", border: "rgba(255,255,255,.1)", sel: "rgba(100,168,255,.25)", dark: true, tint: false },
  { key: "bold", label: "烛影", bg: "#000000", fg: "#E8D5B5", heading: "#F0E0C4", link: "#D9A35F", border: "rgba(232,213,181,.12)", sel: "rgba(217,163,95,.28)", dark: true, tint: true },
  { key: "bamboo", label: "竹影", bg: "#000000", fg: "#A8C7A5", heading: "#B8D4B4", link: "#7FBFA8", border: "rgba(168,199,165,.12)", sel: "rgba(127,191,168,.28)", dark: true, tint: true },
];

export const HOME_THEME_MODES = ["light", "dark", "oled"];
export const HOME_THEME_COLORS = { light: "#f5f5f7", dark: "#1c1c1e", oled: "#000000" };

export const READER_FONTS_CSS_URL = "/static/vendor/fonts/fonts.css?v=20261213f";

export const READER_FONTS = [
  { key: "serif", label: "宋体", css: '"RBook Serif", "Songti SC", "STSong", "Noto Serif CJK SC", "SimSun", serif' },
  { key: "sans", label: "无衬线", css: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif' },
  { key: "kai", label: "楷体", css: '"RBook Kai", "Kaiti SC", "STKaiti", "KaiTi", "RBook Serif", "Songti SC", serif' },
];

export const READER_WIDTH_OPTIONS = [
  { key: "narrow", label: "窄" },
  { key: "medium", label: "中" },
  { key: "wide", label: "宽" },
];

export function loadReaderPrefs() {
  const defaults = {
    theme: "original",
    font: "serif",
    fontSize: 19,
    lineHeight: 1.8,
    width: "medium",
    epubSpread: "auto",
    layoutMode: "paged",
    highlightColor: "red",
  };
  try {
    const raw = localStorage.getItem(READER_PREFS_KEY);
    if (!raw) return defaults;
    const p = JSON.parse(raw) || {};
    return {
      theme: READER_THEMES.some((t) => t.key === p.theme) ? p.theme : defaults.theme,
      font: READER_FONTS.some((f) => f.key === p.font) ? p.font : defaults.font,
      fontSize: clamp(Number(p.fontSize) || defaults.fontSize, 15, 30),
      lineHeight: clamp(Number(p.lineHeight) || defaults.lineHeight, 1.5, 2.2),
      width: READER_WIDTHS[p.width] ? p.width : defaults.width,
      epubSpread: p.epubSpread === "none" ? "none" : "auto",
      layoutMode: p.layoutMode === "scroll" ? "scroll" : "paged",
      highlightColor: ANNOTATION_COLORS.some((c) => c.key === p.highlightColor) ? p.highlightColor : defaults.highlightColor,
    };
  } catch (_e) {
    return defaults;
  }
}

export function buildFrameThemeCss(t, opts) {
  if (!t) return "";
  const isEpub = Boolean(opts && opts.isEpub);
  if (t.key === "original" && !isEpub) return "";

  const preserveImg = Boolean(opts && opts.preserveImageBrightness);
  const schemeRule = "html { color-scheme: " + (t.dark ? "dark" : "light") + "; scrollbar-color: " + t.border + " transparent; }";
  const imgFilterRule = t.dark && !preserveImg ? "img, svg image, video { filter: brightness(.82) saturate(.9); }" : "";
  const fontTintRule = t.tint ? "-webkit-font-smoothing: antialiased; letter-spacing: 0.01em;" : "";

  const baseColorRules = t.key === "original"
    ? [
        schemeRule,
        "html, body { background: " + t.bg + " !important; background-color: " + t.bg + " !important; background-image: none !important; color: " + t.fg + " !important; box-shadow: none !important; }",
        "html:root body *:not(img):not(svg):not(svg *):not(video):not(canvas):not(picture):not(mark):not(code):not(pre) { background-color: transparent !important; background-image: none !important; }",
        "::selection { background: " + t.sel + " !important; }",
      ]
    : [
        schemeRule,
        "html, body { background: " + t.bg + " !important; background-color: " + t.bg + " !important; background-image: none !important; color: " + t.fg + " !important; box-shadow: none !important; " + fontTintRule + " }",
        "html:root body *:not(img):not(svg):not(svg *):not(video):not(canvas):not(picture):not(mark) { background-color: transparent !important; background-image: none !important; color: inherit !important; border-color: " + t.border + " !important; }",
        "body table, body tr, body th, body td { background-image: none !important; }",
        "body h1, body h2, body h3, body h4, body h5, body h6 { color: " + t.heading + " !important; }",
        "body a, body a * { color: " + t.link + " !important; text-decoration-color: " + t.border + " !important; }",
        "body hr { border-color: " + t.border + " !important; background: " + t.border + " !important; }",
        imgFilterRule,
        "::selection { background: " + t.sel + " !important; }",
      ];

  if (!isEpub || preserveImg) {
    return baseColorRules.join("\n");
  }

  const fontCss = opts && opts.fontCss ? String(opts.fontCss) : "";
  const fontSize = opts && opts.fontSize ? Number(opts.fontSize) : 0;
  const lineHeight = opts && opts.lineHeight ? Number(opts.lineHeight) : 0;

  const epubRules = [
    "html { margin: 0 !important; padding: 0 !important; touch-action: pan-y !important; overscroll-behavior: none !important; -webkit-text-size-adjust: 100% !important; }",
    "body { -webkit-tap-highlight-color: transparent !important; overflow-wrap: break-word !important; word-wrap: break-word !important; }",
    "body img, body svg, body video, body canvas, body picture { max-width: 100% !important; max-height: calc(100vh - 52px) !important; height: auto !important; object-fit: contain !important; break-inside: avoid !important; page-break-inside: avoid !important; }",
    "body pre, body code { white-space: pre-wrap !important; overflow-wrap: anywhere !important; word-break: break-word !important; }",
    "body table { max-width: 100% !important; table-layout: auto !important; }",
    "body h1, body h2, body h3, body h4 { break-after: avoid !important; page-break-after: avoid !important; }",
    "body figure, body blockquote, body pre, body tr { break-inside: avoid !important; page-break-inside: avoid !important; }",
  ];
  if (fontSize > 0) {
    epubRules.push("body { font-size: " + fontSize + "px !important; }");
  }
  if (fontCss) {
    epubRules.push("body, body p, body div, body span, body a, body em, body strong, body b, body i, body li, body dd, body dt, body blockquote, body td, body th, body section, body article, body h1, body h2, body h3, body h4, body h5, body h6 { font-family: " + fontCss + " !important; }");
  }
  if (lineHeight > 0) {
    epubRules.push("body, body p, body div, body li, body dd, body dt, body blockquote, body td, body th { line-height: " + lineHeight + " !important; }");
  }

  return baseColorRules.concat(epubRules).join("\n");
}

export function injectFrameTheme(doc, css) {
  if (!doc || !doc.documentElement) return;
  const host = doc.head || doc.documentElement;
  if (css && (css.includes("RBook Serif") || css.includes("RBook Kai"))) {
    let link = doc.getElementById("rbook-fonts-link");
    const fontHref = typeof window !== "undefined"
      ? new URL(READER_FONTS_CSS_URL, window.location.href).href
      : READER_FONTS_CSS_URL;
    if (!link) {
      link = createDocElement(doc, "link");
      link.id = "rbook-fonts-link";
      link.setAttribute("rel", "stylesheet");
      link.setAttribute("href", fontHref);
      host.appendChild(link);
    } else if (link.getAttribute("href") !== fontHref) {
      link.setAttribute("href", fontHref);
    }
  }
  let el = doc.getElementById("rbook-theme");
  if (!css) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = createDocElement(doc, "style");
    el.id = "rbook-theme";
    host.appendChild(el);
  }
  if (el.textContent !== css) el.textContent = css;
  if (el.parentNode && el.parentNode.lastElementChild !== el) el.parentNode.appendChild(el);
}

function createDocElement(doc, tag) {
  const ns = doc.documentElement && doc.documentElement.namespaceURI;
  return ns ? doc.createElementNS(ns, tag) : doc.createElement(tag);
}

function inferFixedLayoutViewport(doc, fallbackViewport) {
  if (fallbackViewport) {
    const mW = String(fallbackViewport).match(/width\s*=\s*(\d+)/i);
    const mH = String(fallbackViewport).match(/height\s*=\s*(\d+)/i);
    if (mW && mH) {
      return { width: parseInt(mW[1], 10), height: parseInt(mH[1], 10) };
    }
    const mRes = String(fallbackViewport).match(/^\s*(\d+)\s*[x×,]\s*(\d+)\s*$/i);
    if (mRes) {
      return { width: parseInt(mRes[1], 10), height: parseInt(mRes[2], 10) };
    }
  }
  if (doc && doc.body) {
    const img = doc.body.querySelector("img");
    if (img) {
      const st = img.getAttribute("style") || "";
      const px = (prop) => {
        const m = st.match(new RegExp("\\b" + prop + "\\s*:\\s*(\\d+)px", "i"));
        return m ? parseInt(m[1], 10) : 0;
      };
      const w = px("width") + px("margin-left") + px("margin-right");
      const h = px("height") + px("margin-top") + px("margin-bottom");
      if (w > 0 && h > 0) return { width: w, height: h };
      const attrW = parseInt(img.getAttribute("width") || "0", 10);
      const attrH = parseInt(img.getAttribute("height") || "0", 10);
      if (attrW > 0 && attrH > 0) return { width: attrW, height: attrH };
    }
  }
  return { width: 1200, height: 1920 };
}

function isSingleComicImagePage(doc) {
  if (!doc || !doc.body) return false;
  const imgs = doc.body.querySelectorAll("img");
  if (imgs.length !== 1) return false;
  if (doc.body.querySelector("svg, video, canvas, table, iframe")) return false;
  const text = (doc.body.textContent || "").replace(/\s+/g, "");
  return text.length === 0;
}

export function ensureFixedLayoutDocument(doc, fallbackViewport, applyFrameCss) {
  if (!doc || !doc.documentElement) return;
  const head = doc.head || doc.querySelector("head") || doc.documentElement;
  if (!doc.querySelector("meta[name='viewport']")) {
    const vp = inferFixedLayoutViewport(doc, fallbackViewport);
    const meta = createDocElement(doc, "meta");
    meta.setAttribute("name", "viewport");
    meta.setAttribute("content", "width=" + vp.width + ", height=" + vp.height);
    head.appendChild(meta);
  }
  if (!applyFrameCss) return;

  const singleComic = isSingleComicImagePage(doc);
  const styleId = singleComic ? "rbook-fxl-comic" : "rbook-fxl-reset";
  const css = singleComic
    ? [
        "html, body { width: 100% !important; height: 100% !important; margin: 0 !important; padding: 0 !important; transform: none !important; overflow: hidden !important; }",
        "body { display: flex !important; align-items: center !important; justify-content: center !important; }",
        "body :where(div, p, figure, section, a) { width: 100% !important; height: 100% !important; max-width: 100% !important; max-height: 100% !important; margin: 0 !important; padding: 0 !important; display: flex !important; align-items: center !important; justify-content: center !important; }",
        "img { width: 100% !important; height: 100% !important; max-width: 100% !important; max-height: 100% !important; margin: 0 !important; padding: 0 !important; object-fit: contain !important; display: block !important; }",
      ].join("\n")
    : "html, body { margin: 0 !important; padding: 0 !important; }";

  let el = doc.getElementById(styleId);
  if (!el) {
    el = createDocElement(doc, "style");
    el.id = styleId;
    head.appendChild(el);
  }
  if (el.textContent !== css) el.textContent = css;
}
