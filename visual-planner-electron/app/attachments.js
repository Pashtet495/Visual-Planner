// ============================================================
// Visual Planner - attachments (Electron)
// - paperclip in the block popup (gear) and in the right panel
// - add / edit / delete attachment links (name, path, comment)
// - open with the system application (like Explorer double-click)
// - internal viewer (formats supported by Chromium) in a modal
// - drag&drop files from Explorer:
//     * onto a block  -> attachment modal with comment
//     * onto empty area -> new note with the file attached
// v0.5.2: deeplinks (custom URL protocols)
// - a deeplink pasted into the "full path" field is detected and the
//   "choose file" button is replaced with a gear button
// - the gear opens protocol settings: system handler or a custom
//   executable (for protocols not registered in Windows)
// - green gear = the protocol already works, nothing to configure
// - protocol rules are stored in the workspace file (deeplinkProtocols)
// ============================================================
(function () {
  "use strict";

  const native = window.vpNative;
  if (!native) {
    console.warn("vpNative bridge not available - attachments disabled");
    return;
  }

  // ---------- constants / helpers ----------
  const INTERNAL_VIEW_EXT = new Set([
    "pdf", "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif",
    "txt", "log", "md", "csv", "json", "xml", "js", "css", "html", "htm",
    "mp4", "m4v", "webm", "ogv", "mov",
    "mp3", "wav", "ogg", "oga", "flac", "m4a", "opus",
  ]);

  function basename(p) {
    if (!p) return "";
    const parts = String(p).split(/[\\/]/);
    return parts[parts.length - 1] || String(p);
  }

  function extOf(p) {
    const b = basename(p);
    const i = b.lastIndexOf(".");
    return i >= 0 ? b.slice(i + 1).toLowerCase() : "";
  }

  function canViewInternal(p) {
    return INTERNAL_VIEW_EXT.has(extOf(p));
  }

  function genAttId() {
    return "att_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  // ============================================================
  // v0.5.2: Deeplink support (custom URL protocols)
  // ============================================================

  // Schemes that are NOT application deeplinks
  const NON_DEEPLINK_SCHEMES = new Set([
    "file", "vpfile", "about", "blob", "data", "javascript", "chrome", "devtools", "view-source",
  ]);

  // "C:\Users\..." must stay a file path, not a deeplink
  function parseDeeplink(value) {
    if (!value) return null;
    const s = String(value).trim();
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(s);
    if (!m) return null;
    const scheme = m[1].toLowerCase();
    if (scheme.length === 1) return null; // Windows drive letter
    if (NON_DEEPLINK_SCHEMES.has(scheme)) return null;
    return { scheme: scheme, url: s };
  }

  // Short human-readable name for a deeplink (used as the default link name)
  function deriveDeeplinkName(url) {
    // v0.5.4: own protocol - show "scheme-name.gmem → block"
    if (/^vplanner:\/\//i.test(url)) {
      try {
        const u = new URL(url);
        const file = decodeURIComponent(u.searchParams.get("file") || "");
        const block = decodeURIComponent(u.searchParams.get("block") || "");
        const base = file.split(/[\\/]/).pop().replace(/\.(gmem|gmemas|json)$/i, "");
        const s = "Visual Planner: " + base + (block ? " → " + block : "");
        return s.length > 60 ? s.slice(0, 57) + "..." : s;
      } catch (e) {
        /* fall through */
      }
    }
    try {
      const u = new URL(url);
      const host = u.hostname || "";
      const rest = (u.pathname || "").replace(/^\/+/, "");
      const s = host && rest ? host + " · " + rest : host || url;
      return s.length > 60 ? s.slice(0, 57) + "..." : s;
    } catch (e) {
      return url.length > 60 ? url.slice(0, 57) + "..." : url;
    }
  }

  // ---------- Protocol rules stored in the workspace (scheme file) ----------
  // Rule shape: { handler: "system" | "executable" | null, exe, args, updatedAt }
  //   handler "system"     - protocol registered in Windows, opened via the OS
  //   handler "executable" - opened by launching a user-selected executable
  //   handler null         - protocol used, but not configured yet
  function getWsDeeplinkProtocols() {
    if (typeof ws !== "function") return {};
    const w = ws();
    if (!w) return {};
    if (!w.deeplinkProtocols || typeof w.deeplinkProtocols !== "object") {
      w.deeplinkProtocols = {};
    }
    return w.deeplinkProtocols;
  }

  function getDeeplinkRule(scheme) {
    return getWsDeeplinkProtocols()[scheme] || null;
  }

  function setDeeplinkRule(scheme, rule) {
    const protocols = getWsDeeplinkProtocols();
    rule.updatedAt = new Date().toISOString();
    protocols[scheme] = rule;
    if (typeof markUnsaved === "function") markUnsaved();
  }

  // ---------- OS protocol status (checked once per session) ----------
  const protocolStatusCache = {}; // scheme -> { registered, checked }

  function checkProtocolCached(scheme) {
    if (protocolStatusCache[scheme]) return Promise.resolve(protocolStatusCache[scheme]);
    if (!native || typeof native.checkProtocol !== "function") {
      return Promise.resolve({ registered: false, checked: false });
    }
    return native.checkProtocol(scheme).then((res) => {
      const status = {
        registered: !!(res && res.registered),
        checked: !!(res && res.checked),
      };
      protocolStatusCache[scheme] = status;
      return status;
    }).catch(() => ({ registered: false, checked: false }));
  }

  // True when the protocol does not need additional configuration:
  // either the scheme file has a working rule, or the OS registered it.
  function isProtocolConfigured(scheme) {
    // v0.5.4: own protocol is always handled internally - nothing to configure
    if (scheme === "vplanner") return true;
    const rule = getDeeplinkRule(scheme);
    if (rule && (rule.handler === "executable" || rule.handler === "system")) return true;
    const cached = protocolStatusCache[scheme];
    return !!(cached && cached.checked && cached.registered);
  }

  // Kick off an async OS check (used to color the gear button)
  function ensureProtocolStatus(scheme, onUpdate) {
    if (protocolStatusCache[scheme] || protocolStatusCache[scheme + ":pending"]) {
      return;
    }
    protocolStatusCache[scheme + ":pending"] = true;
    checkProtocolCached(scheme).then(() => {
      delete protocolStatusCache[scheme + ":pending"];
      if (typeof onUpdate === "function") onUpdate();
    });
  }

  // Make sure a rule for this protocol exists in the scheme file.
  // Called when a deeplink attachment is saved: the app asks the OS once
  // whether the protocol is registered and records the finding.
  async function ensureDeeplinkRule(scheme) {
    const protocols = getWsDeeplinkProtocols();
    const existing = protocols[scheme];
    if (existing && existing.handler) return;
    const status = await checkProtocolCached(scheme);
    if (status.checked && status.registered) {
      if (!existing) {
        setDeeplinkRule(scheme, { handler: "system", exe: "", args: "{url}" });
      } else {
        existing.handler = "system";
        existing.updatedAt = new Date().toISOString();
        if (typeof markUnsaved === "function") markUnsaved();
      }
    } else if (!existing) {
      // Remember that this protocol is already used, but is not configured
      setDeeplinkRule(scheme, { handler: null, exe: "", args: "{url}" });
    }
  }

  // Open a deeplink attachment, honoring the scheme rule
  async function openDeeplinkExternal(att) {
    const info = parseDeeplink(att.path);
    if (!info) return;
    // v0.5.4: own protocol opens inside the application
    if (info.scheme === "vplanner") {
      if (typeof window.vpOpenInternalDeeplink === "function") {
        window.vpOpenInternalDeeplink(att.path);
      } else {
        if (typeof showToast === "function")
          showToast("Внутренний обработчик ссылок недоступен", 3000);
      }
      return;
    }
    const rule = getDeeplinkRule(info.scheme);
    const payload = { url: info.url };
    if (rule && rule.handler === "executable" && rule.exe) {
      payload.exe = rule.exe;
      payload.args = rule.args || "{url}";
    }
    const res = await native.openDeeplink(payload);
    if (!res.ok) {
      offerDeeplinkSetup(info, res.error);
    }
  }

  // When a deeplink cannot be opened - offer to configure the protocol now
  function offerDeeplinkSetup(info, errorText) {
    const overlay = document.createElement("div");
    overlay.className = "vp-overlay vp-attach-overlay";
    const modal = document.createElement("div");
    modal.className = "vp-attach-modal vp-deeplink-modal";

    const header = document.createElement("div");
    header.className = "vp-attach-header";
    header.textContent = "Диплинк не открывается";
    modal.appendChild(header);

    const msg = document.createElement("div");
    msg.className = "vp-attach-hint";
    msg.textContent =
      "Не удалось открыть ссылку протокола \"" + info.scheme + "\"." +
      (errorText ? "\n(" + errorText + ")" : "") +
      "\n\nПротокол не зарегистрирован в Windows, либо для него не выбрано приложение. Настроить сейчас?";
    modal.appendChild(msg);

    const footer = document.createElement("div");
    footer.className = "vp-attach-footer";

    const btnCancel = document.createElement("button");
    btnCancel.className = "vp-btn vp-btn-secondary";
    btnCancel.textContent = "Отмена";
    btnCancel.onclick = () => overlay.remove();

    const btnSetup = document.createElement("button");
    btnSetup.className = "vp-btn vp-btn-primary";
    btnSetup.textContent = "Настроить протокол...";
    btnSetup.onclick = () => {
      overlay.remove();
      openDeeplinkProtocolModal(info.scheme, info.url, null);
    };

    footer.appendChild(btnSetup);
    footer.appendChild(btnCancel);
    modal.appendChild(footer);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
  }

  // ----------------------------------------------------------
  // Protocol settings modal (opened by the gear button)
  // ----------------------------------------------------------
  function openDeeplinkProtocolModal(scheme, sampleUrl, onChanged) {
    if (!scheme) return;
    const rule = getDeeplinkRule(scheme) || { handler: null, exe: "", args: "{url}" };

    const overlay = document.createElement("div");
    overlay.className = "vp-overlay vp-attach-overlay";
    const modal = document.createElement("div");
    modal.className = "vp-attach-modal vp-deeplink-modal";

    const header = document.createElement("div");
    header.className = "vp-attach-header";
    header.textContent = "Настройка протокола \"" + scheme + "\"";
    modal.appendChild(header);

    // OS registration status (filled asynchronously)
    const statusEl = document.createElement("div");
    statusEl.className = "vp-deeplink-status";
    statusEl.textContent = "Проверка регистрации протокола в системе...";
    modal.appendChild(statusEl);
    let osRegistered = false;
    checkProtocolCached(scheme).then((st) => {
      osRegistered = !!(st && st.checked && st.registered);
      statusEl.textContent = st && st.checked
        ? (st.registered
          ? "✓ Протокол зарегистрирован в системе — открывается приложением по умолчанию."
          : "✗ Протокол НЕ зарегистрирован в системе — выберите исполняемое приложение ниже.")
        : "Не удалось проверить регистрацию протокола в этой системе.";
      statusEl.classList.add(st && st.checked ? (st.registered ? "status-ok" : "status-bad") : "status-unknown");
      updateSaveBlockState();
    });

    // --- Handler choice ---
    const radioWrap = document.createElement("div");
    radioWrap.className = "vp-deeplink-radios";

    const radioSystem = document.createElement("input");
    radioSystem.type = "radio";
    radioSystem.name = "vp-deeplink-handler";
    radioSystem.id = "vp-deeplink-handler-system";
    radioSystem.checked = rule.handler !== "executable";

    const labelSystem = document.createElement("label");
    labelSystem.className = "vp-deeplink-radio-label";
    labelSystem.htmlFor = "vp-deeplink-handler-system";
    labelSystem.textContent = "Системный обработчик (приложение по умолчанию для протокола)";

    const radioExe = document.createElement("input");
    radioExe.type = "radio";
    radioExe.name = "vp-deeplink-handler";
    radioExe.id = "vp-deeplink-handler-exe";
    radioExe.checked = rule.handler === "executable";

    const labelExe = document.createElement("label");
    labelExe.className = "vp-deeplink-radio-label";
    labelExe.htmlFor = "vp-deeplink-handler-exe";
    labelExe.textContent = "Своё приложение (если протокол не зарегистрирован в Windows):";

    radioWrap.appendChild(radioSystem);
    radioWrap.appendChild(labelSystem);
    radioWrap.appendChild(radioExe);
    radioWrap.appendChild(labelExe);
    modal.appendChild(radioWrap);

    // --- Executable block ---
    const exeBlock = document.createElement("div");
    exeBlock.className = "vp-deeplink-exe-block";

    const exeField = document.createElement("div");
    exeField.className = "vp-attach-field";
    const exeLabel = document.createElement("label");
    exeLabel.textContent = "Исполняемое приложение:";
    const exeRow = document.createElement("div");
    exeRow.className = "vp-attach-path-row";
    const exeInput = document.createElement("input");
    exeInput.type = "text";
    exeInput.className = "vp-attach-input";
    exeInput.value = rule.exe || "";
    exeInput.placeholder = "C:\\Program Files\\MyApp\\myapp.exe";
    const exeBtn = document.createElement("button");
    exeBtn.className = "vp-btn vp-btn-secondary";
    exeBtn.textContent = "Выбрать...";
    exeBtn.onclick = async () => {
      const res = await native.pickFile({ title: "Выбор приложения для протокола " + scheme });
      if (res.ok && res.path) exeInput.value = res.path;
    };
    exeRow.appendChild(exeInput);
    exeRow.appendChild(exeBtn);
    exeField.appendChild(exeLabel);
    exeField.appendChild(exeRow);
    exeBlock.appendChild(exeField);

    const argsField = document.createElement("div");
    argsField.className = "vp-attach-field";
    const argsLabel = document.createElement("label");
    argsLabel.textContent = "Аргументы запуска ({url} — диплинк):";
    const argsInput = document.createElement("input");
    argsInput.type = "text";
    argsInput.className = "vp-attach-input";
    argsInput.value = rule.args || "{url}";
    argsInput.placeholder = '"{url}"';
    argsField.appendChild(argsLabel);
    argsField.appendChild(argsInput);
    exeBlock.appendChild(argsField);
    modal.appendChild(exeBlock);

    function syncExeBlock() {
      exeBlock.style.display = radioExe.checked ? "" : "none";
    }
    radioSystem.onchange = syncExeBlock;
    radioExe.onchange = syncExeBlock;
    syncExeBlock();

    // --- Inline warning (system handler chosen while protocol unregistered) ---
    const warnEl = document.createElement("div");
    warnEl.className = "vp-deeplink-warn";
    warnEl.style.display = "none";
    modal.appendChild(warnEl);

    function updateSaveBlockState() {
      const systemWhileUnregistered =
        radioSystem.checked && protocolStatusCache[scheme] && protocolStatusCache[scheme].checked && !osRegistered;
      warnEl.style.display = systemWhileUnregistered ? "" : "none";
      if (systemWhileUnregistered) {
        warnEl.textContent =
          "Протокол не зарегистрирован в системе: системный обработчик работать не будет. " +
          "Выберите исполняемое приложение или зарегистрируйте протокол в Windows.";
      }
      btnOk.disabled = systemWhileUnregistered;
      btnOk.title = systemWhileUnregistered ? "Сначала выберите исполняемое приложение" : "";
    }
    radioSystem.addEventListener("change", updateSaveBlockState);
    radioExe.addEventListener("change", updateSaveBlockState);

    // --- Footer ---
    const footer = document.createElement("div");
    footer.className = "vp-attach-footer";

    const btnCancel = document.createElement("button");
    btnCancel.className = "vp-btn vp-btn-secondary";
    btnCancel.textContent = "Отмена";
    btnCancel.onclick = () => overlay.remove();

    const btnTest = document.createElement("button");
    btnTest.className = "vp-btn vp-btn-secondary";
    btnTest.textContent = "Проверить открытие";
    btnTest.title = "Открыть пример диплинка с текущими настройками";
    btnTest.onclick = async () => {
      const url = (sampleUrl || "").trim();
      if (!url) {
        if (typeof showToast === "function") showToast("Нет примера ссылки для проверки", 3000);
        return;
      }
      const payload = { url: url };
      if (radioExe.checked) {
        payload.exe = exeInput.value.trim();
        payload.args = argsInput.value;
      }
      const res = await native.openDeeplink(payload);
      if (typeof showToast === "function") {
        showToast(res.ok ? "Ссылка отправлена в приложение" : "Ошибка: " + (res.error || "не удалось открыть"), 4000);
      }
    };

    const btnOk = document.createElement("button");
    btnOk.className = "vp-btn vp-btn-primary";
    btnOk.textContent = "Сохранить";
    btnOk.onclick = () => {
      if (radioExe.checked) {
        const exe = exeInput.value.trim();
        if (!exe) {
          exeInput.classList.add("vp-input-error");
          exeInput.focus();
          return;
        }
        setDeeplinkRule(scheme, { handler: "executable", exe: exe, args: argsInput.value || "{url}" });
      } else {
        setDeeplinkRule(scheme, { handler: "system", exe: "", args: "{url}" });
      }
      overlay.remove();
      if (typeof showToast === "function") showToast("Настройки протокола \"" + scheme + "\" сохранены в схеме");
      if (typeof onChanged === "function") onChanged();
    };

    footer.appendChild(btnTest);
    footer.appendChild(btnOk);
    footer.appendChild(btnCancel);
    modal.appendChild(footer);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    updateSaveBlockState();
  }
  window.openDeeplinkProtocolModal = openDeeplinkProtocolModal;

  // Shared registry of workspace file paths (filled by electron-integration.js)
  const workspaceFilePaths = (window.vpWorkspacePaths = window.vpWorkspacePaths || {});

  let pendingDroppedPath = null; // path of a workspace JSON dropped onto empty area
  // v0.5.5: parsed data of a dropped scheme/assembly file (*.json/*.gmem/*.gmemas)
  let pendingDroppedInfo = null;
  let dragHighlightEl = null;

  function clearDragHighlight() {
    if (dragHighlightEl) {
      dragHighlightEl.classList.remove("attachment-drop-target");
      dragHighlightEl = null;
    }
  }

  function refreshAfterAttachmentsChange(node) {
    if (typeof markUnsaved === "function") markUnsaved();
    if (typeof saveState === "function") saveState();
    if (typeof renderGraph === "function") renderGraph();
    if (typeof updatePanel === "function") updatePanel();
    if (
      typeof notePopupTarget !== "undefined" &&
      notePopupTarget &&
      notePopupTarget.id === node.id &&
      typeof showNotePopup === "function"
    ) {
      showNotePopup(node);
    }
    if (state.interfaceMode === "kanban" && typeof renderKanban === "function") {
      renderKanban();
    }
  }

  // ============================================================
  // Actions
  // ============================================================

  async function openAttachmentExternal(att) {
    // v0.5.2: deeplinks go through the protocol rules, not the file system
    const info = parseDeeplink(att.path);
    if (info) {
      await openDeeplinkExternal(att);
      return;
    }
    // v0.5.7: folders are supported — they open in Explorer (explorer.exe)
    let pInfo = null;
    if (typeof native.pathInfo === "function") {
      try {
        pInfo = await native.pathInfo(att.path);
      } catch (err) {
        pInfo = null;
      }
    }
    if (pInfo && pInfo.ok && pInfo.exists && pInfo.isDirectory) {
      const res = await native.openExternal(att.path);
      if (!res.ok && typeof showToast === "function") {
        showToast("Не удалось открыть папку: " + res.error, 4000);
      }
      return;
    }
    const check = pInfo && pInfo.ok ? { exists: pInfo.exists } : await native.fileExists(att.path);
    if (!check.exists) {
      if (typeof showToast === "function") showToast("Файл не найден: " + att.path, 4000);
      return;
    }
    const res = await native.openExternal(att.path);
    if (!res.ok) {
      if (typeof showToast === "function") showToast("Не удалось открыть файл: " + res.error, 4000);
    }
  }

  function revealAttachmentInFolder(att) {
    native.revealInFolder(att.path);
  }

  // ---------- Internal viewer modal ----------
  function openViewer(node, att) {
    native.fileExists(att.path).then((check) => {
      if (!check.exists) {
        if (typeof showToast === "function") showToast("Файл не найден: " + att.path, 4000);
        return;
      }
      buildViewerModal(att);
    });
  }

  function buildViewerModal(att) {
    const overlay = document.createElement("div");
    overlay.className = "vp-overlay vp-viewer-overlay";

    const modal = document.createElement("div");
    modal.className = "vp-viewer-modal";

    // Header
    const header = document.createElement("div");
    header.className = "vp-viewer-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "vp-viewer-title-wrap";
    const titleEl = document.createElement("div");
    titleEl.className = "vp-viewer-title";
    titleEl.textContent = att.name || basename(att.path);
    const pathEl = document.createElement("div");
    pathEl.className = "vp-viewer-path";
    pathEl.textContent = att.path;
    pathEl.title = att.path;
    titleWrap.appendChild(titleEl);
    titleWrap.appendChild(pathEl);
    header.appendChild(titleWrap);

    const closeX = document.createElement("button");
    closeX.className = "vp-viewer-close";
    closeX.textContent = "✕";
    closeX.title = "Закрыть просмотр";
    header.appendChild(closeX);
    modal.appendChild(header);

    // Content (iframe via custom protocol)
    const frame = document.createElement("iframe");
    frame.className = "vp-viewer-frame";
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.src = "vpfile://local/?path=" + encodeURIComponent(att.path);
    modal.appendChild(frame);

    // Footer buttons
    const footer = document.createElement("div");
    footer.className = "vp-viewer-footer";

    const btnExternal = document.createElement("button");
    btnExternal.className = "vp-btn";
    btnExternal.textContent = "Открыть во внешнем приложении";
    btnExternal.onclick = () => openAttachmentExternal(att);

    const btnReveal = document.createElement("button");
    btnReveal.className = "vp-btn vp-btn-secondary";
    btnReveal.textContent = "Показать в папке";
    btnReveal.onclick = () => revealAttachmentInFolder(att);

    const btnClose = document.createElement("button");
    btnClose.className = "vp-btn vp-btn-secondary";
    btnClose.textContent = "Закрыть";
    btnClose.onclick = () => overlay.remove();

    footer.appendChild(btnExternal);
    footer.appendChild(btnReveal);
    footer.appendChild(btnClose);
    modal.appendChild(footer);

    overlay.appendChild(modal);

    const close = () => overlay.remove();
    closeX.onclick = close;
    btnClose.onclick = close;
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });
    // capture Escape globally while the viewer is open
    const escHandler = (e) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", escHandler, true);
    const mo = new MutationObserver(() => {
      if (!document.body.contains(overlay)) {
        document.removeEventListener("keydown", escHandler, true);
        mo.disconnect();
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });

    document.body.appendChild(overlay);
  }

  // ---------- Edit / remove ----------
  function editAttachment(node, att) {
    window.openAttachmentModal(node, att);
  }

  function removeAttachment(node, att) {
    // v0.5.5: in-app modal instead of the native confirm() dialog.
    // The native dialog steals keyboard focus and does not return it,
    // so text inputs stop accepting typing afterwards.
    const attName = att.name || basename(att.path);
    const doRemove = () => {
      const idx = node.attachments.indexOf(att);
      if (idx >= 0) node.attachments.splice(idx, 1);
      refreshAfterAttachmentsChange(node);
    };
    if (typeof window.vpCloseWarning === "function") {
      window
        .vpCloseWarning({
          title: "Удалить вложение?",
          text:
            'Вложение "' +
            attName +
            '" будет убрано из блока.\n(сам файл на диске не удаляется)',
          confirmText: "Удалить",
        })
        .then((ok) => {
          if (ok) doRemove();
        });
    } else if (window.confirm('Удалить вложение "' + attName + '"?\n(сам файл на диске не удаляется)')) {
      doRemove();
    }
  }

  // ============================================================
  // Attachment row (used in panel and in the block popup)
  // ============================================================
  // v0.5.11: cache of OS file-type icons (data-urls) — one IPC round-trip
  // per unique path, reused by every rendered attachment row
  const _fileIconCache = {};
  function loadFileIconForPath(imgEl, filePath) {
    if (!filePath || !window.vpNative || typeof window.vpNative.fileIcon !== "function") return;
    if (_fileIconCache[filePath] === null) return; // known failure
    if (_fileIconCache[filePath]) {
      imgEl.src = _fileIconCache[filePath];
      imgEl.style.display = "";
      return;
    }
    window.vpNative
      .fileIcon(filePath)
      .then((res) => {
        if (res && res.ok && res.dataUrl) {
          _fileIconCache[filePath] = res.dataUrl;
          imgEl.src = res.dataUrl;
          imgEl.style.display = "";
        } else {
          _fileIconCache[filePath] = null; // remember the failure
        }
      })
      .catch(() => {
        _fileIconCache[filePath] = null;
      });
  }

  function buildAttachmentRow(node, att) {
    const row = document.createElement("div");
    row.className = "vp-att-row";

    const isDeeplink = !!parseDeeplink(att.path);

    // v0.5.11: OS icon of the application associated with the file type —
    // shows what will open the attachment on click (deeplinks have no icon)
    if (!isDeeplink && att.path && !att.path.endsWith("/")) {
      const iconImg = document.createElement("img");
      iconImg.className = "vp-att-icon";
      iconImg.alt = "";
      iconImg.title = "Приложение, ассоциированное с этим типом файла в системе";
      iconImg.style.display = "none"; // shown after the async icon arrives
      iconImg.draggable = false;
      row.appendChild(iconImg);
      loadFileIconForPath(iconImg, att.path);
    }

    const nameLink = document.createElement("span");
    nameLink.className = "vp-att-name";
    nameLink.textContent = att.name || (isDeeplink ? deriveDeeplinkName(att.path) : basename(att.path));
    nameLink.title = att.path + (att.comment ? "\n\n" + att.comment : "");
    if (isDeeplink) nameLink.classList.add("vp-att-name-deeplink");
    nameLink.onclick = (e) => {
      e.stopPropagation();
      openAttachmentExternal(att);
    };
    row.appendChild(nameLink);

    if (att.comment) {
      const commentEl = document.createElement("div");
      commentEl.className = "vp-att-comment";
      commentEl.textContent = att.comment;
      commentEl.title = att.comment;
      row.appendChild(commentEl);
    }

    const btns = document.createElement("div");
    btns.className = "vp-att-btns";

    // Internal viewer and "show in folder" make sense only for real files
    if (!isDeeplink && canViewInternal(att.path)) {
      const viewBtn = document.createElement("button");
      viewBtn.className = "vp-att-btn";
      viewBtn.textContent = "👁";
      viewBtn.title = "Открыть во встроенном просмотрщике";
      viewBtn.onmousedown = (e) => e.stopPropagation();
      viewBtn.onclick = (e) => {
        e.stopPropagation();
        openViewer(node, att);
      };
      btns.appendChild(viewBtn);
    }

    const editBtn = document.createElement("button");
    editBtn.className = "vp-att-btn";
    editBtn.textContent = "✎";
    editBtn.title = "Редактировать описание и путь";
    editBtn.onmousedown = (e) => e.stopPropagation();
    editBtn.onclick = (e) => {
      e.stopPropagation();
      editAttachment(node, att);
    };
    btns.appendChild(editBtn);

    if (isDeeplink) {
      // v0.5.2: gear button to configure the URL protocol.
      // Green = the protocol already works, no additional setup needed.
      const info = parseDeeplink(att.path);
      const gearBtn = document.createElement("button");
      gearBtn.className = "vp-att-btn vp-att-gear";
      gearBtn.textContent = "⚙";
      const refreshGear = () => {
        gearBtn.classList.toggle("vp-att-gear-ok", isProtocolConfigured(info.scheme));
        gearBtn.title = isProtocolConfigured(info.scheme)
          ? "Протокол \"" + info.scheme + "\" настроен (нажмите, чтобы изменить)"
          : "Протокол \"" + info.scheme + "\" требует настройки — нажмите, чтобы выбрать приложение";
      };
      refreshGear();
      ensureProtocolStatus(info.scheme, refreshGear);
      gearBtn.onmousedown = (e) => e.stopPropagation();
      gearBtn.onclick = (e) => {
        e.stopPropagation();
        openDeeplinkProtocolModal(info.scheme, info.url, () => {
          refreshGear();
          refreshAfterAttachmentsChange(node);
        });
      };
      btns.appendChild(gearBtn);
    } else {
      const folderBtn = document.createElement("button");
      folderBtn.className = "vp-att-btn";
      folderBtn.textContent = "📂";
      folderBtn.title = "Показать файл в папке (Проводник)";
      folderBtn.onmousedown = (e) => e.stopPropagation();
      folderBtn.onclick = (e) => {
        e.stopPropagation();
        revealAttachmentInFolder(att);
      };
      btns.appendChild(folderBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.className = "vp-att-btn vp-att-btn-danger";
    delBtn.textContent = "✕";
    delBtn.title = "Удалить вложение";
    delBtn.onmousedown = (e) => e.stopPropagation();
    delBtn.onclick = (e) => {
      e.stopPropagation();
      removeAttachment(node, att);
    };
    btns.appendChild(delBtn);

    row.appendChild(btns);
    return row;
  }

  // ============================================================
  // Sections: gear popup + right properties panel
  // ============================================================

  // Section inside the popup attached to a block (gear button)
  window.renderAttachmentsSection = function (node, container) {
    if (!node || !container) return;
    const label = document.createElement("div");
    label.className = "np-section-label";
    label.innerHTML = "<span>Вложения</span>";
    container.appendChild(label);

    if (!node.attachments) node.attachments = [];
    if (node.attachments.length === 0) {
      const empty = document.createElement("div");
      empty.className = "vp-att-empty";
      empty.textContent = "Вложений пока нет";
      container.appendChild(empty);
    } else {
      const list = document.createElement("div");
      list.className = "vp-att-list";
      node.attachments.forEach((att) => list.appendChild(buildAttachmentRow(node, att)));
      container.appendChild(list);
    }

    const addBtn = document.createElement("button");
    addBtn.className = "note-popup-add-todo vp-att-add-btn";
    addBtn.textContent = "📎 Вложение";
    addBtn.style.marginLeft = "0";
    addBtn.style.marginTop = "6px";
    addBtn.onmousedown = (e) => e.stopPropagation();
    addBtn.onclick = (e) => {
      e.stopPropagation();
      window.openAttachmentModal(node, null);
    };
    container.appendChild(addBtn);
  };

  // Right properties panel section
  window.renderPanelAttachments = function (node) {
    const section = document.getElementById("prop-attachments-section");
    const list = document.getElementById("prop-attachments-list");
    if (!section || !list) return;
    if (!node) {
      section.style.display = "none";
      list.innerHTML = "";
      return;
    }
    section.style.display = "";
    if (!node.attachments) node.attachments = [];
    list.innerHTML = "";
    if (node.attachments.length === 0) {
      const empty = document.createElement("div");
      empty.className = "vp-att-empty";
      empty.textContent = "Вложений пока нет";
      list.appendChild(empty);
    } else {
      node.attachments.forEach((att) => list.appendChild(buildAttachmentRow(node, att)));
    }
  };

  // Button in the right panel
  window.openAttachmentModalFromPanel = function () {
    if (typeof selectedNodes === "undefined" || selectedNodes.length !== 1) return;
    const node = getNodeById(selectedNodes[0]);
    if (node) window.openAttachmentModal(node, null);
  };

  // ============================================================
  // Add / edit modal
  // ============================================================
  window.openAttachmentModal = async function (node, attachment, dropInfo) {
    if (!node) return;
    const isEdit = !!(attachment && attachment.id);
    const initialPath = (attachment && attachment.path) || (dropInfo && dropInfo.path) || "";
    const initialName =
      (attachment && attachment.name) ||
      (dropInfo && dropInfo.name) ||
      basename(initialPath);
    const initialComment = (attachment && attachment.comment) || "";

    const overlay = document.createElement("div");
    overlay.className = "vp-overlay vp-attach-overlay";

    const modal = document.createElement("div");
    modal.className = "vp-attach-modal";

    const header = document.createElement("div");
    header.className = "vp-attach-header";
    header.textContent = isEdit
      ? "Редактировать вложение"
      : dropInfo
        ? "Прикрепить файл к блоку"
        : "Добавить вложение";
    modal.appendChild(header);

    if (dropInfo && dropInfo.fromDrop) {
      const hint = document.createElement("div");
      hint.className = "vp-attach-hint";
      hint.textContent =
        'Файл "' + (dropInfo.name || basename(dropInfo.path || "")) + '" будет прикреплён к блоку "' +
        node.name +
        '". Вы можете задать название ссылки и комментарий.';
      modal.appendChild(hint);
    }

    // --- Name ---
    const nameField = document.createElement("div");
    nameField.className = "vp-attach-field";
    const nameLabel = document.createElement("label");
    nameLabel.textContent = "Название документа:";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "vp-attach-input";
    nameInput.value = initialName || "";
    nameInput.placeholder = "Название, отображаемое в свойствах блока";
    nameField.appendChild(nameLabel);
    nameField.appendChild(nameInput);
    modal.appendChild(nameField);

    // --- Path (file path OR deeplink) ---
    const pathField = document.createElement("div");
    pathField.className = "vp-attach-field";
    const pathLabel = document.createElement("label");
    pathLabel.textContent = "Полный путь к файлу, папке или диплинк:";
    const pathRow = document.createElement("div");
    pathRow.className = "vp-attach-path-row";
    const pathInput = document.createElement("input");
    pathInput.type = "text";
    pathInput.className = "vp-attach-input";
    pathInput.value = initialPath || "";
    pathInput.placeholder = "C:\\Documents\\file.pdf  C:\\Documents\\папка  или  obsidian://open?...";
    pathInput.title = "Полный путь к файлу или папке на диске, либо диплинк другого приложения (например obsidian://open?...)";
    const browseBtn = document.createElement("button");
    browseBtn.className = "vp-btn vp-btn-secondary";
    browseBtn.textContent = "Выбрать файл...";
    browseBtn.onclick = async () => {
      const res = await native.pickFile({ title: "Выбор файла вложения" });
      if (res.ok && res.path) {
        pathInput.value = res.path;
        if (!nameInput.value.trim() || nameInput.value === initialName) {
          nameInput.value = res.name;
        }
        syncPathMode();
      }
    };
    // v0.5.7: folder picker — the folder attachment opens via explorer.exe
    const folderBtn = document.createElement("button");
    folderBtn.className = "vp-btn vp-btn-secondary";
    folderBtn.textContent = "Выбрать папку...";
    folderBtn.title = "Путь до папки: при открытии папка откроется в Проводнике (explorer.exe)";
    folderBtn.onclick = async () => {
      if (typeof native.pickDirectory !== "function") {
        if (typeof showToast === "function") showToast("Выбор папки недоступен в этом окружении", 4000);
        return;
      }
      const res = await native.pickDirectory({ title: "Выбор папки вложения" });
      if (res.ok && res.path) {
        pathInput.value = res.path;
        if (!nameInput.value.trim() || nameInput.value === initialName) {
          nameInput.value = res.name;
        }
        syncPathMode();
      }
    };
    // v0.5.2: gear button shown instead of "Выбрать файл..." while the
    // field contains a deeplink (custom URL protocol)
    const gearBtn = document.createElement("button");
    gearBtn.className = "vp-btn vp-btn-secondary vp-att-gear";
    gearBtn.textContent = "⚙";
    const syncGearState = () => {
      const info = parseDeeplink(pathInput.value);
      if (!info) return;
      gearBtn.classList.toggle("vp-att-gear-ok", isProtocolConfigured(info.scheme));
      gearBtn.title = isProtocolConfigured(info.scheme)
        ? "Протокол \"" + info.scheme + "\" настроен (нажмите, чтобы изменить)"
        : "Протокол \"" + info.scheme + "\" требует настройки — нажмите, чтобы выбрать приложение";
    };
    gearBtn.onclick = () => {
      const info = parseDeeplink(pathInput.value);
      if (!info) return;
      openDeeplinkProtocolModal(info.scheme, info.url, syncGearState);
    };
    // Track the auto-generated name so typing is never overwritten
    let lastAutoName = "";
    function syncPathMode() {
      const info = parseDeeplink(pathInput.value);
      const isDeeplink = !!info;
      browseBtn.style.display = isDeeplink ? "none" : "";
      folderBtn.style.display = isDeeplink ? "none" : "";
      gearBtn.style.display = isDeeplink ? "" : "none";
      if (isDeeplink) {
        if (!nameInput.value.trim() || nameInput.value === lastAutoName) {
          nameInput.value = deriveDeeplinkName(info.url);
          lastAutoName = nameInput.value;
        }
        syncGearState();
        ensureProtocolStatus(info.scheme, syncGearState);
      } else if (!pathInput.value.trim() && nameInput.value === lastAutoName) {
        nameInput.value = "";
        lastAutoName = "";
      }
    }
    pathInput.addEventListener("input", syncPathMode);
    syncPathMode();
    pathRow.appendChild(pathInput);
    pathRow.appendChild(browseBtn);
    pathRow.appendChild(folderBtn);
    pathRow.appendChild(gearBtn);
    pathField.appendChild(pathLabel);
    pathField.appendChild(pathRow);
    modal.appendChild(pathField);

    // --- Comment ---
    const commentField = document.createElement("div");
    commentField.className = "vp-attach-field";
    const commentLabel = document.createElement("label");
    commentLabel.textContent = "Комментарий (необязательно):";
    const commentInput = document.createElement("textarea");
    commentInput.className = "vp-attach-input vp-attach-comment";
    commentInput.rows = 3;
    commentInput.value = initialComment;
    commentInput.placeholder = "Комментарий к ссылке";
    commentField.appendChild(commentLabel);
    commentField.appendChild(commentInput);
    modal.appendChild(commentField);

    // --- Footer ---
    const footer = document.createElement("div");
    footer.className = "vp-attach-footer";

    const btnCancel = document.createElement("button");
    btnCancel.className = "vp-btn vp-btn-secondary";
    btnCancel.textContent = "Отмена";
    btnCancel.onclick = () => overlay.remove();

    const btnOk = document.createElement("button");
    btnOk.className = "vp-btn vp-btn-primary";
    btnOk.textContent = isEdit ? "Сохранить" : "Добавить";
    btnOk.onclick = async () => {
      const path = pathInput.value.trim();
      if (!path) {
        pathInput.classList.add("vp-input-error");
        pathInput.focus();
        return;
      }
      const name = nameInput.value.trim() || (parseDeeplink(path) ? deriveDeeplinkName(path) : basename(path));
      const comment = commentInput.value;

      // v0.5.2: remember the deeplink protocol usage in the scheme file
      const deeplinkInfo = parseDeeplink(path);
      if (deeplinkInfo) await ensureDeeplinkRule(deeplinkInfo.scheme);

      if (isEdit) {
        attachment.name = name;
        attachment.path = path;
        attachment.comment = comment;
      } else {
        if (!node.attachments) node.attachments = [];
        node.attachments.push({
          id: genAttId(),
          name: name,
          path: path,
          comment: comment,
          addedAt: new Date().toISOString(),
        });
      }
      overlay.remove();
      refreshAfterAttachmentsChange(node);
    };

    footer.appendChild(btnOk);
    footer.appendChild(btnCancel);
    modal.appendChild(footer);

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // Escape closes
    const escHandler = (e) => {
      if (e.key === "Escape") {
        overlay.remove();
        document.removeEventListener("keydown", escHandler, true);
      }
    };
    document.addEventListener("keydown", escHandler, true);

    // Focus
    setTimeout(() => {
      nameInput.focus();
      nameInput.select();
    }, 30);
  };

  // ============================================================
  // Drag & drop from Explorer
  // ============================================================

  function createNoteWithAttachment(filePath, fileName, e) {
    if (typeof ws !== "function" || typeof createDefaultNode !== "function") return;
    const w = ws();
    if (!w) return;
    const pos = getGraphPos(e);
    const node = createDefaultNode("note", 0, 0, false);
    node.id = "n" + w.nextId++;
    node.name = fileName;
    node.w = 180;
    node.h = 110;
    node.x = pos.x - node.w / 2;
    node.y = pos.y - node.h / 2;
    node.attachments = [
      {
        id: genAttId(),
        name: fileName,
        path: filePath,
        comment: "",
        addedAt: new Date().toISOString(),
      },
    ];
    w.nodes.push(node);
    if (typeof markUnsaved === "function") markUnsaved();
    if (typeof saveState === "function") saveState();
    if (typeof renderGraph === "function") renderGraph();
    if (typeof renderGantt === "function") renderGantt();
    if (typeof showToast === "function") showToast("Создана заметка с вложением: " + fileName);
  }

  window.vpHandleFileDrop = async function (e, files) {
    clearDragHighlight();
    const file = files && files[0];
    if (!file) return;
    const filePath = native.pathForFile(file);

    // What is under the cursor?
    const target = document.elementFromPoint(e.clientX, e.clientY);
    const nodeEl =
      target && target.closest
        ? target.closest(".node-group[data-node-id], .kanban-card[data-node-id]")
        : null;

    if (nodeEl) {
      const nodeId = nodeEl.getAttribute("data-node-id");
      const node = getNodeById(nodeId);
      if (node) {
        if (!filePath) {
          if (typeof showToast === "function") {
            showToast("Не удалось получить путь к файлу", 4000);
          }
          return;
        }
        // Modal: name + comment for the attachment link
        window.openAttachmentModal(node, null, {
          path: filePath,
          name: file.name,
          fromDrop: true,
        });
        return;
      }
    }

    // Empty area
    // v0.5.5: scheme (*.gmem) and assembly (*.gmemas) files are dropped
    // like *.json saves — import dialog with assembly options
    if (file.name && /\.(json|gmem|gmemas)$/i.test(file.name) && filePath) {
      // Workspace/scheme/assembly JSON: keep the import flow with
      // "new workspace / subgraph / into assembly" options
      try {
        const res = await native.readTextFile(filePath);
        if (!res.ok) {
          window.alert("Ошибка чтения JSON: " + res.error);
          return;
        }
        let data;
        try {
          // v0.6.0b: файл может быть zip-архивом сохранения
          if (window.VPFileFormat && window.VPFileFormat.isZipBase64(res.content)) {
            const bundle = await window.VPFileFormat.parseBundleBase64(res.content);
            data = bundle.scheme;
          } else {
            data = JSON.parse(res.content);
          }
        } catch (err) {
          window.alert("Ошибка чтения файла: " + err.message);
          return;
        }
        if (!data || (!data.nodes && data.kind !== "assembly")) {
          window.alert("Неверный формат JSON: нет nodes");
          return;
        }
        pendingDroppedPath = filePath;
        pendingDroppedInfo = {
          data: data,
          name: res.name,
          path: filePath,
          clientX: e.clientX,
          clientY: e.clientY,
        };
        if (typeof droppedJsonData !== "undefined") {
          droppedJsonData = data;
          droppedFileName = res.name.replace(/\.(json|gmem|gmemas)$/i, "");
          const dz = document.getElementById("drop-zone-modal");
          const nameEl = document.getElementById("dz-file-name");
          if (nameEl) nameEl.textContent = res.name || file.name;
          // v0.5.5: assembly buttons visibility
          const cur = typeof ws === "function" ? ws() : null;
          const isAsmOpen = !!(cur && cur.kind === "assembly");
          const isAsmData = data.kind === "assembly";
          const bCur = document.getElementById("dz-btn-asm-current");
          const bNew = document.getElementById("dz-btn-asm-new");
          const bSub = document.getElementById("dz-btn-subgraph");
          if (bCur) {
            bCur.style.display = isAsmOpen ? "" : "none";
            bCur.textContent = isAsmData
              ? "Вставить сборку в текущую сборку"
              : "Вставить в текущую сборку";
          }
          if (bNew) {
            bNew.style.display = "";
            bNew.textContent = isAsmData
              ? "Вставить сборку в новую сборку"
              : "Вставить в новую сборку";
          }
          if (bSub) bSub.style.display = isAsmData ? "none" : "";
          if (dz) dz.classList.add("active");
        }
      } catch (err) {
        window.alert("Ошибка чтения JSON: " + err.message);
      }
      return;
    }

    if (!filePath) {
      if (typeof showToast === "function") showToast("Не удалось получить путь к файлу", 4000);
      return;
    }

    createNoteWithAttachment(filePath, file.name, e);
  };

  // After "Открыть как новое рабочее пространство" from a dropped JSON file,
  // remember the source file path so Ctrl+S updates that same file.
  const dzOpenBtn = document.getElementById("dz-btn-open");
  if (dzOpenBtn && typeof droppedJsonData !== "undefined") {
    const origDzOpen = dzOpenBtn.onclick;
    dzOpenBtn.onclick = function (ev) {
      origDzOpen && origDzOpen.call(this, ev);
      if (pendingDroppedPath) {
        const w = ws();
        if (w) {
          workspaceFilePaths[w.wsId] = pendingDroppedPath;
          if (typeof workspaceFileHandles !== "undefined") {
            workspaceFileHandles[w.wsId] = { name: basename(pendingDroppedPath), path: pendingDroppedPath };
          }
          if (typeof renderTabs === "function") renderTabs();
        }
        pendingDroppedPath = null;
      }
      pendingDroppedInfo = null;
    };
  }

  // v0.5.5: insert the dropped scheme/assembly into the current or a new
  // assembly (drop-zone modal buttons)
  function hideDropZoneModal() {
    const dz = document.getElementById("drop-zone-modal");
    if (dz) dz.classList.remove("active");
  }
  const dzAsmCurBtn = document.getElementById("dz-btn-asm-current");
  if (dzAsmCurBtn) {
    dzAsmCurBtn.onclick = () => {
      hideDropZoneModal();
      const info = pendingDroppedInfo;
      pendingDroppedInfo = null;
      if (typeof droppedJsonData !== "undefined") droppedJsonData = null;
      if (!info || typeof window.vpInsertDataIntoAssembly !== "function") return;
      const cur = typeof ws === "function" ? ws() : null;
      if (!cur || cur.kind !== "assembly") {
        if (typeof showToast === "function") showToast("Сначала откройте или создайте сборку (*.gmemas)", 4000);
        return;
      }
      const gt = cur.graphTransform;
      const ga = document.getElementById("graph-area");
      let center = null;
      if (ga) {
        const rect = ga.getBoundingClientRect();
        center = {
          x: ((info.clientX - rect.left) - gt.x) / gt.scale,
          y: ((info.clientY - rect.top) - gt.y) / gt.scale,
        };
      }
      window.vpInsertDataIntoAssembly(null, info.path, info.data, center);
    };
  }
  const dzAsmNewBtn = document.getElementById("dz-btn-asm-new");
  if (dzAsmNewBtn) {
    dzAsmNewBtn.onclick = () => {
      hideDropZoneModal();
      const info = pendingDroppedInfo;
      pendingDroppedInfo = null;
      if (typeof droppedJsonData !== "undefined") droppedJsonData = null;
      if (!info || typeof window.vpInsertDataIntoAssembly !== "function") return;
      window.vpInsertDataIntoAssembly("new", info.path, info.data, null);
    };
  }
  const dzSubBtn = document.getElementById("dz-btn-subgraph");
  if (dzSubBtn) {
    const origDzSub = dzSubBtn.onclick;
    dzSubBtn.onclick = function (ev) {
      origDzSub && origDzSub.call(this, ev);
      pendingDroppedInfo = null;
    };
  }
  const dzCancelBtn = document.getElementById("dz-btn-cancel");
  if (dzCancelBtn) {
    const origDzCancel = dzCancelBtn.onclick;
    dzCancelBtn.onclick = function (ev) {
      origDzCancel && origDzCancel.call(this, ev);
      pendingDroppedInfo = null;
    };
  }

  // ---------- Visual highlight of the drop target ----------
  document.addEventListener(
    "dragover",
    (e) => {
      try {
        const types = Array.from((e.dataTransfer && e.dataTransfer.types) || []);
        if (!types.includes("Files")) return;
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const nodeEl =
          el && el.closest
            ? el.closest(".node-group[data-node-id], .kanban-card[data-node-id]")
            : null;
        if (nodeEl !== dragHighlightEl) {
          clearDragHighlight();
          dragHighlightEl = nodeEl;
          if (dragHighlightEl) dragHighlightEl.classList.add("attachment-drop-target");
        }
      } catch (err) {
        /* ignore */
      }
    },
    true
  );

  document.addEventListener("dragleave", (e) => {
    if (
      !e.relatedTarget ||
      e.clientX <= 0 ||
      e.clientY <= 0 ||
      e.clientX >= window.innerWidth ||
      e.clientY >= window.innerHeight
    ) {
      clearDragHighlight();
    }
  });

  document.addEventListener("drop", () => clearDragHighlight(), true);
  document.addEventListener("dragend", () => clearDragHighlight(), true);
})();
