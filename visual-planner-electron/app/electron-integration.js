// ============================================================
// Visual Planner - Electron native integration (v0.5.1)
// Replaces the browser "crutches" (File System Access API,
// Blob downloads, hidden <input type="file">) with normal
// desktop file dialogs and direct disk access via the main process.
//
// v0.5.1 (enterprise data mode):
//  - workspaces are never auto-restored: a startup dialog offers
//    recent files (table), "open file..." and "create empty field";
//  - a list of recently opened files is kept in the on-disk storage
//    (lightweight MRU pointers only - scheme data lives on disk);
//  - on application close unsaved changes are detected and the user
//    is warned before quitting.
// v0.5.2:
//  - browser localStorage is no longer used at all: all app data
//    (preferences, recent files, AI settings, chat history) lives in
//    the on-disk key-value store (vpStorage -> userData JSON file);
//  - after native confirm()/alert() dialogs keyboard focus is
//    explicitly returned to the application window.
// ============================================================
(function () {
  "use strict";

  const native = window.vpNative || null;

  // ---------- Helpers ----------
  function basename(p) {
    if (!p) return "";
    const parts = String(p).split(/[\\/]/);
    return parts[parts.length - 1] || p;
  }

  function sanitizeWsName(name) {
    return String(name || "workspace")
      .replace(/[^\wа-яА-ЯёЁ\s_-]/g, "")
      .trim() || "workspace";
  }

  // ============================================================
  // v0.5.2: focus fix for native dialogs.
  // After a native confirm()/alert() Chromium sometimes does not return
  // keyboard focus to the page (inputs stop accepting text until the
  // window is clicked). We explicitly refocus the window/webContents
  // through the main process after every native dialog closes.
  // ============================================================
  (function fixNativeDialogFocus() {
    try {
      const origConfirm = window.confirm.bind(window);
      window.confirm = function (msg) {
        const res = origConfirm(msg);
        if (native && typeof native.refocusWindow === "function") {
          native.refocusWindow();
        }
        return res;
      };
      const origAlert = window.alert.bind(window);
      window.alert = function (msg) {
        const res = origAlert(msg);
        if (native && typeof native.refocusWindow === "function") {
          native.refocusWindow();
        }
        return res;
      };
    } catch (e) { /* ignore */ }
  })();

  // ============================================================
  // v0.5.1: Recent files registry (on-disk storage via vpStorage).
  // A lightweight "most recently used" list only. Scheme data itself
  // is NEVER stored here - it lives in the workspace files on disk.
  // ============================================================
  const RECENT_FILES_KEY = "planner_recent_files";
  const RECENT_FILES_MAX = 15;

  function getRecentFiles() {
    try {
      const raw = window.vpStorage.get(RECENT_FILES_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function setRecentFiles(list) {
    try {
      window.vpStorage.set(RECENT_FILES_KEY, JSON.stringify(list));
    } catch (e) { /* storage unavailable - ignore */ }
  }

  function addRecentFile(filePath, name) {
    if (!filePath) return;
    const list = getRecentFiles().filter((f) => f.path !== filePath);
    list.unshift({
      path: filePath,
      name: name || basename(filePath),
      addedAt: new Date().toISOString(),
    });
    if (list.length > RECENT_FILES_MAX) list.length = RECENT_FILES_MAX;
    setRecentFiles(list);
  }

  function removeRecentFile(filePath) {
    setRecentFiles(getRecentFiles().filter((f) => f.path !== filePath));
  }

  // Exposed for future UI (e.g. File > Recent submenu) and diagnostics
  window.vpRecentFiles = {
    get: getRecentFiles,
    add: addRecentFile,
    remove: removeRecentFile,
  };

  // ============================================================
  // v0.5.1: Startup dialog
  // ============================================================
  let startupPlaceholderWsId = null;

  // v0.6.4: путь файла, выбранного кликом в таблице недавних — активирует
  // общую кнопку «Открыть» внизу окна (кнопка в строке больше не нужна —
  // она раздвигала таблицу)
  let startupSelectedPath = null;

  function updateStartupOpenSelectedBtn() {
    const btn = document.getElementById("startup-btn-open-selected");
    if (btn) btn.disabled = !startupSelectedPath;
  }

  function formatDateIso(iso) {
    if (!iso) return "—";
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return "—";
      return (
        d.toLocaleDateString(dateLocale(), {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
        }) +
        " " +
        d.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" })
      );
    } catch (e) {
      return "—";
    }
  }

  // At app start init() creates one empty in-memory workspace so that the
  // UI renders correctly. Remember it: once a real file is opened the
  // placeholder is silently removed.
  function findEmptyPlaceholderWsId() {
    if (typeof state === "undefined" || !state.workspaces) return null;
    if (state.workspaces.length !== 1) return null;
    const w = state.workspaces[0];
    if (
      !w.unsaved &&
      w.nodes.length === 0 &&
      w.edges.length === 0 &&
      w.subgraphs.length === 0
    ) {
      return w.wsId;
    }
    return null;
  }

  function dropStartupPlaceholder() {
    if (!startupPlaceholderWsId) return;
    const id = startupPlaceholderWsId;
    startupPlaceholderWsId = null;
    if (typeof state === "undefined" || state.workspaces.length <= 1) return;
    const idx = state.workspaces.findIndex((w) => w.wsId === id);
    if (idx < 0) return;
    const w = state.workspaces[idx];
    if (w.unsaved || w.nodes.length || w.edges.length || w.subgraphs.length)
      return;
    state.workspaces.splice(idx, 1);
    if (state.activeWsIndex >= idx) {
      state.activeWsIndex = Math.max(0, state.activeWsIndex - 1);
    }
    if (typeof renderTabs === "function") renderTabs();
  }

  async function renderRecentTable() {
    const tbody = document.getElementById("startup-recent-body");
    const emptyMsg = document.getElementById("startup-recent-empty");
    if (!tbody) return;
    const list = getRecentFiles();
    tbody.innerHTML = "";
    // v0.6.4: перестройка таблицы сбрасывает выбор строки и кнопку «Открыть»
    startupSelectedPath = null;
    updateStartupOpenSelectedBtn();
    if (!list.length) {
      if (emptyMsg) emptyMsg.style.display = "";
      return;
    }
    if (emptyMsg) emptyMsg.style.display = "none";

    for (const entry of list) {
      const tr = document.createElement("tr");
      tr.className = "startup-row";
      tr.dataset.path = entry.path;

      // Ask the main process for fresh file stats (dates, existence)
      let created = null;
      let modified = null;
      let exists = true;
      if (native && typeof native.statFile === "function") {
        try {
          const st = await native.statFile(entry.path);
          if (!st || !st.exists) {
            exists = false;
          } else {
            created = st.created;
            modified = st.modified;
          }
        } catch (e) {
          exists = false;
        }
      }
      if (!exists) tr.classList.add("row-missing");

      const tdName = document.createElement("td");
      tdName.className = "row-name";
      tdName.textContent = entry.name || basename(entry.path);
      if (!exists) {
        const miss = document.createElement("span");
        miss.className = "row-missing-note";
        miss.textContent = "файл не найден";
        tdName.appendChild(miss);
      }

      const tdPath = document.createElement("td");
      tdPath.className = "row-path";
      tdPath.textContent = entry.path;
      tdPath.title = entry.path;

      const tdCreated = document.createElement("td");
      tdCreated.className = "row-date";
      tdCreated.textContent = exists ? formatDateIso(created) : "—";

      const tdModified = document.createElement("td");
      tdModified.className = "row-date";
      tdModified.textContent = exists ? formatDateIso(modified) : "—";

      const tdRemove = document.createElement("td");
      tdRemove.className = "row-actions";
      // v0.6.4: кнопка «Открыть» перенесена в низ окна (общая для выбранной
      // строки) — строка больше не добавляет столбец с кнопкой
      const removeBtn = document.createElement("button");
      removeBtn.className = "startup-remove-btn";
      removeBtn.textContent = "✕";
      removeBtn.title = "Убрать из списка недавних";
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeRecentFile(entry.path);
        renderRecentTable();
      });
      tdRemove.appendChild(removeBtn);

      tr.appendChild(tdName);
      tr.appendChild(tdPath);
      tr.appendChild(tdCreated);
      tr.appendChild(tdModified);
      tr.appendChild(tdRemove);

      tr.addEventListener("click", () => {
        const selected = tr.classList.contains("row-selected");
        tbody
          .querySelectorAll("tr.startup-row")
          .forEach((r) => {
            r.classList.remove("row-selected");
          });
        // v0.6.4: выделение строки активирует общую кнопку «Открыть» внизу
        startupSelectedPath = null;
        updateStartupOpenSelectedBtn();
        if (!selected) {
          tr.classList.add("row-selected");
          startupSelectedPath = entry.path;
          updateStartupOpenSelectedBtn();
        }
      });
      tr.addEventListener("dblclick", () => openRecentEntry(entry));

      tbody.appendChild(tr);
    }
  }

  function showStartupDialog() {
    const overlay = document.getElementById("startup-overlay");
    if (!overlay) return;
    startupPlaceholderWsId = findEmptyPlaceholderWsId();
    renderRecentTable();
    overlay.classList.add("active");
    // v0.5.7: Escape closes the dialog (equivalent to "Создать пустое поле"
    // — leaves the current workspace as is). Important when the dialog is
    // reopened mid-session via the toolbar "Открыть" button.
    if (!startupEscHandler) {
      startupEscHandler = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          hideStartupDialog();
        }
      };
      document.addEventListener("keydown", startupEscHandler, true);
    }
  }

  let startupEscHandler = null;

  function hideStartupDialog() {
    const overlay = document.getElementById("startup-overlay");
    if (overlay) overlay.classList.remove("active");
    startupPlaceholderWsId = null;
    if (startupEscHandler) {
      document.removeEventListener("keydown", startupEscHandler, true);
      startupEscHandler = null;
    }
  }

  // Common flow for opening a workspace JSON that is already read from disk
  // (used by the recent-files list and by the file picker dialog).
  // v0.6.0b: файл может быть zip-архивом сохранения (scheme.json + vectors.db)
  async function openWorkspaceFile(filePath, fileName, content) {
    let data;
    let vectorsDb = null;
    try {
      if (window.VPFileFormat && window.VPFileFormat.isZipBase64(content)) {
        const bundle = await window.VPFileFormat.parseBundleBase64(content);
        data = bundle.scheme;
        vectorsDb = bundle.vectorsDb;
      } else {
        data = JSON.parse(content);
      }
    } catch (err) {
      if (typeof showToast === "function")
        showToast("Ошибка чтения файла: " + err.message);
      return false;
    }
    if (!data || (!data.nodes && data.kind !== "assembly")) {
      if (typeof showToast === "function")
        showToast("Неверный формат JSON: нет nodes");
      return false;
    }
    const wsName = (fileName || basename(filePath)).replace(/\.(gmem|gmemas|json)$/i, "");
    importWorkspaceData(data, wsName);
    const newWs = state.workspaces[state.activeWsIndex];
    if (newWs) {
      workspaceFilePaths[newWs.wsId] = filePath;
      workspaceFileHandles[newWs.wsId] = { name: basename(filePath), path: filePath };
      // v0.6.0b: загрузить вектора из vectors.db в кэш workspace
      if (vectorsDb && window.VPFileFormat) {
        window.VPFileFormat.attachVectorsToWorkspace(newWs, vectorsDb);
      }
    }
    renderTabs();
    addRecentFile(filePath, basename(filePath));
    dropStartupPlaceholder();
    hideStartupDialog();
    if (typeof showToast === "function")
      showToast("Открыто: " + basename(filePath));
    return true;
  }

  async function openRecentEntry(entry) {
    if (!native || !entry || !entry.path) return;
    // Safety guard (normally the startup workspace is clean)
    if (typeof state !== "undefined") {
      const w = state.workspaces[state.activeWsIndex];
      if (w && w.unsaved) {
        const msg =
          `"${w.name}" имеет несохранённые изменения. Открыть файл, не сохраняя их?`;
        let ok = false;
        if (typeof window.vpCloseWarning === "function") {
          ok = await window.vpCloseWarning({
            text: msg,
            confirmText: "Открыть без сохранения",
          });
        } else {
          ok = confirm(msg);
        }
        if (!ok) {
          return;
        }
      }
    }
    const res = await native.readTextFile(entry.path);
    if (!res.ok) {
      if (typeof showToast === "function")
        showToast(
          "Не удалось открыть файл: " + (res.error || "ошибка чтения"),
        );
      removeRecentFile(entry.path);
      renderRecentTable();
      return;
    }
    await openWorkspaceFile(entry.path, res.name, res.content);
  }

  // Exposed for menu integration / diagnostics
  window.showStartupDialog = showStartupDialog;
  window.hideStartupDialog = hideStartupDialog;
  // v0.5.4: used by assembly frames to open *.gmem files in tabs
  window.openWorkspaceFile = openWorkspaceFile;

  if (!native) {
    console.warn("vpNative bridge not available - Electron integration disabled");
    return;
  }

  // ---------- Workspace file registry (wsId -> absolute path) ----------
  // Shared with attachments.js via window.vpWorkspacePaths.
  const workspaceFilePaths = (window.vpWorkspacePaths = window.vpWorkspacePaths || {});
  // Keep the original handle registry working: the tab bar shows a folder
  // icon based on workspaceFileHandles, so we put lightweight stubs there.
  // (It is a const object from app.js - its contents are mutable.)

  function markSaved(w) {
    w.unsaved = false;
    renderTabs();
    saveState();
  }

  // v0.6.4: название вкладки всегда совпадает с именем файла схемы
  // (раньше вкладка жила своей жизнью — наследие браузерных сохранений)
  function syncWorkspaceNameWithFile(w, filePath) {
    if (!w || !filePath) return;
    const base = basename(filePath).replace(/\.(gmem|gmemas|json)$/i, "");
    if (base && w.name !== base) w.name = base;
  }

  // ---------- Save workspace ----------
  // v0.6.0b: сохранение — zip-архив (scheme.json + vectors.db с векторами
  // содержимого блоков и ссылками на приложенные файлы). Старые JSON-файлы
  // продолжают открываться.
  window.saveWorkspaceToDisk = async function (forceSaveAs) {
    const w = ws();
    if (!w) return;
    let payload;
    let vectorNote = "";
    if (window.VPFileFormat && window.JSZip) {
      try {
        const bundle = await window.VPFileFormat.buildBundle(w);
        if (bundle.base64) {
          payload = { text: bundle.base64, encoding: "base64" };
        } else {
          payload = bundle.fallbackJson;
        }
        vectorNote = bundle.vectorInfo || "";
      } catch (e) {
        payload = getWorkspaceExportData(w);
      }
    } else {
      payload = getWorkspaceExportData(w);
    }
    const knownPath = workspaceFilePaths[w.wsId];

    // Repeated save into the same file - no dialog
    if (knownPath && !forceSaveAs) {
      const res = await native.writeTextFile(knownPath, payload);
      if (res.ok) {
        // v0.6.4: имя вкладки = имя файла схемы
        syncWorkspaceNameWithFile(w, knownPath);
        markSaved(w);
        addRecentFile(knownPath, res.name);
        showToast("Сохранено: " + res.name + (vectorNote ? " (" + vectorNote + ")" : ""));
      } else {
        showToast("Ошибка сохранения: " + res.error);
      }
      return;
    }

    const suggestedName =
      sanitizeWsName(w.name) + (w.kind === "assembly" ? ".gmemas" : ".gmem");
    const res = await native.saveWorkspace(payload, suggestedName, knownPath);
    if (res.canceled) return;
    if (res.ok) {
      workspaceFilePaths[w.wsId] = res.path;
      workspaceFileHandles[w.wsId] = { name: res.name, path: res.path };
      // v0.6.4: имя вкладки = имя файла схемы (в т.ч. после «Сохранить как»)
      syncWorkspaceNameWithFile(w, res.path);
      markSaved(w);
      addRecentFile(res.path, res.name);
      showToast("Сохранено: " + res.name + (vectorNote ? " (" + vectorNote + ")" : ""));
    } else {
      showToast("Ошибка сохранения: " + (res.error || "неизвестная ошибка"));
    }
  };

  // ---------- Open workspace ----------
  window.openWorkspaceFromDisk = async function () {
    const res = await native.openWorkspace();
    if (res.canceled || !res.ok) {
      if (!res.ok && !res.canceled && res.error) {
        showToast("Ошибка открытия: " + res.error);
      }
      return;
    }
    await openWorkspaceFile(res.path, res.name, res.content);
  };

  // ---------- Legacy "download" export routed to the native dialog ----------
  window.exportWorkspaceToFile = function () {
    return saveWorkspaceToDisk(true);
  };

  // ---------- "Save As" button becomes available ----------
  const btnSaveAs = document.getElementById("btn-save-as-ws");
  if (btnSaveAs) {
    btnSaveAs.style.display = "";
    btnSaveAs.onclick = () => saveWorkspaceToDisk(true);
  }

  // ---------- Application menu actions (Ctrl+O, File menu) ----------
  native.onMenuAction((action) => {
    if (action === "open-workspace") {
      openWorkspaceFromDisk();
    } else if (action === "save-workspace") {
      saveWorkspaceToDisk(false);
    } else if (action === "save-workspace-as") {
      saveWorkspaceToDisk(true);
    }
  });

  // ---------- Remember file path when a workspace JSON is dropped in ----------
  const _origImportWorkspaceData = window.importWorkspaceData;
  window.importWorkspaceData = function (data, name, sourcePath) {
    _origImportWorkspaceData(data, name);
    if (sourcePath) {
      const newWs = state.workspaces[state.activeWsIndex];
      if (newWs) {
        workspaceFilePaths[newWs.wsId] = sourcePath;
        workspaceFileHandles[newWs.wsId] = { name: basename(sourcePath), path: sourcePath };
        renderTabs();
      }
      addRecentFile(sourcePath, basename(sourcePath));
      // If the startup dialog is still open, close it: a file was opened
      const overlay = document.getElementById("startup-overlay");
      if (overlay && overlay.classList.contains("active")) {
        dropStartupPlaceholder();
        hideStartupDialog();
      }
    }
  };

  // ---------- v0.5.1: Startup dialog wiring ----------
  const btnCreate = document.getElementById("startup-btn-create");
  if (btnCreate) {
    btnCreate.onclick = () => hideStartupDialog();
  }
  // v0.6.4: «Открыть» внизу окна — открывает выбранную в таблице строку
  const btnOpenSelected = document.getElementById("startup-btn-open-selected");
  if (btnOpenSelected) {
    btnOpenSelected.onclick = () => {
      if (!startupSelectedPath) return;
      const entry = getRecentFiles().find((e2) => e2.path === startupSelectedPath);
      if (entry) openRecentEntry(entry);
    };
  }
  // v0.5.5: "Создать сборку" on the startup dialog
  const btnCreateAsm = document.getElementById("startup-btn-create-asm");
  if (btnCreateAsm) {
    btnCreateAsm.onclick = () => {
      if (typeof window.vpCreateAssembly === "function") {
        hideStartupDialog();
        window.vpCreateAssembly();
        if (typeof showToast === "function") showToast("Создана сборка");
      }
    };
  }
  const btnOpen = document.getElementById("startup-btn-open");
  if (btnOpen) {
    btnOpen.onclick = () => openWorkspaceFromDisk();
  }

  // ============================================================
  // v0.5.3: in-app close warning modal.
  // The native confirm() dialog steals keyboard focus and often never
  // returns it to the page (text inputs stop accepting typing after
  // the dialog is dismissed). Instead we render our own DOM modal
  // with the maximum z-index (above all other UI elements). On close
  // focus is restored to the previously active element, so typing
  // keeps working immediately.
  // ============================================================
  window.vpCloseWarning = function (opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      const overlay = document.getElementById("closewarn-overlay");
      const titleEl = document.getElementById("closewarn-title");
      const textEl = document.getElementById("closewarn-text");
      const btnQuit = document.getElementById("closewarn-quit");
      const btnCancel = document.getElementById("closewarn-cancel");
      if (!overlay || !titleEl || !textEl || !btnQuit || !btnCancel) {
        // Markup missing (should not happen) - fall back to confirm()
        resolve(confirm(opts.text || ""));
        return;
      }
      titleEl.textContent = opts.title || "Несохранённые изменения";
      textEl.textContent = opts.text || "";
      btnQuit.textContent = opts.confirmText || "Выйти без сохранения";
      const prevFocus = document.activeElement;
      overlay.classList.add("active");
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        overlay.classList.remove("active");
        document.removeEventListener("keydown", onKey, true);
        btnQuit.onclick = null;
        btnCancel.onclick = null;
        overlay.onmousedown = null;
        // Restore keyboard focus to the element that was active before
        // the modal opened (fixes "cannot type into text fields").
        if (prevFocus && typeof prevFocus.focus === "function") {
          try {
            prevFocus.focus();
          } catch (e) {
            /* element may be gone - ignore */
          }
        }
        // Belt and braces: also refocus the window/webContents
        if (native && typeof native.refocusWindow === "function") {
          try {
            native.refocusWindow();
          } catch (e) {
            /* ignore */
          }
        }
        resolve(result);
      };
      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      };
      btnQuit.onclick = () => finish(true);
      btnCancel.onclick = () => finish(false);
      overlay.onmousedown = (e) => {
        if (e.target === overlay) finish(false);
      };
      document.addEventListener("keydown", onKey, true);
      // Focus the safe button so Enter/Space cannot discard data
      setTimeout(() => {
        try {
          btnCancel.focus();
        } catch (e) {
          /* ignore */
        }
      }, 0);
    });
  };

  // ---------- v0.5.1: unsaved-changes check on application close ----------
  native.onAppCloseRequest(() => {
    // v0.5.5: frames with unsaved in-memory changes count too
    const unsavedList = (state.workspaces || []).filter(
      (w) =>
        w.unsaved ||
        (w.kind === "assembly" &&
          (w.frames || []).some((f) => f.unsaved)),
    );
    if (unsavedList.length === 0) {
      native.confirmQuit();
      return;
    }
    const names = unsavedList.map((w) => `"${w.name}"`).join(", ");
    const msg =
      "Есть несохранённые изменения в рабочих пространствах:\n" +
      names +
      "\n\nПри выходе эти изменения будут потеряны. Всё равно выйти?";
    window.vpCloseWarning({ text: msg }).then((quit) => {
      if (quit) {
        native.confirmQuit();
      } else {
        native.cancelQuit();
      }
    });
  });

  // ---------- v0.5.1: file-oriented start ----------
  // Never auto-restore the last session: always show the startup dialog
  // on application start. A short delay lets init() finish rendering.
  setTimeout(() => showStartupDialog(), 50);

  // ============================================================
  // v0.5.4: launch items - vplanner:// deeplinks from other apps
  // (e.g. a block link sent by corporate e-mail) and *.gmem/*.gmemas
  // file paths from Explorer double-click (file association).
  // ============================================================
  function parseVplannerUrl(url) {
    try {
      const u = new URL(url);
      if ((u.protocol || "").toLowerCase() !== "vplanner:") return null;
      return {
        file: u.searchParams.get("file") || "",
        block: u.searchParams.get("block") || "",
        asm: u.searchParams.get("asm") || "",
      };
    } catch (e) {
      return null;
    }
  }

  async function handleLaunchItem(item) {
    if (!item) return;
    if (item.type === "file" && item.path) {
      const res = await native.readTextFile(item.path);
      if (!res.ok) {
        if (typeof showToast === "function")
          showToast("Не удалось открыть файл: " + (res.error || ""), 4000);
        return;
      }
      await openWorkspaceFile(item.path, res.name, res.content);
      return;
    }
    if (item.type === "url" && item.url) {
      const p = parseVplannerUrl(item.url);
      if (!p || !p.file) {
        if (typeof showToast === "function")
          showToast("Неизвестный формат ссылки vplanner://", 4000);
        return;
      }
      const norm = (s) => String(s || "").toLowerCase();
      let idx = state.workspaces.findIndex(
        (w) =>
          norm(window.vpWorkspacePaths && window.vpWorkspacePaths[w.wsId]) ===
          norm(p.file),
      );
      if (idx < 0) {
        const res = await native.readTextFile(p.file);
        if (!res.ok) {
          if (typeof showToast === "function")
            showToast("Файл по ссылке не найден: " + p.file, 4500);
          return;
        }
        await openWorkspaceFile(p.file, res.name, res.content);
        idx = state.workspaces.length - 1;
      }
      if (typeof window.vpFocusBlockInWs === "function") {
        window.vpFocusBlockInWs(idx, p.block);
      }
    }
  }

  // Internal vplanner:// links (attachments inside the app)
  window.vpOpenInternalDeeplink = function (url) {
    handleLaunchItem({ type: "url", url: url });
  };

  if (typeof native.onLaunchItem === "function") {
    native.onLaunchItem((item) => handleLaunchItem(item));
  }
  if (typeof native.consumeLaunchItems === "function") {
    native
      .consumeLaunchItems()
      .then((items) => {
        (items || []).forEach((item) => handleLaunchItem(item));
      })
      .catch(() => {});
  }
})();
