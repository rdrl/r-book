/* ==========================================================================
   R-Book · 全局笔记中心 (跨书搜索、一键导出 Markdown、点击直达原文)
   ========================================================================== */
import { apiFetch, postJson } from "./api.js?v=20261207";

export function createNotesCenterStore({ Vue, libraryStore, showToast, openBookWithAnnotation }) {
  const { ref, watch } = Vue;

  const notesLoading = ref(false);
  const notesQuery = ref("");
  const notesOnlyFlag = ref(false);
  const notesBooks = ref([]);
  const notesTotalBooks = ref(0);
  const notesTotalAnnotations = ref(0);
  const notesTotalWithNotes = ref(0);
  const notesDirPath = ref("");

  let notesReqSeq = 0;
  let notesDebounceTimer = null;

  async function loadGlobalNotes() {
    const reqSeq = ++notesReqSeq;
    notesLoading.value = true;
    try {
      const params = new URLSearchParams();
      const q = (notesQuery.value || "").trim();
      if (q) params.set("q", q);
      if (notesOnlyFlag.value) params.set("only_notes", "1");

      const data = await apiFetch("/api/notes?" + params.toString(), null, 10000);
      if (reqSeq !== notesReqSeq) return;
      notesBooks.value = Array.isArray(data.books) ? data.books : [];
      notesTotalBooks.value = Number(data.total_books || 0);
      notesTotalAnnotations.value = Number(data.total_annotations || 0);
      notesTotalWithNotes.value = Number(data.total_with_notes || 0);
      notesDirPath.value = data.notes_dir || "";

      if (!q && !notesOnlyFlag.value) {
        libraryStore.serverCounts.noted_books = notesTotalBooks.value;
      }
    } catch (err) {
      if (reqSeq === notesReqSeq) {
        showToast("载入笔记中心失败：" + err.message, "error");
      }
    } finally {
      if (reqSeq === notesReqSeq) {
        notesLoading.value = false;
      }
    }
  }

  watch([notesQuery, notesOnlyFlag], () => {
    if (libraryStore.view.value !== "notes") return;
    clearTimeout(notesDebounceTimer);
    notesDebounceTimer = setTimeout(() => {
      loadGlobalNotes();
    }, 200);
  });

  function openNoteInReader(bookGroup, annoItem) {
    if (!bookGroup || !bookGroup.rel_key) return;
    const ext = (bookGroup.ext || (bookGroup.rel_key.split(".").pop() || "txt")).toLowerCase();
    const parts = bookGroup.rel_key.split("/");
    const folder = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const existing =
      libraryStore.books.value.find((b) => b.rel_key === bookGroup.rel_key) ||
      libraryStore.recentBooks.value.find((b) => b.rel_key === bookGroup.rel_key) ||
      libraryStore.browseData.books.find((b) => b.rel_key === bookGroup.rel_key);

    const bookObj = existing || {
      rel_key: bookGroup.rel_key,
      path: bookGroup.rel_key,
      title: bookGroup.book_title || parts[parts.length - 1],
      name: parts[parts.length - 1],
      ext: ext,
      format: ext.toUpperCase(),
      folder: folder,
      progress: 0,
      status: "new",
      bookmarks: [],
    };
    openBookWithAnnotation(bookObj, annoItem);
  }

  function downloadBookNotesMd(bookGroup) {
    if (!bookGroup || !bookGroup.rel_key) return;
    const url =
      "/api/notes/download?path=" +
      encodeURIComponent(bookGroup.rel_key) +
      "&title=" +
      encodeURIComponent(bookGroup.book_title || "");
    const a = document.createElement("a");
    a.href = url;
    a.download = bookGroup.md_filename || (bookGroup.book_title || "notes") + ".md";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function deleteGlobalAnnotation(bookGroup, annoItem) {
    if (!bookGroup || !annoItem || !annoItem.id) return;
    try {
      const res = await postJson(
        "/api/annotations",
        {
          action: "remove",
          rel_key: bookGroup.rel_key,
          book_title: bookGroup.book_title || "",
          id: annoItem.id,
        },
        10000
      );
      const remaining = Array.isArray(res.annotations) ? res.annotations : [];
      libraryStore.patchBookAnnotationCount(bookGroup.rel_key, remaining.length);
      bookGroup.annotations = bookGroup.annotations.filter((a) => a.id !== annoItem.id);
      bookGroup.annotation_count = bookGroup.annotations.length;
      bookGroup.note_count = bookGroup.annotations.filter((a) => String(a.note || "").trim()).length;
      if (bookGroup.annotations.length === 0) {
        notesBooks.value = notesBooks.value.filter((g) => g.rel_key !== bookGroup.rel_key);
        notesTotalBooks.value = Math.max(0, notesTotalBooks.value - 1);
        if (!notesQuery.value.trim() && !notesOnlyFlag.value) {
          libraryStore.serverCounts.noted_books = notesTotalBooks.value;
        }
      }
      notesTotalAnnotations.value = Math.max(0, notesTotalAnnotations.value - 1);
      if (String(annoItem.note || "").trim()) {
        notesTotalWithNotes.value = Math.max(0, notesTotalWithNotes.value - 1);
      }
      showToast("已删除该条标注", "info");
    } catch (err) {
      showToast("删除失败：" + err.message, "error");
    }
  }

  function cleanupTimers() {
    clearTimeout(notesDebounceTimer);
  }

  return {
    notesLoading,
    notesQuery,
    notesOnlyFlag,
    notesBooks,
    notesTotalBooks,
    notesTotalAnnotations,
    notesTotalWithNotes,
    notesDirPath,
    loadGlobalNotes,
    openNoteInReader,
    downloadBookNotesMd,
    deleteGlobalAnnotation,
    cleanupTimers,
  };
}
