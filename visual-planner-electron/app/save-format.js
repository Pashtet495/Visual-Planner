// ============================================================
// Visual Planner v0.6.0b — формат сохранения: zip-архив с SQLite-векторами
// ============================================================
// Файлы .gmem / .gmemas теперь — ZIP-архивы, содержащие:
//   scheme.json  — прежний JSON сохранения (полная совместимость данных);
//   vectors.db   — SQLite-база с расчётными векторами содержимого блоков
//                  и ССЫЛКАМИ на приложенные документы (отдельная таблица —
//                  будущий harness-агент получит прямые пути к файлам);
//   meta.json    — версия формата.
// Старые файлы (обычный JSON) продолжают открываться: главный процесс
// различает их по magic-байтам «PK», а рендер — по началу base64 «UEsD».
//
// SQLite работает через sql.js (официальная сборка SQLite в WebAssembly,
// без нативных модулей). Вектора — Float32 little-endian в колонке BLOB.
// ============================================================

(function () {
  "use strict";

  const FORMAT_VERSION = "0.6.0";

  // ---------- sql.js (ленивая инициализация, XHR работает с file://) ----------

  let sqlPromise = null;

  function loadSqlJs() {
    if (sqlPromise) return sqlPromise;
    if (!window.initSqlJs) {
      return Promise.reject(new Error("sql.js не загружен (vendor/sql-wasm.js)"));
    }
    sqlPromise = new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "vendor/sql-wasm.wasm", true);
      xhr.responseType = "arraybuffer";
      xhr.onload = () => {
        if (!xhr.response) {
          reject(new Error("пустой sql-wasm.wasm"));
          return;
        }
        window.initSqlJs({ wasmBinary: new Uint8Array(xhr.response) })
          .then((SQL) => resolve(SQL))
          .catch((e) => reject(e));
      };
      xhr.onerror = () => reject(new Error("не удалось загрузить vendor/sql-wasm.wasm"));
      xhr.send();
    });
    return sqlPromise;
  }

  // ---------- Текст блока для векторизации ----------

  function nodeTextOf(w, n) {
    if (window.VPMCP) {
      return window.VPMCP.contentTextOf(n, (w && Array.isArray(w.arguments)) ? w.arguments : []);
    }
    const parts = [n.name || ""];
    if (n.note) parts.push(n.note);
    return parts.join("\n");
  }

  function argsTextOf(w, n) {
    if (window.VPMCP) {
      return window.VPMCP.argsTextOf(n, (w && Array.isArray(w.arguments)) ? w.arguments : []);
    }
    return "";
  }

  // ---------- Построение SQLite-базы векторов ----------

  // Использует ТОЛЬКО кэш w.__vecCache (заполнен ensureEmbeddings) —
  // никаких сетевых вызовов во время записи файла.
  async function buildVectorsDb(w) {
    const SQL = await loadSqlJs();
    const db = new SQL.Database();
    db.run("PRAGMA page_size = 4096;");
    db.run(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE blocks (
        block_id   TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        note       TEXT,
        args_text  TEXT,
        content    TEXT,
        updated_at TEXT
      );
      CREATE TABLE attachments (
        block_id TEXT NOT NULL,
        att_id   TEXT,
        name     TEXT,
        path     TEXT NOT NULL,
        comment  TEXT
      );
      CREATE INDEX idx_att_block ON attachments(block_id);
      CREATE TABLE vectors (
        block_id TEXT PRIMARY KEY,
        model    TEXT,
        dim      INTEGER,
        vec      BLOB
      );
    `);
    const now = new Date().toISOString();
    const setMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    setMeta.bind(["format_version", FORMAT_VERSION]); setMeta.step(); setMeta.reset();
    setMeta.bind(["created_at", now]); setMeta.step(); setMeta.reset();
    setMeta.bind(["workspace_kind", (w && w.kind) || "detail"]); setMeta.step(); setMeta.reset();
    const model = (w && w.__vecCache && w.__vecCache.model) || "";
    const dim = (w && w.__vecCache && w.__vecCache.dim) || 0;
    setMeta.bind(["embedding_model", model]); setMeta.step(); setMeta.reset();
    setMeta.bind(["embedding_dim", String(dim)]); setMeta.step(); setMeta.reset();
    setMeta.free();

    const insBlock = db.prepare("INSERT OR REPLACE INTO blocks (block_id, name, note, args_text, content, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
    const insAtt = db.prepare("INSERT INTO attachments (block_id, att_id, name, path, comment) VALUES (?, ?, ?, ?, ?)");
    const insVec = db.prepare("INSERT OR REPLACE INTO vectors (block_id, model, dim, vec) VALUES (?, ?, ?, ?)");

    const argDefs = (w && Array.isArray(w.arguments)) ? w.arguments : [];
    const nodes = (w && w.nodes) || [];
    nodes.forEach((n) => {
      const content = nodeTextOf(w, n);
      insBlock.bind([n.id, n.name || "", n.note || "", argsTextOf(w, n), content, now]);
      insBlock.step(); insBlock.reset();
      (n.attachments || []).forEach((a) => {
        insAtt.bind([n.id, a.id || "", a.name || "", a.path || "", a.comment || ""]);
        insAtt.step(); insAtt.reset();
      });
      if (w.__vecCache) {
        const c = w.__vecCache.map.get(n.id);
        if (c && c.vec) {
          const f32 = new Float32Array(c.vec);
          const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
          insVec.bind([n.id, w.__vecCache.model, f32.length, bytes]);
          insVec.step(); insVec.reset();
        }
      }
    });
    insBlock.free();
    insAtt.free();
    insVec.free();

    const bytes = db.export();
    db.close();
    return bytes;
  }

  // ---------- Чтение vectors.db обратно в кэш workspace ----------

  function readVectorsDb(w, dbBytes) {
    if (!w || !dbBytes || !dbBytes.length) return false;
    return loadSqlJs().then((SQL) => {
      let db;
      try {
        db = new SQL.Database(dbBytes);
      } catch (e) {
        return false;
      }
      let model = "", dim = 0;
      try {
        const res = db.exec("SELECT key, value FROM meta");
        if (res.length) {
          res[0].values.forEach((row) => {
            if (row[0] === "embedding_model") model = String(row[1] || "");
            if (row[0] === "embedding_dim") dim = parseInt(row[1], 10) || 0;
          });
        }
      } catch (e) { /* старый/битый файл без meta */ }
      const cache = (w.__vecCache && w.__vecCache.model === model) ? w.__vecCache : { model: model, dim: dim, map: new Map() };
      cache.model = model;
      cache.dim = dim;
      try {
        const stmt = db.prepare("SELECT block_id, vec FROM vectors");
        while (stmt.step()) {
          const id = stmt.get()[0];
          const blob = stmt.get()[1];
          if (!blob) continue;
          const f32 = new Float32Array(blob.byteLength / 4);
          const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
          for (let i = 0; i < f32.length; i++) f32[i] = view.getFloat32(i * 4, true);
          cache.map.set(id, { text: null, vec: Array.from(f32) });
        }
        stmt.free();
      } catch (e) { /* таблица vectors может отсутствовать */ }
      db.close();
      w.__vecCache = cache;
      return true;
    });
  }

  // ---------- Сборка / разбор zip-архива ----------

  // base64 zip начинается с base64("PK\x03\x04") = "UEsDB"
  function isZipBase64(content) {
    return typeof content === "string" && content.startsWith("UEsD");
  }

  // Гарантирует вектора для всех блоков (сетевой вызов /embeddings).
  // Возвращает {ok, computed, message}.
  async function ensureWorkspaceVectors(w) {
    if (!w || !window.VPMCP || !window.VPMCP.ensureEmbeddings) {
      return { ok: false, message: "MCP-модуль недоступен" };
    }
    try {
      return await window.VPMCP.ensureEmbeddings(w);
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  // Собирает zip-архив сохранения. Возвращает { base64, hasVectors, vectorInfo }.
  async function buildBundle(w, opts) {
    opts = opts || {};
    if (!window.JSZip) {
      // Фолбэк: без JSZip возвращаем старый JSON (сохранение не должно падать)
      return { base64: null, fallbackJson: getExportJson(w), hasVectors: false, vectorInfo: "JSZip недоступен — сохранён прежний JSON-формат" };
    }
    let vectorInfo = "";
    let hasVectors = false;
    if (!opts.skipEmbeddings) {
      const st = await ensureWorkspaceVectors(w);
      if (st && st.ok) {
        hasVectors = st.computed === 0 && w.__vecCache && w.__vecCache.map.size > 0 ? w.__vecCache.map.size > 0 : true;
        vectorInfo = st.computed > 0 ? "вычислено векторов: " + st.computed : "вектора актуальны";
      } else if (st && st.reason === "no-model") {
        vectorInfo = "embedding-модель не выбрана — файл без векторов";
      } else {
        vectorInfo = "векторизация не удалась: " + ((st && st.message) || "ошибка") + " — файл без векторов";
      }
      hasVectors = !!(w.__vecCache && w.__vecCache.map.size > 0);
    }
    const schemeJson = getExportJson(w);
    try {
      const zip = new window.JSZip();
      zip.file("meta.json", JSON.stringify({ format: "visual-planner-bundle", version: FORMAT_VERSION }, null, 2));
      zip.file("scheme.json", schemeJson);
      const dbBytes = await buildVectorsDb(w);
      zip.file("vectors.db", dbBytes);
      const base64 = await zip.generateAsync({ type: "base64", compression: "DEFLATE", compressionOptions: { level: 6 } });
      return { base64: base64, hasVectors: hasVectors, vectorInfo: vectorInfo };
    } catch (e) {
      // Фолбэк на JSON, чтобы пользователь не потерял данные
      return { base64: null, fallbackJson: schemeJson, hasVectors: false, vectorInfo: "Ошибка сборки zip: " + e.message + " — сохранён JSON" };
    }
  }

  function getExportJson(w) {
    if (typeof getWorkspaceExportData === "function") {
      return getWorkspaceExportData(w);
    }
    return JSON.stringify({ name: w.name, nodes: w.nodes, connections: w.edges, subgraphs: w.subgraphs }, null, 2);
  }

  // Разбирает base64 zip-архива. Возвращает { scheme, vectorsDb (bytes|null), info }.
  async function parseBundleBase64(b64) {
    if (!window.JSZip) throw new Error("JSZip недоступен");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const zip = await window.JSZip.loadAsync(bytes);
    const schemeFile = zip.file("scheme.json");
    if (!schemeFile) {
      // zip без scheme.json — не наш формат
      throw new Error("в архиве нет scheme.json");
    }
    const schemeText = await schemeFile.async("string");
    const scheme = JSON.parse(schemeText);
    let vectorsDb = null;
    const dbFile = zip.file("vectors.db");
    if (dbFile) {
      vectorsDb = await dbFile.async("uint8array");
    }
    return { scheme: scheme, vectorsDb: vectorsDb };
  }

  // После importWorkspaceData: загрузить вектора в кэш нового workspace.
  function attachVectorsToWorkspace(w, vectorsDbBytes) {
    if (!w || !vectorsDbBytes) return Promise.resolve(false);
    return readVectorsDb(w, vectorsDbBytes).catch(() => false);
  }

  // Сборка zip-архива из ГОТОВОЙ строки JSON схемы (например, для фреймов
  // сборки, контент которых собирается своим сериализатором).
  // vecSource — объект {nodes, arguments, __vecCache} для базы векторов.
  async function buildBundleFromJson(schemeJsonStr, vecSource) {
    let vectorInfo = "";
    try {
      const zip = new window.JSZip();
      zip.file("meta.json", JSON.stringify({ format: "visual-planner-bundle", version: FORMAT_VERSION }, null, 2));
      zip.file("scheme.json", schemeJsonStr);
      const dbBytes = await buildVectorsDb(vecSource || {});
      zip.file("vectors.db", dbBytes);
      const base64 = await zip.generateAsync({ type: "base64", compression: "DEFLATE", compressionOptions: { level: 6 } });
      return { base64: base64, hasVectors: !!(vecSource && vecSource.__vecCache && vecSource.__vecCache.map && vecSource.__vecCache.map.size > 0), vectorInfo: vectorInfo };
    } catch (e) {
      return { base64: null, fallbackJson: schemeJsonStr, hasVectors: false, vectorInfo: "Ошибка сборки zip: " + e.message + " — сохранён JSON" };
    }
  }

  // Низкоуровневая запись: zip (base64) из сырого объекта схемы.
  // vectorsDbBytes — ранее прочитанные байты vectors.db (переиспользуются).
  async function writeBundleBytes(data, vectorsDbBytes) {
    const zip = new window.JSZip();
    zip.file("meta.json", JSON.stringify({ format: "visual-planner-bundle", version: FORMAT_VERSION }, null, 2));
    zip.file("scheme.json", JSON.stringify(data, null, 2));
    let dbBytes = vectorsDbBytes;
    if (!dbBytes || !dbBytes.length) {
      dbBytes = await buildVectorsDb(data || {});
    }
    zip.file("vectors.db", dbBytes);
    return await zip.generateAsync({ type: "base64", compression: "DEFLATE", compressionOptions: { level: 6 } });
  }

  window.VPFileFormat = {
    FORMAT_VERSION: FORMAT_VERSION,
    isZipBase64: isZipBase64,
    buildBundle: buildBundle,
    buildBundleFromJson: buildBundleFromJson,
    writeBundleBytes: writeBundleBytes,
    parseBundleBase64: parseBundleBase64,
    attachVectorsToWorkspace: attachVectorsToWorkspace,
    ensureWorkspaceVectors: ensureWorkspaceVectors,
    buildVectorsDb: buildVectorsDb,
    readVectorsDb: readVectorsDb,
    loadSqlJs: loadSqlJs,
  };
})();
