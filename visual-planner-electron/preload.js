// ============================================================
// Visual Planner - preload script (bridge between renderer and main)
// ============================================================
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// ------------------------------------------------------------
// v0.5.2: persistent key-value storage on disk (replaces the old
// browser localStorage). Synchronous API so existing renderer code
// keeps working without refactoring. If the IPC bridge is not
// available for some reason, falls back to localStorage.
// ------------------------------------------------------------
function kvSendSync(channel, payload) {
  return ipcRenderer.sendSync(channel, payload);
}

// One-time migration: move any data saved by previous versions from
// the browser localStorage into the on-disk storage.
try {
  const MIGRATION_FLAG = "vp_kv_migrated_v1";
  if (typeof localStorage !== "undefined" && !localStorage.getItem(MIGRATION_FLAG)) {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k !== MIGRATION_FLAG) keys.push(k);
    }
    for (const k of keys) {
      try {
        ipcRenderer.sendSync("kv:set-sync", { key: k, value: localStorage.getItem(k) });
      } catch (e) { /* skip broken key */ }
    }
    localStorage.setItem(MIGRATION_FLAG, "1");
  }
} catch (e) { /* localStorage not accessible - nothing to migrate */ }

contextBridge.exposeInMainWorld("vpStorage", {
  get: (key) => {
    try {
      return kvSendSync("kv:get-sync", key);
    } catch (err) {
      try { return localStorage.getItem(key); } catch (e2) { return null; }
    }
  },
  set: (key, value) => {
    try {
      return kvSendSync("kv:set-sync", { key: key, value: value });
    } catch (err) {
      try { localStorage.setItem(key, value); } catch (e2) { /* ignore */ }
    }
  },
  remove: (key) => {
    try {
      return kvSendSync("kv:remove-sync", key);
    } catch (err) {
      try { localStorage.removeItem(key); } catch (e2) { /* ignore */ }
    }
  },
});

contextBridge.exposeInMainWorld("vpNative", {
  // ---- Workspace files ----
  // v0.6.0b: content may be a plain string (JSON) or { text, encoding: "base64" } (zip bundle)
  saveWorkspace: (content, suggestedName, defaultPath) =>
    ipcRenderer.invoke("workspace:save", { content, suggestedName, defaultPath }),
  openWorkspace: () => ipcRenderer.invoke("workspace:open"),
  writeTextFile: (filePath, content) =>
    ipcRenderer.invoke("fs:write-text", { filePath, content }),
  readTextFile: (filePath) => ipcRenderer.invoke("fs:read-text", { filePath }),
  // v0.6.0b: read arbitrary file as base64 (zip bundles dropped onto the app)
  readBinaryFile: (filePath) => ipcRenderer.invoke("fs:read-binary", { filePath }),

  // v0.5.1: detailed file info (existence, created/modified dates)
  statFile: (filePath) => ipcRenderer.invoke("fs:stat-info", filePath),

  // ---- Attachments ----
  pickFile: (opts) => ipcRenderer.invoke("dialog:pick-file", opts || {}),
  // v0.5.7: folder picker for attachments (folders open via explorer.exe)
  pickDirectory: (opts) => ipcRenderer.invoke("dialog:pick-directory", opts || {}),
  // v0.6.1: save dialog for CSV table export (UTF-8 + BOM written by main)
  saveCsv: (content, suggestedName, defaultDir) =>
    ipcRenderer.invoke("dialog:save-csv", { content, suggestedName, defaultDir }),
  openExternal: (filePath) => ipcRenderer.invoke("shell:open-path", filePath),
  revealInFolder: (filePath) => ipcRenderer.invoke("shell:reveal-in-folder", filePath),
  fileExists: (filePath) => ipcRenderer.invoke("fs:exists", filePath),
  // v0.5.7: distinguish files from folders (folders open in Explorer)
  pathInfo: (filePath) => ipcRenderer.invoke("fs:path-info", filePath),

  // v0.5.11: OS icon (data-url) of the application associated with the file
  // type — shown in attachment rows so the user sees what will open the file
  fileIcon: (filePath) => ipcRenderer.invoke("fs:file-icon", filePath),

  // ---- v0.5.2: deeplinks (custom URL protocols) ----
  // Check whether the OS knows the protocol (registry on Windows)
  checkProtocol: (scheme) => ipcRenderer.invoke("deeplink:check-protocol", scheme),
  // Open a deeplink either via the OS or via a configured executable
  openDeeplink: (payload) => ipcRenderer.invoke("deeplink:open", payload || {}),

  // Resolve the real absolute path of a File object dropped from Explorer
  pathForFile: (file) => {
    try {
      const p = webUtils.getPathForFile(file);
      return p || null;
    } catch (err) {
      try {
        return file.path || null; // fallback for older Electron
      } catch (e2) {
        return null;
      }
    }
  },

  // ---- Menu events from main process ----
  onMenuAction: (callback) => {
    ipcRenderer.on("vp:menu", (_event, action) => callback(action));
  },

  // ---- v0.5.1: application close confirmation (unsaved changes) ----
  onAppCloseRequest: (callback) => {
    ipcRenderer.on("vp:app-close-requested", () => callback());
  },
  confirmQuit: () => ipcRenderer.send("vp:app-quit-confirm"),
  cancelQuit: () => ipcRenderer.send("vp:app-quit-cancel"),

  // ---- v0.5.2: return keyboard focus to the page after native dialogs ----
  refocusWindow: () => ipcRenderer.send("vp:refocus-window"),

  // ---- v0.5.4: launch items (vplanner:// deeplinks and file paths) ----
  onLaunchItem: (callback) => {
    ipcRenderer.on("vp:launch-item", (_event, item) => callback(item));
  },
  consumeLaunchItems: () => ipcRenderer.invoke("launch:consume"),

  // ---- v0.5.4: check whether a file is writable (read-only flag) ----
  checkWritable: (filePath) => ipcRenderer.invoke("fs:check-writable", filePath),
});
