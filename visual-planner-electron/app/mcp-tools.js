// ============================================================
// Visual Planner v0.6.0b — MCP: инструменты нейросети для работы со схемами
// ============================================================
// Настоящий протокол инструментальных вызовов (MCP-подобный):
// нейросеть вызывает инструменты тегом tool_call (в угловых скобках), приложение
// исполняет их и возвращает результат следующим сообщением
// <tool_results>. Нейросеть НИКОГДА не указывает координаты блоков —
// только тип расположения (pattern + modifier); все линейные величины
// вычисляет движок раскладки.
//
// Инструменты предоставляют графовый доступ к схеме по мотивам
// подходов организации графов знаний (GraphRAG, LightRAG, Graphiti):
//   - обзор схемы вместо полной выгрузки (упрощённый состав);
//   - навигация по «рукопожатиям» (k-hop окрестности от блока);
//   - поиск: текстовый / векторный / гибридный (RRF-слияние);
//   - счётчики перед выборкой (count-then-fetch);
//   - подграфы как ограничители области выборки;
//   - фильтры-аргументы блоков + спец-фильтр согласования (3 состояния);
//   - пути между двумя блоками («через какие элементы есть связь»);
//   - ссылки на приложенные документы хранятся отдельно, нейросеть
//     получает прямые пути к файлам для будущих harness-агентов.
// ============================================================

(function () {
  "use strict";

  const LIMIT_DEFAULT = 20;
  const LIMIT_MAX = 100;
  const OVERVIEW_BLOCKS_MAX = 80;
  const NEIGHBORHOOD_MAX = 120;
  const RRK = 60; // k для Reciprocal Rank Fusion

  // ---------- Вспомогательные ----------

  function currentWs() {
    if (typeof ws === "function") return ws();
    return null;
  }

  function argDefsOf(w) {
    return (w && Array.isArray(w.arguments)) ? w.arguments : [];
  }

  // Текст «Фильтр: значение» для векторизации и поиска
  function argsTextOf(node, argDefs) {
    if (!node.args) return "";
    const parts = [];
    (argDefs || []).forEach((def) => {
      const v = node.args[def.id];
      if (v === undefined || v === null || v === "") return;
      if (def.type === "bool") {
        if (v === true) parts.push(def.name + ": да");
      } else {
        parts.push(def.name + ": " + String(v));
      }
    });
    return parts.join("; ");
  }

  // Полный текст для векторизации: название + комментарий + «Фильтр: значение»
  function contentTextOf(node, argDefs) {
    const parts = [node.name || ""];
    if (node.note) parts.push(node.note);
    const at = argsTextOf(node, argDefs);
    if (at) parts.push(at);
    return parts.join("\n");
  }

  // Разрешение области инструментов: корень сборки или фрейм (scheme/frame).
  function resolveScope(frameRef) {
    const root = currentWs();
    if (!root) return { error: "нет активной схемы" };
    if (!frameRef) return { data: root, label: null };
    const norm = (s) => String(s || "").trim().toLowerCase();
    const r = norm(frameRef);
    const frames = root.kind === "assembly" ? (root.frames || []) : [];
    const byBasename = (p) => {
      const parts = String(p || "").split(/[\\/]/);
      return parts[parts.length - 1] || "";
    };
    let f = frames.find((x) => norm(x.id) === r) ||
      frames.find((x) => norm(x.name) === r) ||
      frames.find((x) => norm(x.path) === r) ||
      frames.find((x) => norm(byBasename(x.path)) === r);
    if (!f) {
      for (const outer of frames) {
        if (outer.kind !== "assembly" || !outer.data) continue;
        const nested = outer.data.frames || [];
        const nf = nested.find((x) => norm(x.id) === r || norm(x.name) === r || norm(byBasename(x.path)) === r);
        if (nf) { f = nf; break; }
      }
    }
    if (!f) return { error: "фрейм не найден: " + frameRef };
    if (!f.data) return { error: "фрейм ещё не загружен: " + frameRef };
    return { data: f.data, label: f.name || f.id };
  }

  function compactNode(n) {
    return { id: n.id, name: n.name, shape: n.shape };
  }

  // ---------- Согласование действий нейросети (3 состояния) ----------

  function coordinationStats(data) {
    let pending = 0, approved = 0, rejected = 0;
    (data.nodes || []).forEach((n) => {
      if (n.coordination === "pending") pending++;
      else if (n.coordination === "approved") approved++;
      else if (n.coordination === "rejected") rejected++;
    });
    return { pending: pending, approved: approved, rejected: rejected };
  }

  function setCoordination(data, ids, state) {
    let n = 0;
    (ids || []).forEach((id) => {
      const node = (data.nodes || []).find((x) => x.id === id);
      if (!node) return;
      if (state) node.coordination = state;
      else delete node.coordination;
      n++;
    });
    return n;
  }

  // Активация спец-фильтра «согласование» (может включить ТОЛЬКО нейросеть
  // через инструмент request_user_review): показывать блоки, ждущие ответа.
  function activateCoordinationFilter() {
    try {
      if (typeof filterState !== "undefined" && filterState) {
        filterState.mode = "show";
        filterState.rule1 = { kind: "coord", states: ["pending"] };
        if (typeof rebuildFilterPanel === "function") rebuildFilterPanel();
        if (typeof applyFilterGhosts === "function") applyFilterGhosts();
        if (typeof updateFilterCount === "function") updateFilterCount();
      }
    } catch (e) { /* фильтр недоступен — не критично */ }
  }

  function refreshScheme() {
    if (typeof markUnsaved === "function") markUnsaved();
    if (typeof saveState === "function") saveState();
    if (typeof renderGraph === "function") renderGraph();
    if (typeof updatePanel === "function") updatePanel();
    if (typeof renderGantt === "function") renderGantt();
    if (typeof applyFilterGhosts === "function") applyFilterGhosts();
    if (typeof updateFilterCount === "function") updateFilterCount();
  }

  function pushUndoPoint() {
    if (typeof pushUndo === "function") {
      try { pushUndo({ isAi: true, aiTimestamp: Date.now() }); } catch (e) { /* ignore */ }
    }
  }

  // ---------- Поиск: текстовый ----------

  function tokenize(q) {
    return String(q || "")
      .toLowerCase()
      .split(/[^a-zа-яё0-9]+/)
      .filter((t) => t.length > 1);
  }

  // Взвешенный рейтинг по полям: имя(3) > примечание(2) > фильтры(1.5)
  function textScores(query, docs) {
    const tokens = tokenize(query);
    if (!tokens.length) return docs.map((d) => ({ doc: d, score: 0 }));
    const results = docs.map((d) => {
      const name = String(d.name || "").toLowerCase();
      const note = String(d.note || "").toLowerCase();
      const args = String(d.argsText || "").toLowerCase();
      let score = 0;
      const matched = [];
      tokens.forEach((t) => {
        if (name.indexOf(t) >= 0) {
          score += name === t ? 6 : 3;
          matched.push("имя");
        }
        if (note.indexOf(t) >= 0) {
          score += 2;
          matched.push("комментарий");
        }
        if (args.indexOf(t) >= 0) {
          score += 1.5;
          matched.push("фильтры");
        }
      });
      return { doc: d, score: score, matched: matched.length ? Array.from(new Set(matched)).join(", ") : null };
    });
    return results;
  }

  // ---------- Поиск: векторный ----------

  async function embedBatch(texts, settings) {
    const baseUrl = settings.apiUrl.replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    if (settings.apiKey) headers["Authorization"] = "Bearer " + settings.apiKey;
    const out = [];
    const B = 16;
    for (let i = 0; i < texts.length; i += B) {
      const slice = texts.slice(i, i + B);
      const resp = await fetch(baseUrl + "/embeddings", {
        method: "POST",
        headers: headers,
        body: JSON.stringify({ model: settings.modelEmbed, input: slice }),
      });
      if (!resp.ok) {
        const t = await resp.text().catch(() => "");
        throw new Error("HTTP " + resp.status + (t ? ": " + t.substring(0, 120) : ""));
      }
      const j = await resp.json();
      const arr = ((j.data || [])).map((d) => d.embedding);
      if (arr.length !== slice.length) {
        throw new Error("сервер вернул " + arr.length + " векторов из " + slice.length);
      }
      out.push.apply(out, arr);
    }
    return out;
  }

  // Гарантирует наличие векторов у всех блоков активной схемы.
  // Кэш: w.__vecCache = { model, dim, map: Map(id -> {text, vec}) }
  async function ensureEmbeddings(w) {
    const settings = typeof getAiSettings === "function" ? getAiSettings() : {};
    const model = settings.modelEmbed;
    if (!model || !settings.apiUrl) {
      return { ok: false, reason: "no-model", message: "Embedding-модель не выбрана в настройках нейросети (⚙)" };
    }
    if (!w.__vecCache || w.__vecCache.model !== model) {
      w.__vecCache = { model: model, dim: 0, map: new Map() };
    }
    const argDefs = argDefsOf(w);
    const docs = (w.nodes || []).map((n) => ({
      id: n.id,
      text: contentTextOf(n, argDefs),
    }));
    const cache = w.__vecCache;
    const missing = docs.filter((d) => {
      const c = cache.map.get(d.id);
      return !c || c.text !== d.text;
    });
    // Блоки, исчезнувшие из схемы
    const idSet = new Set(docs.map((d) => d.id));
    Array.from(cache.map.keys()).forEach((k) => {
      if (!idSet.has(k)) cache.map.delete(k);
    });
    if (missing.length === 0) return { ok: true, computed: 0 };
    let vecs;
    try {
      vecs = await embedBatch(missing.map((d) => d.text), settings);
    } catch (e) {
      return { ok: false, reason: "embed-error", message: "Ошибка /embeddings: " + e.message };
    }
    const dim = vecs[0] ? vecs[0].length : 0;
    if (!dim) return { ok: false, reason: "embed-error", message: "пустой вектор от сервера" };
    if (cache.dim && cache.dim !== dim) {
      cache.map.clear();
    }
    cache.dim = dim;
    missing.forEach((d, i) => {
      cache.map.set(d.id, { text: d.text, vec: vecs[i] });
    });
    return { ok: true, computed: missing.length, dim: dim };
  }

  function cosine(a, b) {
    let s = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      s += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    if (!na || !nb) return 0;
    return s / Math.sqrt(na * nb);
  }

  async function vectorSearch(query, docs, w) {
    const st = await ensureEmbeddings(w);
    if (!st.ok) return { ok: false, message: st.message, fallback: st.reason === "no-model" };
    let qvec;
    try {
      const settings = getAiSettings();
      qvec = (await embedBatch([query], settings))[0];
    } catch (e) {
      return { ok: false, message: "Ошибка векторизации запроса: " + e.message };
    }
    const cache = w.__vecCache;
    const scored = docs.map((d) => {
      const c = cache.map.get(d.id);
      return { doc: d, score: c ? cosine(qvec, c.vec) : 0, hasVec: !!c };
    });
    scored.sort((a, b) => b.score - a.score);
    return { ok: true, scored: scored };
  }

  // ---------- Фильтры (совпадение блока с фильтрами) ----------

  function numMatch(v, val) {
    if (v === undefined || v === null || v === "") return false;
    const num = Number(v);
    if (!Number.isFinite(num)) return false;
    if (typeof val === "number") return num === val;
    if (val && typeof val === "object") {
      const min = val.min !== undefined ? Number(val.min) : -Infinity;
      const max = val.max !== undefined ? Number(val.max) : Infinity;
      return num >= min && num <= max;
    }
    const s = String(val).trim();
    let m = /^(>=|<=|>|<|=)\s*(-?\d+(?:\.\d+)?)$/.exec(s);
    if (m) {
      const x = Number(m[2]);
      switch (m[1]) {
        case ">": return num > x;
        case "<": return num < x;
        case ">=": return num >= x;
        case "<=": return num <= x;
        default: return num === x;
      }
    }
    m = /^(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)$/.exec(s);
    if (m) {
      return num >= Number(m[1]) && num <= Number(m[2]);
    }
    return num === Number(s);
  }

  // Поддерживаемые ключи filters: id/имя аргумента схемы, "coordination",
  // "shape", "has_note", "has_attachments", "in_gantt", "subgraph".
  function matchFilters(node, filters, argDefs) {
    if (!filters || typeof filters !== "object") return true;
    const keys = Object.keys(filters);
    for (const key of keys) {
      const val = filters[key];
      if (val === undefined) continue;
      if (key === "coordination") {
        const st = node.coordination || null;
        const want = val === true ? "approved" : val === false ? "rejected" : String(val || "").toLowerCase();
        if (want === "pending" || want === "null" || want === "none") {
          if (st !== "pending") return false;
        } else if (want === "approved" || want === "1") {
          if (st !== "approved") return false;
        } else if (want === "rejected" || want === "0") {
          if (st !== "rejected") return false;
        } else if (want === "any") {
          if (!st) return false;
        } else {
          if (st !== want) return false;
        }
        continue;
      }
      if (key === "shape") {
        if (node.shape !== val) return false;
        continue;
      }
      if (key === "has_note") {
        const has = !!(node.note && String(node.note).trim());
        if (has !== !!val) return false;
        continue;
      }
      if (key === "has_attachments") {
        const has = !!(node.attachments && node.attachments.length);
        if (has !== !!val) return false;
        continue;
      }
      if (key === "in_gantt") {
        if (!!node.inGantt !== !!val) return false;
        continue;
      }
      if (key === "subgraph") {
        const sg = (node.subgraphId || "") ;
        const ref = String(val).toLowerCase();
        if (sg.toLowerCase() !== ref) return false;
        continue;
      }
      const def = argDefs.find((d) => d.id === key || d.name === key);
      if (!def) return false; // неизвестный ключ фильтра — совпадений нет
      const v = node.args ? node.args[def.id] : undefined;
      if (def.type === "bool") {
        if (!!v !== !!val) return false;
      } else if (def.type === "num") {
        if (!numMatch(v, val)) return false;
      } else {
        if (val === null) {
          if (v !== undefined && v !== null && v !== "") return false;
        } else if (Array.isArray(val)) {
          const wanted = val.map((x) => String(x).toLowerCase());
          if (wanted.indexOf(String(v === undefined || v === null ? "" : v).toLowerCase()) < 0) return false;
        } else {
          if (String(v === undefined || v === null ? "" : v).toLowerCase() !== String(val).toLowerCase()) return false;
        }
      }
    }
    return true;
  }

  function applyFilters(docs, filters, argDefs) {
    if (!filters) return docs;
    return docs.filter((d) => matchFilters(d.node, filters, argDefs));
  }

  // ---------- Граф: окрестности и пути ----------

  function edgesOf(data) {
    return data.edges || [];
  }

  function neighborsOf(data, id) {
    const out = [];
    edgesOf(data).forEach((e) => {
      if (e.from === id) out.push({ id: e.to, dir: "out", label: e.label || "", edge: e });
      else if (e.to === id) out.push({ id: e.from, dir: "in", label: e.label || "", edge: e });
    });
    return out;
  }

  // BFS по «рукопожатиям» (undirected обход, направление связей сохраняется)
  function neighborhood(data, centerId, depth, maxBlocks) {
    const nodeById = {};
    (data.nodes || []).forEach((n) => { nodeById[n.id] = n; });
    const hops = new Map([[centerId, 0]]);
    const via = new Map([[centerId, null]]);
    const queue = [centerId];
    let truncated = false;
    while (queue.length) {
      const cur = queue.shift();
      const h = hops.get(cur);
      if (h >= depth) continue;
      neighborsOf(data, cur).forEach((nb) => {
        if (hops.has(nb.id)) return;
        if (hops.size >= maxBlocks) { truncated = true; return; }
        hops.set(nb.id, h + 1);
        via.set(nb.id, { from: cur, dir: nb.dir, label: nb.label });
        queue.push(nb.id);
      });
    }
    const blocks = Array.from(hops.keys())
      .filter((id) => nodeById[id])
      .map((id) => {
        const n = nodeById[id];
        return {
          id: n.id,
          name: n.name,
          shape: n.shape,
          hops: hops.get(id),
          via: via.get(id) ? (via.get(id).from + " " + (via.get(id).dir === "out" ? "→" : "←") + " " + n.id + (via.get(id).label ? " (" + via.get(id).label + ")" : "")) : null,
        };
      });
    const ids = new Set(hops.keys());
    const edges = edgesOf(data)
      .filter((e) => ids.has(e.from) && ids.has(e.to))
      .map((e) => ({ from: e.from, to: e.to, label: e.label || "" }));
    return { blocks: blocks, edges: edges, truncated: truncated };
  }

  // Пути между двумя блоками (через какие элементы есть связь)
  function findPaths(data, fromId, toId, maxPaths, maxDepth) {
    const direct = edgesOf(data)
      .filter((e) => (e.from === fromId && e.to === toId) || (e.from === toId && e.to === fromId))
      .map((e) => ({ from: e.from, to: e.to, label: e.label || "" }));
    // BFS от from, запоминаем родителей
    const prev = new Map([[fromId, null]]);
    const queue = [fromId];
    let found = [];
    while (queue.length && found.length < maxPaths) {
      const cur = queue.shift();
      const h = pathDepth(prev, cur);
      if (h >= maxDepth) continue;
      for (const nb of neighborsOf(data, cur)) {
        if (prev.has(nb.id)) continue;
        prev.set(nb.id, { node: cur, dir: nb.dir, label: nb.label });
        if (nb.id === toId) {
          found.push(reconstruct(prev, toId));
          if (found.length >= maxPaths) break;
        }
        queue.push(nb.id);
      }
    }
    return { direct: direct, paths: found };
  }

  function pathDepth(prev, id) {
    let d = 0, cur = id;
    while (cur && prev.get(cur)) { d++; cur = prev.get(cur).node; }
    return d;
  }

  function reconstruct(prev, targetId) {
    const chain = [];
    let cur = targetId;
    while (cur && prev.get(cur)) {
      chain.unshift({ id: cur, dir: prev.get(cur).dir, label: prev.get(cur).label });
      cur = prev.get(cur).node;
    }
    chain.unshift({ id: cur, dir: null, label: null });
    const nodeIds = chain.map((c) => c.id);
    const edges = [];
    for (let i = 1; i < chain.length; i++) {
      const a = chain[i - 1].id, b = chain[i].id;
      edges.push({ from: chain[i].dir === "in" ? b : a, to: chain[i].dir === "in" ? a : b, label: chain[i].label || "" });
    }
    return { length: nodeIds.length - 1, path: nodeIds, edges: edges };
  }

  // ---------- Документы блоков (для поиска) ----------

  function docsOf(data) {
    const argDefs = argDefsOf(data);
    return (data.nodes || []).map((n) => ({
      id: n.id,
      node: n,
      name: n.name,
      note: n.note || "",
      argsText: argsTextOf(n, argDefs),
      shape: n.shape,
    }));
  }

  // ============================================================
  // Реестр MCP-инструментов
  // ============================================================

  const TOOLS = {};

  // 1. Обзор схемы (упрощённый состав вместо полного кода сохранения)
  TOOLS.scheme_overview = {
    description: "Упрощённый состав схемы: счётчики, список блоков (id + имя, БЕЗ координат), подграфы, доступные фильтры-аргументы, состояние согласования. Для сборок — список фреймов. Первый вызов при работе со схемой.",
    args: { frame: "строка, опционально — id/имя фрейма сборки" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const argDefs = argDefsOf(w);
      const nodes = w.nodes || [];
      const notes = nodes.filter((n) => n.shape === "note").length;
      const subgraphs = (w.subgraphs || []).map((s) => ({
        id: s.id, name: s.name, blocks: (s.nodeIds || []).length, collapsed: !!s.collapsed,
      }));
      const coord = coordinationStats(w);
      const overview = {
        name: w.name || "",
        kind: w.kind || "detail",
        counts: { blocks: nodes.length - notes, notes: notes, connections: (w.edges || []).length, subgraphs: subgraphs.length },
        subgraphs: subgraphs,
        arguments: argDefs.map((d) => ({ id: d.id, name: d.name, type: d.type })),
        coordination: coord,
        gantt: w.ganttConfig || null,
      };
      if (nodes.length <= OVERVIEW_BLOCKS_MAX) {
        overview.blocks = nodes.map((n) => ({ id: n.id, name: n.name, shape: n.shape }));
        overview.connections = (w.edges || []).map((e) => e.from + (e.arrowEnd === "arrow" ? " → " : " - ") + e.to + (e.label ? " [" + e.label + "]" : ""));
      } else {
        overview.blocks = null;
        overview.hint = "Блоков " + nodes.length + " — список не приложен. Используйте search_blocks / count_blocks / get_neighborhood / get_subgraph.";
        overview.sample = nodes.slice(0, 40).map((n) => ({ id: n.id, name: n.name, shape: n.shape }));
      }
      if (w.kind === "assembly") {
        overview.frames = (w.frames || []).map((f) => ({
          id: f.id, name: f.name, kind: f.kind,
          blocks: f.data ? (f.data.nodes || []).length : null,
          collapsed: !!f.collapsed,
        }));
      }
      return overview;
    },
  };

  // 2. Детали конкретных блоков
  TOOLS.get_blocks = {
    description: "Полные сведения указанных блоков: имя, примечание, todos, значения фильтров, ССЫЛКИ НА ПРИЛОЖЕННЫЕ ФАЙЛЫ (пути attachments), связи, подграф, канбан, гант-сроки. Возвращает только запрошенные блоки.",
    args: { ids: "массив id блоков (1-20)", frame: "строка, опционально — фрейм сборки" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const argDefs = argDefsOf(w);
      const ids = Array.isArray(args.ids) ? args.ids.slice(0, 20) : [];
      const out = [];
      const missing = [];
      ids.forEach((rawId) => {
        const n = (w.nodes || []).find((x) => x.id === rawId);
        if (!n) { missing.push(rawId); return; }
        const conns = edgesOf(w)
          .filter((e) => e.from === n.id || e.to === n.id)
          .map((e) => ({
            dir: e.from === n.id ? "out" : "in",
            other: e.from === n.id ? e.to : e.from,
            label: e.label || "",
            freeze: !!e.freeze,
          }));
        const sg = (w.subgraphs || []).find((s) => (s.nodeIds || []).indexOf(n.id) >= 0);
        out.push({
          id: n.id,
          name: n.name,
          shape: n.shape,
          fill: n.fill || null,
          note: n.note || "",
          todos: (n.todos || []).map((t) => ({ text: t.text, done: !!t.done, priority: !!t.priority })),
          args: n.args || {},
          attachments: (n.attachments || []).map((a) => ({ name: a.name, path: a.path, comment: a.comment || "" })),
          connections: conns,
          subgraph: sg ? sg.id + " «" + sg.name + "»" : null,
          kanban_column: n.kanbanColumn || null,
          gantt: n.inGantt === false ? null : { start: n.ganttStart, duration: n.ganttDuration },
          coordination: n.coordination || null,
        });
      });
      return { ok: true, frame: scope.label, blocks: out, missing: missing };
    },
  };

  // 3. Окрестность по «рукопожатиям»
  TOOLS.get_neighborhood = {
    description: "Часть схемы в радиусе n «рукопожатий» (связей) от заданного блока: блоки с числом шагов и через кого найдены, внутренние связи. Для изучения локального контекста вокруг блока.",
    args: { block_id: "id центрального блока", depth: "число рукопожатий 1-6 (по умолчанию 1)", max_blocks: "предел блоков (по умолчанию 40)", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const depth = Math.max(1, Math.min(6, Number(args.depth) || 1));
      const maxBlocks = Math.max(2, Math.min(NEIGHBORHOOD_MAX, Number(args.max_blocks) || 40));
      const center = (w.nodes || []).find((x) => x.id === args.block_id);
      if (!center) return { error: "блок не найден: " + args.block_id };
      const nb = neighborhood(w, center.id, depth, maxBlocks);
      return {
        ok: true,
        frame: scope.label,
        center: { id: center.id, name: center.name },
        depth: depth,
        truncated: nb.truncated,
        blocks: nb.blocks,
        edges: nb.edges,
      };
    },
  };

  // 4. Подграф как ограничитель выборки
  TOOLS.get_subgraph = {
    description: "Часть схемы, ограниченная подграфом (группой): все его блоки и связи внутри него. Подграф ищется по id или точному имени.",
    args: { ref: "id или имя подграфа", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const ref = String(args.ref || "").trim().toLowerCase();
      const sg = (w.subgraphs || []).find((s) => String(s.id).toLowerCase() === ref || String(s.name).toLowerCase() === ref);
      if (!sg) {
        const avail = (w.subgraphs || []).map((s) => s.id + " «" + s.name + "»");
        return { error: "подграф не найден: " + args.ref, available: avail };
      }
      const ids = new Set(sg.nodeIds || []);
      const blocks = (w.nodes || []).filter((n) => ids.has(n.id)).map((n) => {
        const o = compactNode(n);
        o.coordination = n.coordination || null;
        return o;
      });
      const internal = edgesOf(w).filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => ({ from: e.from, to: e.to, label: e.label || "" }));
      const external = edgesOf(w).filter((e) => (ids.has(e.from) !== ids.has(e.to))).length;
      return { ok: true, frame: scope.label, subgraph: { id: sg.id, name: sg.name, collapsed: !!sg.collapsed }, blocks: blocks, internal_edges: internal, external_edges: external };
    },
  };

  // 5. Поиск блоков
  TOOLS.search_blocks = {
    description: "Поиск блоков: mode='text' (по подстрокам в имени/комментарии/фильтрах), mode='vector' (семантический, требует embedding-модель), mode='hybrid' (рекомендуется: слияние обоих по RRF). Совместимо с filters. Возвращает id блоков с оценками релевантности.",
    args: {
      query: "строка поиска",
      mode: "'text' | 'vector' | 'hybrid' (по умолчанию 'hybrid')",
      filters: "объект: {id_аргумента: значение, coordination: 'pending'|'approved'|'rejected'|'any', shape: ..., has_note: true, has_attachments: true, in_gantt: true, subgraph: 's1'}",
      limit: "сколько вернуть (по умолчанию 20, максимум 100)",
      offset: "смещение для постраничного чтения",
      frame: "строка, опционально",
    },
    fn: async function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const argDefs = argDefsOf(w);
      const docs = applyFilters(docsOf(w), args.filters, argDefs);
      const limit = Math.max(1, Math.min(LIMIT_MAX, Number(args.limit) || LIMIT_DEFAULT));
      const offset = Math.max(0, Number(args.offset) || 0);
      const mode = String(args.mode || "hybrid").toLowerCase();
      const query = String(args.query || "").trim();

      let ranked = [];
      let modeNote = null;
      if (mode === "vector" || (mode === "hybrid" && query)) {
        if (!query) return { error: "для векторного/гибридного поиска нужен query" };
        const vs = await vectorSearch(query, docs, w);
        if (vs.ok) {
          if (mode === "vector") {
            ranked = vs.scored.map((s) => ({ doc: s.doc, score: Math.round(s.score * 1000) / 1000, why: "cosine=" + s.score.toFixed(3) }));
          } else {
            // Гибрид: RRF-слияние текстового и векторного рейтингов
            const ts = textScores(query, docs).slice().sort((a, b) => b.score - a.score);
            const rrf = new Map();
            vs.scored.forEach((s, i) => {
              const cur = rrf.get(s.doc.id) || { doc: s.doc, score: 0, vecRank: null, txtRank: null };
              cur.score += 1 / (RRK + i);
              cur.vecRank = i + 1;
              rrf.set(s.doc.id, cur);
            });
            ts.forEach((s, i) => {
              if (!s.score) return;
              const cur = rrf.get(s.doc.id) || { doc: s.doc, score: 0, vecRank: null, txtRank: null };
              cur.score += 1 / (RRK + i);
              cur.txtRank = i + 1;
              rrf.set(s.doc.id, cur);
            });
            ranked = Array.from(rrf.values()).map((r) => ({
              doc: r.doc,
              score: Math.round(r.score * 1000) / 1000,
              why: "vec#" + (r.vecRank || "-") + " txt#" + (r.txtRank || "-"),
            }));
          }
        } else {
          modeNote = "векторный поиск недоступен (" + vs.message + ") — использован текстовый";
          ranked = textScores(query, docs).filter((s) => s.score > 0).sort((a, b) => b.score - a.score)
            .map((s) => ({ doc: s.doc, score: s.score, why: s.matched }));
        }
      } else {
        ranked = textScores(query, docs).sort((a, b) => b.score - a.score)
          .map((s) => ({ doc: s.doc, score: s.score, why: s.matched }));
      }
      ranked.sort((a, b) => b.score - a.score);
      const total = ranked.length;
      const page = ranked.slice(offset, offset + limit).map((r) => {
        const b = { id: r.doc.id, name: r.doc.name, shape: r.doc.shape, score: r.score, why: r.why };
        if (r.doc.note) b.note_preview = String(r.doc.note).slice(0, 120);
        return b;
      });
      const res = {
        ok: true,
        frame: scope.label,
        mode: modeNote ? mode + " → text" : mode,
        total: total,
        offset: offset,
        returned: page.length,
        blocks: page,
      };
      if (modeNote) res.note = modeNote;
      if (total > offset + limit) {
        res.hint = "Найдено " + total + " — показаны " + offset + ".." + (offset + page.length) + ". Уточните filters или используйте offset.";
      }
      return res;
    },
  };

  // 6. Счётчик перед выборкой (count-then-fetch)
  TOOLS.count_blocks = {
    description: "Количество блоков, соответствующих запросу/фильтрам, БЕЗ передачи самих блоков. Вызывайте перед search_blocks, чтобы оценить, насколько сильно нужно фильтровать.",
    args: { query: "строка поиска (опционально)", filters: "объект фильтров (опционально)", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const argDefs = argDefsOf(w);
      const docs = applyFilters(docsOf(w), args.filters, argDefs);
      const q = String(args.query || "").trim();
      let total = docs.length;
      if (q) {
        total = textScores(q, docs).filter((s) => s.score > 0).length;
      }
      return { ok: true, frame: scope.label, total: total, all_blocks: (w.nodes || []).length };
    },
  };

  // 7. Какие фильтры есть в схеме
  TOOLS.get_filters = {
    description: "Список всех фильтров, доступных в схеме: аргументы блоков (id, имя, тип, варианты значений + сколько блоков на каждое значение), спец-фильтр согласования (3 состояния), подграфы, формы блоков, счётчики вложений и гант-дат.",
    args: { frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const argDefs = argDefsOf(w);
      const nodes = w.nodes || [];
      const argList = argDefs.map((d) => {
        const def = { id: d.id, name: d.name, type: d.type };
        if (d.type === "bool") {
          def.set_true = nodes.filter((n) => n.args && n.args[d.id] === true).length;
        } else if (d.type === "num") {
          const vals = nodes.map((n) => (n.args ? Number(n.args[d.id]) : NaN)).filter((v) => Number.isFinite(v));
          if (vals.length) {
            def.min = Math.min.apply(null, vals);
            def.max = Math.max.apply(null, vals);
          }
          def.set_count = vals.length;
        } else {
          def.values = {};
          nodes.forEach((n) => {
            const v = n.args ? n.args[d.id] : undefined;
            if (v !== undefined && v !== null && v !== "") {
              def.values[String(v)] = (def.values[String(v)] || 0) + 1;
            }
          });
        }
        return def;
      });
      const shapes = {};
      nodes.forEach((n) => { shapes[n.shape] = (shapes[n.shape] || 0) + 1; });
      const ganttBlocks = nodes.filter((n) => n.inGantt !== false).length;
      const ganttStarts = nodes.filter((n) => n.inGantt !== false).map((n) => n.ganttStart || 0);
      return {
        ok: true,
        frame: scope.label,
        arguments: argList,
        coordination: coordinationStats(w),
        coordination_hint: "coordination — спец-фильтр согласования действий нейросети: pending (NULL, ждёт ответа пользователя), approved (1, одобрено), rejected (0, отклонено). Устанавливается только инструментом request_user_review.",
        subgraphs: (w.subgraphs || []).map((s) => ({ id: s.id, name: s.name, blocks: (s.nodeIds || []).length })),
        shapes: shapes,
        blocks_with_attachments: nodes.filter((n) => n.attachments && n.attachments.length).length,
        blocks_with_gantt_dates: ganttBlocks,
        gantt_start_range: ganttBlocks ? { min: Math.min.apply(null, ganttStarts), max: Math.max.apply(null, ganttStarts) } : null,
        kanban_columns: ((w.kanbanConfig && w.kanbanConfig.columns) || []).map((c) => ({ id: c.id, name: c.name })),
      };
    },
  };

  // 8. Добавить/изменить фильтр у блоков
  TOOLS.set_block_args = {
    description: "Добавить значение фильтра (аргумента схемы) одному или нескольким блокам. Для bool-аргументов — true/false; num — число, диапазон '5..10' или '>5'; text — строка (или null чтобы снять).",
    args: { block_ids: "массив id блоков", arg_id: "id или имя аргумента (см. get_filters)", value: "значение; null — снять значение", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const argDefs = argDefsOf(w);
      const def = argDefs.find((d) => d.id === args.arg_id || d.name === args.arg_id);
      if (!def) {
        return { error: "аргумент не найден: " + args.arg_id, available: argDefs.map((d) => d.id + " " + d.name + " (" + d.type + ")") };
      }
      const ids = Array.isArray(args.block_ids) ? args.block_ids : [];
      let updated = 0;
      const unknown = [];
      ids.forEach((id) => {
        const n = (w.nodes || []).find((x) => x.id === id);
        if (!n) { unknown.push(id); return; }
        if (!n.args) n.args = {};
        let v = args.value;
        if (v === undefined) v = null;
        if (def.type === "bool") v = !!v;
        else if (def.type === "num" && v !== null) v = Number(v);
        else if (v !== null) v = String(v);
        if (v === null || v === "") delete n.args[def.id];
        else n.args[def.id] = v;
        updated++;
      });
      if (updated) {
        pushUndoPoint();
        refreshScheme();
      }
      return { ok: true, frame: scope.label, arg: def.id + " «" + def.name + "»", updated: updated, unknown_ids: unknown };
    },
  };

  // 9. Запрос согласования у пользователя (спец-фильтр, только для нейросети)
  TOOLS.request_user_review = {
    description: "Пометить блоки как требующие согласования с пользователем: им присваивается состояние NULL (pending) спец-фильтра. Пользователь увидит эти блоки выделенными (остальные — призраки) и выставит одобрение (1/approved) или отклонение (0/rejected), свои комментарии добавит в примечания блоков. На следующем шаге прочитайте результаты инструментом get_review_results.",
    args: { block_ids: "массив id блоков на согласование", comment: "строка — что именно должен проверить пользователь", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const ids = Array.isArray(args.block_ids) ? args.block_ids : [];
      if (!ids.length) return { error: "пустой список block_ids" };
      pushUndoPoint();
      const n = setCoordination(w, ids, "pending");
      if (n) refreshScheme();
      activateCoordinationFilter();
      return {
        ok: true,
        frame: scope.label,
        requested: n,
        question: String(args.comment || "").slice(0, 500),
        instruction: "Блоки помечены NULL (pending), фильтр согласования активирован — пользователь видит только их. После ответа пользователя вызовите get_review_results.",
      };
    },
  };

  // 10. Результаты согласования
  TOOLS.get_review_results = {
    description: "Результаты согласования: все блоки со спец-фильтром — состояние (pending/approved/rejected) и примечание блока, где пользователь оставляет комментарии о том, что нужно изменить.",
    args: { frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const groups = { pending: [], approved: [], rejected: [] };
      (w.nodes || []).forEach((n) => {
        if (!n.coordination) return;
        groups[n.coordination].push({ id: n.id, name: n.name, note: n.note || "" });
      });
      return {
        ok: true,
        frame: scope.label,
        pending: groups.pending,
        approved: groups.approved,
        rejected: groups.rejected,
        hint: "rejected = пользователь не согласен: учтите его комментарии из note и внесите правки. approved = изменения одобрены, coordination можно снять инструментом set_coordination.",
      };
    },
  };

  // 11. Снять состояние согласования с блоков
  TOOLS.set_coordination = {
    description: "Изменить спец-фильтр согласования у блоков: снять (null — согласование завершено) или вернуть в pending. Одобрение/отклонение выставляет пользователь.",
    args: { block_ids: "массив id блоков", value: "null — снять согласование, 'pending' — вернуть на согласование", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const ids = Array.isArray(args.block_ids) ? args.block_ids : [];
      const val = args.value === "pending" ? "pending" : null;
      pushUndoPoint();
      const n = setCoordination(w, ids, val);
      if (n) refreshScheme();
      return { ok: true, frame: scope.label, updated: n };
    },
  };

  // 12. Связи между двумя блоками
  TOOLS.find_connections = {
    description: "Найти, как связаны два блока: прямые связи и/или пути через промежуточные элементы (до 4 рукопожатий). Программа сама находит через какие блоки есть связь и передаёт их вам.",
    args: { from_id: "id первого блока", to_id: "id второго блока", max_paths: "максимум путей (по умолчанию 3)", max_depth: "предел длины пути (по умолчанию 4)", frame: "строка, опционально" },
    fn: function (args) {
      const scope = resolveScope(args.frame);
      if (scope.error) return { error: scope.error };
      const w = scope.data;
      const a = (w.nodes || []).find((x) => x.id === args.from_id);
      const b = (w.nodes || []).find((x) => x.id === args.to_id);
      if (!a) return { error: "блок не найден: " + args.from_id };
      if (!b) return { error: "блок не найден: " + args.to_id };
      const res = findPaths(w, a.id, b.id, Math.min(5, Number(args.max_paths) || 3), Math.min(6, Number(args.max_depth) || 4));
      const nodeById = {};
      (w.nodes || []).forEach((n) => { nodeById[n.id] = n; });
      return {
        ok: true,
        frame: scope.label,
        direct: res.direct,
        paths: res.paths.map((p) => ({
          length: p.length,
          blocks: p.path.map((id) => id + " «" + (nodeById[id] ? nodeById[id].name : "?") + "»"),
          edges: p.edges,
        })),
        connected: res.direct.length > 0 || res.paths.length > 0,
      };
    },
  };

  // ============================================================
  // Исполнение вызовов
  // ============================================================

  async function executeToolCall(name, args) {
    const tool = TOOLS[name];
    if (!tool) {
      return { error: "неизвестный инструмент: " + name, available: Object.keys(TOOLS) };
    }
    try {
      return await tool.fn(args || {});
    } catch (e) {
      return { error: "ошибка инструмента " + name + ": " + e.message };
    }
  }

  // ---------- ASCII-схемы расположений для системного промпта ----------

  const PATTERN_DOCS = `
### Расположение блоков (pattern + modifier) — ASCII-схемы

Координаты вы не задаёте НИКОГДА. Вы указываете только pattern и modifier —
программа сама вычислит все позиции, шаги и радиусы, подстроив остальные блоки.

**stack (стопка)** — колонка блоков рядом с материнским блоком [P]:

\`\`\`
stack / right-down          stack / left-down          stack / right-center
+---+                       +---+                      +---+
| P |                 +---+ | P |                [1] | P |
+---+   +---+         | 1 | +---+                    +---+
  ... | 1 |           +---+  ...                     [2]
      +---+           +---+                          ...
  ... | 2 |                 [2]                      [3]
      +---+                 ...
                            [3]
stack / right-up            stack / left-up
      +---+            +---+
  ... | 3 |            | 3 |  ...
      +---+            +---+
      | 2 |            | 2 |
      +---+            +---+
      | 1 |            | 1 |
+---+ +---+       +---+ +---+
| P |             | P |
+---+             +---+
\`\`\`

**row (ряд)** — горизонтальный ряд:

\`\`\`
row / above            row / below            row / right       row / left
+---+ +---+ +---+                            +---+             +---+ +---+
| 1 | | 2 | | 3 |      +---+                 | P |             | 2 | | 1 | ...
+---+ +---+ +---+      | P |                 +---+             +---+ +---+ +---+
     +---+             +---+                      | 1 |                 | P |
     | P |        +---+ +---+ +---+               ...             +---+
     +---+        | 1 | | 2 | | 3 |
                  +---+ +---+ +---+
\`\`\`

**radial (радиусное)** — блоки вокруг материнского блока на одном радиусе:

\`\`\`
radial / circle (полный круг)     radial / arc (дуга в свободном секторе)
        [1]                              [P] [1] [2]
   [4] [P] [2]                                \\
        [3]                                   [3]
\`\`\`

Правила выбора:
- «стопкой справа/слева» → stack + соответствующий модификатор;
- «рядом сверху/снизу» → row above/below;
- «вокруг», «по кругу» → radial circle; «дугой», «веером» → radial arc.
`;

  // ---------- Текстовый обзор для первого сообщения ----------

  function buildSchemeOverviewText() {
    const w = currentWs();
    if (!w) return "(нет активной схемы)";
    const argDefs = argDefsOf(w);
    const nodes = w.nodes || [];
    const notes = nodes.filter((n) => n.shape === "note").length;
    const lines = [];
    lines.push("Схема: " + (w.name || "без имени") + (w.kind === "assembly" ? " [сборка]" : ""));
    lines.push("Блоков: " + (nodes.length - notes) + ", заметок: " + notes + ", связей: " + (w.edges || []).length + ", подграфов: " + (w.subgraphs || []).length);
    if ((w.subgraphs || []).length) {
      lines.push("Подграфы: " + (w.subgraphs || []).map((s) => s.id + " «" + s.name + "» (" + (s.nodeIds || []).length + ")").join(", "));
    }
    if (argDefs.length) {
      lines.push("Фильтры-аргументы: " + argDefs.map((d) => d.id + " «" + d.name + "» (" + d.type + ")").join(", "));
    }
    const coord = coordinationStats(w);
    if (coord.pending || coord.approved || coord.rejected) {
      lines.push("Согласование: " + coord.pending + " ждут ответа, " + coord.approved + " одобрено, " + coord.rejected + " отклонено (get_review_results)");
    }
    if (w.kind === "assembly" && (w.frames || []).length) {
      lines.push("Фреймы: " + (w.frames || []).map((f) => f.id + " «" + f.name + "»" + (f.data ? " (" + (f.data.nodes || []).length + " блоков)" : "")).join(", "));
    }
    if (nodes.length && nodes.length <= OVERVIEW_BLOCKS_MAX) {
      lines.push("Блоки: " + nodes.map((n) => n.id + " " + n.name).join("; "));
      if ((w.edges || []).length) {
        lines.push("Связи: " + (w.edges || []).map((e) => e.from + (e.arrowEnd === "arrow" ? "→" : "-") + e.to + (e.label ? "(" + e.label + ")" : "")).join(", "));
      }
    } else if (nodes.length) {
      lines.push("Блоков много (" + nodes.length + ") — состав не приложен. Используйте search_blocks, count_blocks, get_neighborhood, get_subgraph.");
    }
    return lines.join("\n");
  }

  // ============================================================
  // Нативный function calling (OpenAI tools API) — JSON-схемы
  // ============================================================
  // Тот же набор инструментов публикуется через параметр запроса `tools`,
  // чтобы серверы с поддержкой function calling (LM Studio, Ollama,
  // OpenAI-совместимые) показывали вызовы инструментов нативно.
  // Если сервер не поддерживает tools — приложение работает по текстовому
  // протоколу <tool_call> (fallback).

  const TOOL_PARAMETERS = {
    scheme_overview: {
      type: "object",
      properties: { frame: { type: "string", description: "id или имя фрейма сборки (опционально)" } },
    },
    get_blocks: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "массив id блоков (1-20)" },
        frame: { type: "string", description: "фрейм сборки (опционально)" },
      },
      required: ["ids"],
    },
    get_neighborhood: {
      type: "object",
      properties: {
        block_id: { type: "string", description: "id центрального блока" },
        depth: { type: "integer", description: "число рукопожатий 1-6 (по умолчанию 1)" },
        max_blocks: { type: "integer", description: "предел блоков (по умолчанию 40)" },
        frame: { type: "string", description: "опционально" },
      },
      required: ["block_id"],
    },
    get_subgraph: {
      type: "object",
      properties: {
        ref: { type: "string", description: "id или точное имя подграфа" },
        frame: { type: "string", description: "опционально" },
      },
      required: ["ref"],
    },
    search_blocks: {
      type: "object",
      properties: {
        query: { type: "string", description: "строка поиска" },
        mode: { type: "string", enum: ["text", "vector", "hybrid"], description: "по умолчанию hybrid" },
        filters: {
          type: "object",
          description: "фильтры: {id_аргумента: значение, coordination: 'pending'|'approved'|'rejected'|'any', shape: 'rect'|'note'|..., has_note: true, has_attachments: true, in_gantt: true, subgraph: 's1'}",
        },
        limit: { type: "integer", description: "сколько вернуть (по умолчанию 20, максимум 100)" },
        offset: { type: "integer", description: "смещение для постраничного чтения" },
        frame: { type: "string", description: "опционально" },
      },
    },
    count_blocks: {
      type: "object",
      properties: {
        query: { type: "string", description: "строка поиска (опционально)" },
        filters: { type: "object", description: "объект фильтров (опционально), как в search_blocks" },
        frame: { type: "string", description: "опционально" },
      },
    },
    get_filters: {
      type: "object",
      properties: { frame: { type: "string", description: "опционально" } },
    },
    set_block_args: {
      type: "object",
      properties: {
        block_ids: { type: "array", items: { type: "string" }, description: "массив id блоков" },
        arg_id: { type: "string", description: "id или имя аргумента (см. get_filters)" },
        value: { description: "значение (bool/number/string); null — снять значение" },
        frame: { type: "string", description: "опционально" },
      },
      required: ["block_ids", "arg_id"],
    },
    request_user_review: {
      type: "object",
      properties: {
        block_ids: { type: "array", items: { type: "string" }, description: "массив id блоков на согласование" },
        comment: { type: "string", description: "что именно должен проверить пользователь" },
        frame: { type: "string", description: "опционально" },
      },
      required: ["block_ids", "comment"],
    },
    get_review_results: {
      type: "object",
      properties: { frame: { type: "string", description: "опционально" } },
    },
    set_coordination: {
      type: "object",
      properties: {
        block_ids: { type: "array", items: { type: "string" }, description: "массив id блоков" },
        value: { type: "string", description: "null — снять согласование, 'pending' — вернуть на согласование" },
        frame: { type: "string", description: "опционально" },
      },
      required: ["block_ids"],
    },
    find_connections: {
      type: "object",
      properties: {
        from_id: { type: "string", description: "id первого блока" },
        to_id: { type: "string", description: "id второго блока" },
        max_paths: { type: "integer", description: "максимум путей (по умолчанию 3)" },
        max_depth: { type: "integer", description: "предел длины пути (по умолчанию 4)" },
        frame: { type: "string", description: "опционально" },
      },
      required: ["from_id", "to_id"],
    },
  };

  function nativeToolsSpec() {
    return Object.keys(TOOLS).map((name) => ({
      type: "function",
      function: {
        name: name,
        description: TOOLS[name].description,
        parameters: TOOL_PARAMETERS[name] || { type: "object", properties: {} },
      },
    }));
  }

  // ---------- Экспорт ----------

  window.VPMCP = {
    tools: TOOLS,
    toolNames: Object.keys(TOOLS),
    executeToolCall: executeToolCall,
    nativeToolsSpec: nativeToolsSpec,
    patternDocs: PATTERN_DOCS,
    buildSchemeOverviewText: buildSchemeOverviewText,
    contentTextOf: contentTextOf,
    argsTextOf: argsTextOf,
    ensureEmbeddings: ensureEmbeddings,
    coordinationStats: coordinationStats,
    setCoordination: setCoordination,
  };
})();
