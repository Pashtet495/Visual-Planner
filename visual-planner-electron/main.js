// ============================================================
// Visual Planner - Electron main process
// ============================================================
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, Menu } = require("electron");
const { spawn, execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const { Readable } = require("stream");

// ---------- Custom protocol for viewing attachments inside the app ----------
// The renderer loads files through  vpfile://local/?path=<encoded absolute path>
protocol.registerSchemesAsPrivileged([
  {
    scheme: "vpfile",
    privileges: {
      standard: false,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
]);

// ---------- MIME types viewable inside Chromium ----------
const MIME_MAP = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/plain",
  ".csv": "text/plain",
  ".json": "application/json",
  ".xml": "text/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".opus": "audio/ogg",
};

let mainWindow = null;

// ============================================================
// v0.5.4: own deeplink protocol (vplanner://) and file associations.
// URL format:
//   vplanner://open?file=<encoded abs path>&block=<node id>[&asm=<encoded assembly path>]
// Also handles launching with a .gmem / .gmemas file path argument
// (double-click in Explorer after the file association is registered).
// ============================================================
const DEEPLINK_SCHEME = "vplanner";
const WORKSPACE_EXTS = [".gmem", ".gmemas", ".json"];

// Launch items collected before the renderer was ready
const pendingLaunchItems = [];

function collectLaunchItem(value) {
  if (!value || typeof value !== "string") return;
  const v = value.trim().replace(/^"|"$/g, "");
  if (!v) return;
  if (/^vplanner:\/\//i.test(v)) {
    pendingLaunchItems.push({ type: "url", url: v });
  } else {
    const ext = path.extname(v).toLowerCase();
    if (WORKSPACE_EXTS.includes(ext) && fs.existsSync(v)) {
      pendingLaunchItems.push({ type: "file", path: v });
    }
  }
}

function dispatchLaunchQueue() {
  if (!mainWindow || mainWindow.isDestroyed() || pendingLaunchItems.length === 0) return;
  const items = pendingLaunchItems.splice(0, pendingLaunchItems.length);
  items.forEach((item) => mainWindow.webContents.send("vp:launch-item", item));
}

function handleLaunchArgs(argv) {
  if (!Array.isArray(argv)) return;
  argv.slice(1).forEach((arg) => collectLaunchItem(arg));
  // Give the renderer a moment to finish initialization
  setTimeout(dispatchLaunchQueue, 3000);
}

// Register vplanner:// protocol and (on Windows) file associations.
// Called on every start - idempotent and cheap.
function registerProtocolAndAssociations() {
  try {
    if (!app.isDefaultProtocolClient(DEEPLINK_SCHEME)) {
      app.setAsDefaultProtocolClient(DEEPLINK_SCHEME);
    }
  } catch (e) {
    console.warn("setAsDefaultProtocolClient failed:", e);
  }
  if (process.platform === "win32") {
    // File associations via HKCU registry (no admin rights needed)
    const exe = process.execPath;
    const assoc = [
      [".gmem", "VisualPlanner.Detail", "Visual Planner - Schema (graph memory)"],
      [".gmemas", "VisualPlanner.Assembly", "Visual Planner - Assembly (graph memory)"],
    ];
    assoc.forEach(([ext, cls, desc]) => {
      const cmds = [
        ["reg", "add", "HKCU\\Software\\Classes\\" + ext, "/ve", "/d", cls, "/f"],
        ["reg", "add", "HKCU\\Software\\Classes\\" + cls, "/ve", "/d", desc, "/f"],
        ["reg", "add", "HKCU\\Software\\Classes\\" + cls + "\\DefaultIcon", "/ve", "/d", exe + ",0", "/f"],
        ["reg", "add", "HKCU\\Software\\Classes\\" + cls + "\\shell\\open\\command", "/ve", "/d", '"' + exe + '" "%1"', "/f"],
      ];
      cmds.forEach((cmd) => {
        try {
          execFile(cmd[0], cmd.slice(1), { windowsHide: true }, () => {});
        } catch (e) {
          /* registry not accessible - skip */
        }
      });
    });
  }
}

// v0.5.1: graceful quit with unsaved-changes check.
// The renderer decides whether it is safe to close; if it has unsaved
// workspaces it shows a warning first. forceQuit is set once the user
// confirms, or when the user insists on closing (second close attempt).
let forceQuit = false;
let closeCheckPending = false;

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 950,
    minWidth: 1150,
    minHeight: 640,
    show: false,
    title: "Visual Planner",
    autoHideMenuBar: true,
    backgroundColor: "#16213e",
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      plugins: true, // built-in PDF viewer
      spellcheck: false,
      webSecurity: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "app", "index.html"));

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    mainWindow.maximize();
  });

  // Keep our own title
  mainWindow.on("page-title-updated", (e) => e.preventDefault());

  // v0.5.1: intercept window close - let the renderer warn about
  // unsaved changes before the app actually quits.
  mainWindow.on("close", (e) => {
    if (forceQuit) return;
    if (closeCheckPending) {
      // Renderer did not answer (hang/crash) or the user pressed the
      // close button again - close without further questions.
      forceQuit = true;
      return;
    }
    closeCheckPending = true;
    e.preventDefault();
    mainWindow.webContents.send("vp:app-close-requested");
    // Safety timeout: re-enable the check after a while
    setTimeout(() => {
      closeCheckPending = false;
    }, 5000);
  });

  // Open external links in the system browser, never spawn child windows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// ---------- Application menu (no Ctrl+S/Ctrl+Shift+S accelerators:
// the renderer already handles them) ----------
function buildMenu() {
  const template = [
    {
      label: "File",
      submenu: [
        {
          label: "Open Workspace...",
          accelerator: "CmdOrCtrl+O",
          click: () => sendToWindow("vp:menu", "open-workspace"),
        },
        { type: "separator" },
        {
          label: "Save Workspace",
          click: () => sendToWindow("vp:menu", "save-workspace"),
        },
        {
          label: "Save Workspace As...",
          click: () => sendToWindow("vp:menu", "save-workspace-as"),
        },
        { type: "separator" },
        { role: "quit", label: "Exit" },
      ],
    },
    { role: "editMenu", label: "Edit" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools", accelerator: "F12" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ============================================================
// IPC handlers
// ============================================================

// v0.5.4: save dialog filters depend on the workspace kind
// (assembly -> *.gmemas, detail -> *.gmem). The extension of the
// suggested name decides which filter is put first.
function buildSaveFilters(suggestedName) {
  const isAssembly = /\.gmemas$/i.test(String(suggestedName || ""));
  return [
    {
      name: isAssembly
        ? "Visual Planner - assembly (*.gmemas)"
        : "Visual Planner - schema (*.gmem)",
      extensions: [isAssembly ? "gmemas" : "gmem"],
    },
    {
      name: isAssembly
        ? "Visual Planner - schema (*.gmem)"
        : "Visual Planner - assembly (*.gmemas)",
      extensions: [isAssembly ? "gmem" : "gmemas"],
    },
    { name: "Visual Planner workspace (*.json)", extensions: ["json"] },
  ];
}

// Save workspace to a chosen file
// v0.6.0b: content may be { text, encoding: "base64" } (zip bundle) or a plain string
ipcMain.handle("workspace:save", async (event, payload) => {
  const { content, suggestedName, defaultPath } = payload || {};
  const win = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: "Save workspace",
    defaultPath: defaultPath || suggestedName || "workspace.json",
    filters: buildSaveFilters(suggestedName),
  };
  if (win) {
    var result = await dialog.showSaveDialog(win, options);
  } else {
    var result = await dialog.showSaveDialog(options);
  }
  if (result.canceled || !result.filePath) {
    return { ok: false, canceled: true };
  }
  try {
    const isB64 = content && typeof content === "object" && content.encoding === "base64";
    if (isB64) {
      await fsp.writeFile(result.filePath, Buffer.from(content.text || "", "base64"));
    } else {
      await fsp.writeFile(result.filePath, content, "utf8");
    }
    return {
      ok: true,
      canceled: false,
      path: result.filePath,
      name: path.basename(result.filePath),
    };
  } catch (err) {
    return { ok: false, canceled: false, error: err.message };
  }
});

// Open workspace from a chosen file
ipcMain.handle("workspace:open", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: "Open workspace",
    properties: ["openFile"],
    filters: [
      { name: "Visual Planner - schema (*.gmem)", extensions: ["gmem"] },
      { name: "Visual Planner - assembly (*.gmemas)", extensions: ["gmemas"] },
      { name: "Visual Planner workspace (*.json)", extensions: ["json"] },
      { name: "All files (*.*)", extensions: ["*"] },
    ],
  };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, canceled: true };
  }
  const filePath = result.filePaths[0];
  try {
    // v0.6.0b: save files are zip bundles - detect by magic bytes and return
    // base64 payload so the renderer can unpack; plain JSON stays utf8 text.
    const buf = await fsp.readFile(filePath);
    const isZip = buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
    if (isZip) {
      return {
        ok: true,
        canceled: false,
        content: buf.toString("base64"),
        encoding: "base64",
        path: filePath,
        name: path.basename(filePath),
      };
    }
    return {
      ok: true,
      canceled: false,
      content: buf.toString("utf8"),
      path: filePath,
      name: path.basename(filePath),
    };
  } catch (err) {
    return { ok: false, canceled: false, error: err.message };
  }
});

// v0.6.0b: read arbitrary file as base64 (for zip bundles dropped onto the app)
ipcMain.handle("fs:read-binary", async (event, { filePath }) => {
  try {
    const buf = await fsp.readFile(filePath);
    return { ok: true, content: buf.toString("base64"), name: path.basename(filePath) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// v0.5.4: check whether a file is writable (read-only flag on Windows)
ipcMain.handle("fs:check-writable", async (event, filePath) => {
  try {
    await fsp.access(filePath, fs.constants.W_OK);
    return { ok: true, writable: true };
  } catch (err) {
    return { ok: true, writable: false, error: err.message };
  }
});

// v0.5.4: launch queue - items collected before the renderer was ready
// (deeplink vplanner:// or a workspace file path passed on the command line)
ipcMain.handle("launch:consume", async () => {
  const items = pendingLaunchItems.splice(0, pendingLaunchItems.length);
  return items;
});

// Direct write (used for repeated "Save" to an already known path)
// v0.6.0b: content may be { text, encoding: "base64" } (zip bundle) or a plain string
ipcMain.handle("fs:write-text", async (event, { filePath, content }) => {
  try {
    const isB64 = content && typeof content === "object" && content.encoding === "base64";
    if (isB64) {
      await fsp.writeFile(filePath, Buffer.from(content.text || "", "base64"));
    } else {
      await fsp.writeFile(filePath, content, "utf8");
    }
    return { ok: true, name: path.basename(filePath) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Read a text file (used when a JSON workspace is dropped onto the app)
// v0.6.0b: zip bundles (.gmem/.gmemas) return base64 + isZip flag
ipcMain.handle("fs:read-text", async (event, { filePath }) => {
  try {
    const buf = await fsp.readFile(filePath);
    const isZip = buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
    if (isZip) {
      return { ok: true, content: buf.toString("base64"), encoding: "base64", isZip: true, name: path.basename(filePath) };
    }
    return { ok: true, content: buf.toString("utf8"), name: path.basename(filePath) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// File picker for attachments
ipcMain.handle("dialog:pick-file", async (event, { title } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: title || "Select attachment file",
    properties: ["openFile"],
  };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, canceled: true };
  }
  return {
    ok: true,
    canceled: false,
    path: result.filePaths[0],
    name: path.basename(result.filePaths[0]),
  };
});

// Open file with the system default application (same as double-click in Explorer)
// v0.5.7: folders are allowed too — shell.openPath opens them in Explorer
ipcMain.handle("shell:open-path", async (event, filePath) => {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() && !stat.isDirectory()) {
      return { ok: false, error: "Path is not a file or folder" };
    }
  } catch (err) {
    return { ok: false, error: "File not found" };
  }
  const error = await shell.openPath(filePath);
  if (error) return { ok: false, error };
  return { ok: true };
});

// v0.5.7: path info (file vs folder) for attachment opening logic
ipcMain.handle("fs:path-info", async (event, filePath) => {
  try {
    const stat = await fsp.stat(filePath);
    return {
      ok: true,
      exists: true,
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      size: stat.size,
    };
  } catch (err) {
    return { ok: true, exists: false, isFile: false, isDirectory: false };
  }
});

// v0.5.7: folder picker for attachments (folders open via explorer.exe)
ipcMain.handle("dialog:pick-directory", async (event, { title } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: title || "Select attachment folder",
    properties: ["openDirectory"],
  };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, canceled: true };
  }
  return {
    ok: true,
    canceled: false,
    path: result.filePaths[0],
    name: path.basename(result.filePaths[0]),
  };
});

// ============================================================
// v0.6.1: экспорт таблицы CSV — диалог сохранения с папкой по
// умолчанию (папка файла схемы либо «Документы» пользователя).
// Файл пишется в UTF-8 с BOM, чтобы Excel корректно открывал кириллицу.
// ============================================================
ipcMain.handle("dialog:save-csv", async (event, { content, suggestedName, defaultDir } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  let dir = defaultDir;
  if (!dir || typeof dir !== "string") {
    try { dir = app.getPath("documents"); } catch (e) { dir = app.getPath("home"); }
  }
  const safeName = String(suggestedName || "export.csv").replace(/[\\/:*?"<>|]/g, "_");
  const options = {
    title: "Экспорт таблицы (CSV)",
    defaultPath: path.join(dir, safeName),
    filters: [
      { name: "CSV таблица (*.csv)", extensions: ["csv"] },
      { name: "All files (*.*)", extensions: ["*"] },
    ],
  };
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) {
    return { ok: false, canceled: true };
  }
  try {
    await fsp.writeFile(result.filePath, "\uFEFF" + String(content || ""), "utf8");
    return {
      ok: true,
      canceled: false,
      path: result.filePath,
      name: path.basename(result.filePath),
    };
  } catch (err) {
    return { ok: false, canceled: false, error: err.message };
  }
});

// Show the file in Windows Explorer
ipcMain.handle("shell:reveal-in-folder", async (event, filePath) => {
  try {
    shell.showItemInFolder(filePath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Check that a file exists
ipcMain.handle("fs:exists", async (event, filePath) => {
  try {
    const stat = await fsp.stat(filePath);
    return { ok: true, exists: stat.isFile(), size: stat.size };
  } catch (err) {
    return { ok: true, exists: false, size: 0 };
  }
});

// v0.5.1: detailed file info for the recent-files table
// (name, path, creation date, modification date)
ipcMain.handle("fs:stat-info", async (event, filePath) => {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      return { ok: true, exists: false };
    }
    return {
      ok: true,
      exists: true,
      size: stat.size,
      created: stat.birthtime ? stat.birthtime.toISOString() : null,
      modified: stat.mtime ? stat.mtime.toISOString() : null,
    };
  } catch (err) {
    return { ok: true, exists: false };
  }
});

// v0.5.11: OS icon of the application associated with the file type of an
// attachment (Electron app.getFileIcon). The returned PNG data-url shows in
// the attachment rows which application will open the file on double-click.
ipcMain.handle("fs:file-icon", async (event, filePath) => {
  try {
    if (!filePath || typeof filePath !== "string") {
      return { ok: false };
    }
    // "small" (16x16) fits the compact attachment rows
    const icon = await app.getFileIcon(filePath, { size: "small" });
    if (!icon || icon.isEmpty()) return { ok: false };
    return { ok: true, dataUrl: icon.toDataURL() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// v0.5.1: renderer confirms (or cancels) quitting after the
// unsaved-changes warning
ipcMain.on("vp:app-quit-confirm", () => {
  forceQuit = true;
  closeCheckPending = false;
  app.quit();
});
ipcMain.on("vp:app-quit-cancel", () => {
  closeCheckPending = false;
  // v0.5.2: return keyboard focus to the page after the close warning
  focusMainWindow();
});

// v0.5.2: after native confirm()/alert() dialogs Chromium sometimes does not
// return keyboard focus to the page (inputs stop accepting text).
// The renderer asks us to refocus explicitly after closing such dialogs.
function focusMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.focus();
  }
}
ipcMain.on("vp:refocus-window", () => {
  focusMainWindow();
});

// ============================================================
// v0.5.2: persistent key-value storage on disk.
// Replaces the old browser localStorage completely: app preferences,
// recent files, AI settings and chat history now live in a JSON file
// inside the Electron userData directory. Scheme data itself is never
// stored here - it lives only in the workspace files on disk.
// ============================================================
let kvData = null;

function getKvFile() {
  return path.join(app.getPath("userData"), "visual-planner-storage.json");
}

function kvLoad() {
  if (kvData) return kvData;
  try {
    kvData = JSON.parse(fs.readFileSync(getKvFile(), "utf8"));
  } catch (err) {
    kvData = {};
  }
  if (!kvData || typeof kvData !== "object" || Array.isArray(kvData)) {
    kvData = {};
  }
  return kvData;
}

function kvSave() {
  try {
    fs.mkdirSync(path.dirname(getKvFile()), { recursive: true });
    fs.writeFileSync(getKvFile(), JSON.stringify(kvData, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to write storage file:", err.message);
  }
}

ipcMain.on("kv:get-sync", (event, key) => {
  const data = kvLoad();
  event.returnValue = Object.prototype.hasOwnProperty.call(data, key)
    ? data[key]
    : null;
});

ipcMain.on("kv:set-sync", (event, payload) => {
  const { key, value } = payload || {};
  if (typeof key !== "string") {
    event.returnValue = false;
    return;
  }
  kvLoad()[key] = value == null ? null : String(value);
  kvSave();
  event.returnValue = true;
});

ipcMain.on("kv:remove-sync", (event, key) => {
  delete kvLoad()[key];
  kvSave();
  event.returnValue = true;
});

// ============================================================
// v0.5.2: deeplinks (custom protocols, e.g. obsidian://, jira://)
// ============================================================

// Check whether a URL protocol is registered in the OS, so that
// shell.openExternal can handle it without extra configuration.
ipcMain.handle("deeplink:check-protocol", async (event, scheme) => {
  const s = String(scheme || "").trim().toLowerCase();
  if (!s || !/^[a-z][a-z0-9+.-]*$/.test(s)) {
    return { ok: false, registered: false, checked: false, error: "Invalid scheme" };
  }
  try {
    if (process.platform === "win32") {
      // URL protocols live in HKCU\Software\Classes and/or HKEY_CLASSES_ROOT
      const keys = [
        ["reg", "query", "HKCU\\Software\\Classes\\" + s, "/ve"],
        ["reg", "query", "HKCR\\" + s, "/ve"],
      ];
      for (const cmd of keys) {
        const found = await new Promise((resolve) => {
          execFile(cmd[0], cmd.slice(1), { timeout: 4000 }, (err, stdout) => {
            if (!err && stdout && !/unable to find/i.test(stdout)) resolve(true);
            else resolve(false);
          });
        });
        if (found) return { ok: true, registered: true, checked: true };
      }
      return { ok: true, registered: false, checked: true };
    }
    if (process.platform === "linux") {
      const found = await new Promise((resolve) => {
        execFile("xdg-mime", ["query", "default", "x-scheme-handler/" + s],
          { timeout: 4000 }, (err, stdout) => {
            resolve(!err && stdout && String(stdout).trim().length > 0);
          });
      });
      return { ok: true, registered: found, checked: true };
    }
    // macOS and others: no cheap reliable check - report "unknown"
    return { ok: true, registered: false, checked: false };
  } catch (err) {
    return { ok: false, registered: false, checked: false, error: err.message };
  }
});

// Split an argument template ("{url}" by default) into argv parts,
// honoring quoted segments and substituting {url} with the actual link.
function parseDeeplinkArgsTemplate(tpl, url) {
  const s = String(tpl == null ? "{url}" : tpl).trim();
  if (!s) return [url];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const raw = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3];
    out.push(raw.replace(/\{url\}/g, url));
  }
  // Guarantee that the link is passed even if the user removed {url}
  if (!/\{url\}/.test(s)) out.push(url);
  return out;
}

// Open a deeplink: either through the configured executable
// (for protocols not registered in Windows) or through the OS.
ipcMain.handle("deeplink:open", async (event, payload) => {
  const { url, exe, args } = payload || {};
  if (!url || typeof url !== "string") {
    return { ok: false, error: "Empty deeplink" };
  }
  if (exe) {
    try {
      await fsp.access(exe);
    } catch (err) {
      return { ok: false, error: "Executable not found: " + exe };
    }
    try {
      const argv = parseDeeplinkArgsTemplate(args, url);
      const child = spawn(exe, argv, { detached: true, stdio: "ignore" });
      child.on("error", () => { /* already reported via spawn result */ });
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (err) {
    // Windows: protocol not registered -> shell.openExternal rejects
    return { ok: false, error: err.message || String(err) };
  }
});

// ============================================================
// vpfile:// protocol - serves local files for the internal viewer
// ============================================================
function registerAttachmentProtocol() {
  protocol.handle("vpfile", async (request) => {
    try {
      const u = new URL(request.url);
      const filePath = u.searchParams.get("path");
      if (!filePath) {
        return new Response("Bad request: missing path", { status: 400 });
      }
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch (err) {
        return new Response("File not found", { status: 404 });
      }
      if (!stat.isFile()) {
        return new Response("Not a file", { status: 404 });
      }
      const mime = MIME_MAP[path.extname(filePath).toLowerCase()] || "application/octet-stream";
      const rangeHeader = request.headers.get("range");
      if (rangeHeader) {
        const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
        let start = m && m[1] ? parseInt(m[1], 10) : 0;
        let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
        if (isNaN(start) || start < 0) start = 0;
        if (isNaN(end) || end >= stat.size) end = stat.size - 1;
        if (start > end) start = 0;
        const stream = fs.createReadStream(filePath, { start, end });
        return new Response(Readable.toWeb(stream), {
          status: 206,
          headers: {
            "Content-Type": mime,
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            "Cache-Control": "no-store",
          },
        });
      }
      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream), {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Content-Length": String(stat.size),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return new Response("Error: " + err.message, { status: 500 });
    }
  });
}

// ============================================================
// App lifecycle
// ============================================================
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // v0.5.4: second instance launched with a deeplink or a file path -
  // forward everything to the first instance window.
  app.on("second-instance", (event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    handleLaunchArgs(argv);
    setTimeout(dispatchLaunchQueue, 500);
  });

  // v0.5.4: macOS deeplink activation
  app.on("open-url", (event, url) => {
    event.preventDefault();
    collectLaunchItem(url);
    setTimeout(dispatchLaunchQueue, 500);
  });

  app.whenReady().then(() => {
    registerAttachmentProtocol();
    registerProtocolAndAssociations(); // v0.5.4: vplanner:// + file associations
    handleLaunchArgs(process.argv); // v0.5.4: file/deeplink passed on launch
    buildMenu();
    createWindow();
    setTimeout(dispatchLaunchQueue, 4000); // v0.5.4: after renderer is ready

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    app.quit();
  });
}
