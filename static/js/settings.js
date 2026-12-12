/* ==========================================================================
   R-Book · 设置中心、宿主机目录树浏览器与跨设备同步模块
   ========================================================================== */
import { apiFetch, postJson } from "./api.js?v=20261207";

export function createSettingsStore({ Vue, libraryStore, notesStore, showToast, getReaderHooks }) {
  const { ref, reactive, computed } = Vue;

  const syncing = ref(false);
  const settingsOpen = ref(false);
  const savingConfig = ref(false);
  const draft = reactive({
    media_dirs: [],
    cloud_restricted_mode: true,
    peer_sync_url: "",
    notes_dir: "",
    migrate_notes: true,
  });
  const explorerOpen = ref(false);
  const explorerTarget = ref("media"); // 'media' | 'notes'
  const explorerLoading = ref(false);
  const explorer = reactive({
    current_path: "/",
    parent_path: null,
    shortcuts: [],
    dirs: [],
    warning: "",
  });
  const importOpen = ref(false);
  const importText = ref("");

  let hostDirReqSeq = 0;

  async function runSync(peerUrl) {
    syncing.value = true;
    try {
      const payload = peerUrl ? { peer_sync_url: peerUrl } : {};
      const res = await postJson("/api/sync/trigger", payload, 20000);
      if (res.status === "ok") {
        showToast(
          "同步完成：本地更新 " + (res.updated_local || 0) + " 项，对端更新 " + (res.updated_remote || 0) + " 项",
          "success"
        );
        await libraryStore.loadLibrary(false, false);
        if (libraryStore.view.value === "notes") {
          await notesStore.loadGlobalNotes();
        }
      } else if (res.status === "skipped") {
        showToast("请先在设置中填写对端服务器 URL", "info");
      } else {
        showToast(res.message || "同步失败", "error");
      }
    } catch (err) {
      showToast("同步失败：" + err.message, "error");
    } finally {
      syncing.value = false;
    }
  }

  function triggerSync() {
    runSync(null);
  }

  function syncNowFromSettings() {
    runSync(draft.peer_sync_url || null);
  }

  async function exportProgress() {
    try {
      const data = await apiFetch("/api/sync/state", null, 10000);
      const bundle = {
        state: data.state || {},
        annotations: data.annotations || {},
      };
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      a.href = url;
      a.download = "rbook-progress-" + stamp + ".json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("进度、书签与笔记已导出", "success");
    } catch (err) {
      showToast("导出失败：" + err.message, "error");
    }
  }

  async function importProgress() {
    let parsed;
    try {
      parsed = JSON.parse(importText.value);
    } catch (_e) {
      showToast("JSON 格式不正确", "error");
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      showToast("JSON 内容为空", "error");
      return;
    }
    try {
      const payload = parsed.state || parsed.annotations ? parsed : { state: parsed };
      const res = await postJson("/api/sync/merge", payload, 15000);
      showToast("导入完成：更新 " + (res.updated_count || 0) + " 项", "success");
      importText.value = "";
      importOpen.value = false;
      await libraryStore.loadLibrary(false, false);
      if (libraryStore.view.value === "notes") {
        await notesStore.loadGlobalNotes();
      }
    } catch (err) {
      showToast("导入失败：" + err.message, "error");
    }
  }

  function openSettings() {
    draft.media_dirs = libraryStore.config.media_dirs.slice();
    draft.cloud_restricted_mode = libraryStore.config.cloud_restricted_mode;
    draft.peer_sync_url = libraryStore.config.peer_sync_url;
    draft.notes_dir = libraryStore.config.notes_dir || libraryStore.config.default_notes_dir || "";
    draft.migrate_notes = true;
    explorerOpen.value = false;
    explorerTarget.value = "media";
    importOpen.value = false;
    settingsOpen.value = true;
    libraryStore.sidebarOpen.value = false;
  }

  function closeSettings() {
    settingsOpen.value = false;
  }

  function removeMediaDir(idx) {
    draft.media_dirs.splice(idx, 1);
  }

  function resetDefaultNotesDir() {
    if (libraryStore.config.default_notes_dir) {
      draft.notes_dir = libraryStore.config.default_notes_dir;
      showToast("已恢复默认笔记目录", "info");
    }
  }

  function pickDir(path) {
    if (!path) return;
    if (explorerTarget.value === "notes") {
      draft.notes_dir = path;
      explorerOpen.value = false;
      showToast("已选择笔记目录：" + path, "success");
      return;
    }
    if (!draft.media_dirs.includes(path)) {
      draft.media_dirs.push(path);
      showToast("已选中：" + path, "success");
    }
  }

  async function loadHostDir(path) {
    if (!path) return;
    const reqSeq = ++hostDirReqSeq;
    explorerLoading.value = true;
    explorer.warning = "";
    try {
      const data = await apiFetch("/api/fs/dirs?path=" + encodeURIComponent(path), null, 8000);
      if (reqSeq !== hostDirReqSeq) return;
      explorer.current_path = data.current_path || path;
      explorer.parent_path = data.parent_path || null;
      explorer.shortcuts = Array.isArray(data.shortcuts) ? data.shortcuts : [];
      explorer.dirs = Array.isArray(data.dirs) ? data.dirs : [];
      explorer.warning = data.warning || "";
    } catch (err) {
      if (reqSeq === hostDirReqSeq) {
        explorer.dirs = [];
        explorer.warning = "读取宿主机目录失败：" + err.message;
      }
    } finally {
      if (reqSeq === hostDirReqSeq) {
        explorerLoading.value = false;
      }
    }
  }

  function openExplorer(target) {
    explorerTarget.value = target === "notes" ? "notes" : "media";
    explorerOpen.value = true;
    const start =
      explorerTarget.value === "notes"
        ? draft.notes_dir || libraryStore.config.notes_dir || libraryStore.config.default_notes_dir || "/"
        : draft.media_dirs.length
        ? draft.media_dirs[draft.media_dirs.length - 1]
        : "/";
    loadHostDir(start);
  }

  const explorerShortcuts = computed(() => {
    const base = [];
    (explorer.shortcuts || []).forEach((s) => {
      if (s && !base.includes(s)) base.push(s);
    });
    if (!base.includes("/")) base.unshift("/");
    return base;
  });

  function shortcutLabel(path) {
    if (path === "/") return "/";
    const known = ["/srv/oc/gdrive", "/mnt", "/home"];
    if (known.includes(path)) return path;
    const parts = path.split("/").filter(Boolean);
    return "📦 " + (parts[parts.length - 1] || path);
  }

  const hostCrumbs = computed(() => {
    const cur = explorer.current_path || "/";
    const parts = cur.split("/").filter(Boolean);
    const crumbs = [{ name: "/", path: "/" }];
    let acc = "";
    parts.forEach((p) => {
      acc += "/" + p;
      crumbs.push({ name: p, path: acc });
    });
    return crumbs;
  });

  async function saveSettings() {
    savingConfig.value = true;
    const mediaDirsChanged =
      JSON.stringify(draft.media_dirs) !== JSON.stringify(libraryStore.config.media_dirs);
    try {
      const res = await postJson(
        "/api/config",
        {
          media_dirs: draft.media_dirs.slice(),
          cloud_restricted_mode: !!draft.cloud_restricted_mode,
          peer_sync_url: draft.peer_sync_url || "",
          notes_dir: draft.notes_dir || "",
          migrate_notes: !!draft.migrate_notes,
        },
        30000
      );
      libraryStore.applyConfig(res.config || res);
      settingsOpen.value = false;

      if (res.scan_started) {
        libraryStore.scanStatus.scanning = true;
        libraryStore.startScanPolling({ showDoneToast: true });
      }

      await libraryStore.loadLibrary(false, false);
      if (libraryStore.view.value === "folders" && mediaDirsChanged) {
        await libraryStore.browse("", false);
      }
      if (libraryStore.view.value === "notes") {
        await notesStore.loadGlobalNotes();
      }
      const hooks = getReaderHooks ? getReaderHooks() : null;
      if (hooks && hooks.reloadActiveAnnotations) {
        await hooks.reloadActiveAnnotations();
      }

      const mig = Number(res.migrated_notes || 0);
      const migMsg = mig > 0 ? "，已复制 " + mig + " 本书笔记到新目录" : "";
      const scanMsg = res.scan_started ? "（正在后台扫描书库）" : "（共 " + libraryStore.serverCounts.all + " 本）";
      showToast("设置已保存" + migMsg + scanMsg, "success");
    } catch (err) {
      showToast("保存设置失败：" + err.message, "error");
    } finally {
      savingConfig.value = false;
    }
  }

  return {
    syncing,
    settingsOpen,
    savingConfig,
    draft,
    explorerOpen,
    explorerTarget,
    explorerLoading,
    explorer,
    importOpen,
    importText,
    explorerShortcuts,
    hostCrumbs,
    runSync,
    triggerSync,
    syncNowFromSettings,
    exportProgress,
    importProgress,
    openSettings,
    closeSettings,
    removeMediaDir,
    resetDefaultNotesDir,
    pickDir,
    loadHostDir,
    openExplorer,
    shortcutLabel,
    saveSettings,
  };
}
