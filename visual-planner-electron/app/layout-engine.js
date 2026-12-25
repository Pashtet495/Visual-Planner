// ============================================================================
// Visual Planner v0.5.16 — движок паттерновой раскладки (layout engine)
//
// Задача модуля: нейросеть (или жесты пользователя) выбирают ТОЛЬКО тип
// привязки (стопка/ряд/радиус + модификатор), а все линейные величины —
// стандартные шаги, поиск свободного места, радиусы, сдвиги существующих
// блоков — вычисляет программа.
//
// Модель данных (сохраняется в файл *.gmem в поле layoutGroups):
//   { id, parent, pattern: "stack"|"row"|"radial", modifier: "...",
//     offset: {dx,dy},            — общий сдвиг группы от стандартного места
//     radius, arcFrom, arcTo,     — только для радиусных (в градусах)
//     params: {dx,firstY,stepY}|{dy,dx,stepX}, — v0.5.16: индивидуальные
//               параметры группы (переопределяют глобальные TUNING);
//               для радиусных роль params играют radius/arcFrom/arcTo
//     members: [ {id, tweak:{dx,dy}} ] } — порядок = нумерация в группе
//
// Координаты блоков остаются в node.x/node.y — привязка хранит ТОЛЬКО
// метаданные. При открытии файла раскладка не пересчитывается: сохранённые
// x/y уже результат последнего расчёта, а повторный пересчёт мог бы
// отсечь другие варианты и «собрать схему в другой форме».
//
// Заимствования (см. work/layout-research/FINDINGS.md):
//   - push-apart на оси: жадный makeFeasible (WebCola rectangle.ts) —
//     аналог изотонической регрессии, O(n log n);
//   - радиус окружности: хордовая формула R >= d/(2 sin(dθ/2))
//     (cytoscape circle.mjs) + проекционные зазоры AABB;
//   - дуга/сектор: свободные угловые интервалы вокруг родителя
//     (antv circular, cytoscape radialAngularSpan);
//   - инкрементальность: двигаем «юниты» (явные группы/свободные блоки)
//     целиком — минимум деструкции (WebCola guide constraints).
// ============================================================================
// v0.6.0b: НЕЯВНЫЕ ГРУППЫ УДАЛЕНЫ. Автоопределение «похожих на паттерн»
// групп из вручную расставленных блоков было непредсказуемым для
// пользователей: оптимизатор неожиданно двигал их целиком, перетаскивание
// тянуло соседей. Теперь двигаются только явные группы (layoutGroups)
// и отдельные свободные блоки.

(function () {
  "use strict";

  // ==================== НАСТРОЙКИ (отладочное меню) ====================

  const TUNING_KEY = "vp_layout_tuning";

  const DEFAULT_TUNING = {
    // --- Стандартные шаги (центр-к-центру) ---
    // v0.5.15: значения выверены по отладочному скриншоту пользователя
    stackDx: 190,      // отступ колонки стопки от центра родителя по X
    stepY: 90,         // шаг между членами стопки по вертикали
    firstY: 100,       // смещение первого члена направленной стопки от центра родителя
    rowStepX: 200,     // шаг в горизонтальном ряду
    rowDy: 100,        // отступ ряда над/под родителем
    linearStepX: 220,  // отступ первого блока линейной привязки (ряд right/left)
    minGap: 40,        // минимальный зазор между краями блоков при упаковке
    // --- Радиусное расположение ---
    radialMinR: 40,    // минимальный радиус окружности (нижняя граница — реальные
                       // радиусы считает формула хорды и поиск свободного места)
    radialGap: 50,     // зазор вдоль хорды между соседями по окружности
    radialMaxSearch: 700, // предел поиска свободного сектора/радиуса
    // --- Оптимизатор (веса стоимости) ---
    wMove: 1.0,        // вес смещения существующих блоков (за пиксель за блок)
    wMovedCount: 14,   // вес каждого сдвинутого блока
    wAsym: 0.35,       // вес асимметрии новой группы (за пиксель сдвига)
    wFlip: 120,        // штраф за смену стороны (модификатора): сменить сторону
                       // дороже пары шагов сдвига вдоль запрошенного направления —
                       // «вправо дальше» предпочитается «влево вместо вправо»
    cutoffMult: 1.7,   // отсечка: варианты с ходами > best*cutoffMult+cutoffBase
    cutoffBase: 2,     // отбрасываются без полного расчёта (защита от комбинаторики)
    maxCascade: 40,    // предел цепочки сдвигов в одном варианте
    maxShiftSteps: 30, // предел шагов свободного сдвига группы по оси
    // --- Поведение жестов ---
    dwellMs: 300,      // задержка на материнском блоке до появления пиктограмм
    dwellMoveTol: 8,   // «неподвижность» курсора при удержании (px)
    pictDwellMs: 180,  // задержка на пиктограмме до появления точек
    dwellTickMs: 100,  // v0.5.14: период тиков таймера удержания (пиктограммы
                       // появляются БЕЗ движения мыши)
    resolvePasses: 3,  // v0.5.14: проходов разрешения пересечений после авторасстановки
    tweakRadius: 40,   // радиус окрестности точки привязки (внутри — блок остаётся привязанным)
    anchorGrabR: 28,   // радиус захвата точки привязки курсором
  };

  let TUNING = (function loadTuning() {
    try {
      const raw = window.vpStorage && window.vpStorage.get(TUNING_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const merged = Object.assign({}, DEFAULT_TUNING);
        Object.keys(DEFAULT_TUNING).forEach((k) => {
          const v = Number(parsed[k]);
          if (Number.isFinite(v) && v >= 0) merged[k] = v;
        });
        return merged;
      }
    } catch (e) { /* ignore */ }
    return Object.assign({}, DEFAULT_TUNING);
  })();

  function saveTuning() {
    try {
      window.vpStorage.set(TUNING_KEY, JSON.stringify(TUNING));
    } catch (e) { /* ignore */ }
  }

  function resetTuning() {
    TUNING = Object.assign({}, DEFAULT_TUNING);
    saveTuning();
  }

  // ==================== КОНСТАНТЫ ПАТТЕРНОВ ====================

  // Модификаторы стопки: сторона колонки + направление роста.
  const STACK_MODS = ["right-down", "left-down", "right-up", "left-up", "right-center", "left-center"];
  // Модификаторы ряда: над/под родителем (центрированный) и линейная
  // привязка на строке родителя (right/left).
  const ROW_MODS = ["above", "below", "right", "left"];
  // v0.5.14: в ЖЕСТАХ (пиктограммы и точки привязки) ряд предлагает только
  // над/под — варианты справа/слева убраны: линии связи ложатся друг на
  // друга и непонятно, что с чем соединено. Движок по-прежнему принимает
  // right/left для совместимости со старыми файлами (layout_place).
  // v0.5.15: значок ряда — ГОРИЗОНТАЛЬНЫЕ линии (ряд лежит вдоль горизонтали).
  const ROW_GESTURE_MODS = ["above", "below"];

  const STACK_MOD_LABELS = {
    "right-down": "Стопка вправо вниз",
    "left-down": "Стопка влево вниз",
    "right-up": "Стопка вправо вверх",
    "left-up": "Стопка влево вверх",
    "right-center": "Стопка вправо по центру",
    "left-center": "Стопка влево по центру",
  };
  const ROW_MOD_LABELS = {
    "above": "Ряд над блоком",
    "below": "Ряд под блоком",
    "right": "Линейная привязка вправо",
    "left": "Линейная привязка влево",
  };

  // ==================== УТИЛИТЫ ====================

  function nodeBox(n) {
    // getNodeBounds определено в app.js: центр для обычных блоков,
    // левый-верхний угол для заметок. Всегда работаем через неё.
    const b = window.getNodeBounds(n);
    return b;
  }

  function halfDiag(b) {
    return Math.hypot(b.w, b.h) / 2;
  }

  function boxesOverlap(a, b, pad) {
    pad = pad || 0;
    return (
      a.x < b.x + b.w + pad && a.x + a.w + pad > b.x &&
      a.y < b.y + b.h + pad && a.y + a.h + pad > b.y
    );
  }

  function boxAt(cx, cy, b) {
    return { x: cx - b.w / 2, y: cy - b.h / 2, w: b.w, h: b.h, cx: cx, cy: cy };
  }

  function norm180(deg) {
    let d = deg % 360;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    return d;
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function isPatternNode(n) {
    // Заметки не участвуют в паттерновой раскладке (они corner-based).
    return n && n.shape !== "note";
  }

  // ==================== ДОСТУП К ОБЛАСТИ СХЕМЫ ====================
  // scope = { frame: Frame|null, data: workspaceData } — как в app.js
  // (findSchemeScopeOfObj). Для корневой схемы frame = null.

  function scopeNodes(scope) {
    const d = scope && scope.data ? scope.data : window.ws();
    return (d && d.nodes) || [];
  }

  function scopeGroups(scope) {
    const d = scope && scope.data ? scope.data : window.ws();
    if (!d) return [];
    if (!Array.isArray(d.layoutGroups)) d.layoutGroups = [];
    return d.layoutGroups;
  }

  function scopeNodeById(scope, id) {
    return scopeNodes(scope).find((n) => n.id === id) || null;
  }

  function normalizeGroupsData(data) {
    // Нормализация поля layoutGroups из файла сохранения. Битые записи
    // выбрасываются, ссылки на удалённые блоки вычищаются. ПОЗИЦИИ блоков
    // не пересчитываются — только метаданные.
    if (!data || typeof data !== "object") return;
    if (!Array.isArray(data.layoutGroups)) {
      data.layoutGroups = [];
      return;
    }
    const ids = new Set((data.nodes || []).map((n) => n.id));
    const out = [];
    const usedMembers = new Set();
    (data.layoutGroups || []).forEach((g) => {
      if (!g || typeof g !== "object") return;
      if (["stack", "row", "radial"].indexOf(g.pattern) < 0) return;
      const members = [];
      (Array.isArray(g.members) ? g.members : []).forEach((m) => {
        const id = typeof m === "string" ? m : (m && m.id);
        if (!id || !ids.has(id) || usedMembers.has(id)) return;
        usedMembers.add(id);
        const t = (m && m.tweak) || {};
        members.push({
          id: id,
          tweak: {
            dx: Number.isFinite(Number(t.dx)) ? Number(t.dx) : 0,
            dy: Number.isFinite(Number(t.dy)) ? Number(t.dy) : 0,
          },
        });
      });
      const parent = g.parent && ids.has(g.parent) ? g.parent : null;
      if (g.pattern !== "radial" && !parent) return; // стопки/ряды без родителя не имеют смысла
      if (members.length === 0) return;
      // v0.5.16: индивидуальные параметры группы — оставляем только известные
      // числовые ключи соответствующего паттерна (мусор выбрасываем).
      let params;
      if (g.params && typeof g.params === "object" && g.pattern !== "radial") {
        const keys = g.pattern === "stack" ? ["dx", "firstY", "stepY"] : ["dy", "dx", "stepX"];
        const clean = {};
        keys.forEach((k) => {
          const v = Number(g.params[k]);
          if (Number.isFinite(v)) clean[k] = v;
        });
        if (Object.keys(clean).length > 0) params = clean;
      }
      out.push({
        id: String(g.id || "lg" + (out.length + 1) + "_" + Date.now().toString(36)),
        parent: parent,
        pattern: g.pattern,
        modifier: g.modifier || (g.pattern === "stack" ? "right-center" : g.pattern === "row" ? "below" : "auto"),
        offset: {
          dx: Number.isFinite(Number(g.offset && g.offset.dx)) ? Number(g.offset.dx) : 0,
          dy: Number.isFinite(Number(g.offset && g.offset.dy)) ? Number(g.offset.dy) : 0,
        },
        radius: (g.radius != null && Number.isFinite(Number(g.radius))) ? Number(g.radius) : null,
        arcFrom: (g.arcFrom != null && Number.isFinite(Number(g.arcFrom))) ? Number(g.arcFrom) : null,
        arcTo: (g.arcTo != null && Number.isFinite(Number(g.arcTo))) ? Number(g.arcTo) : null,
        params: params,
        members: members,
      });
    });
    data.layoutGroups = out;
  }

  function newGroupId(data) {
    let maxN = 0;
    (data.layoutGroups || []).forEach((g) => {
      const m = /^lg(\d+)/.exec(String(g.id || ""));
      if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
    });
    return "lg" + (maxN + 1);
  }

  function findGroupOf(scope, nodeId) {
    const groups = scopeGroups(scope);
    for (const g of groups) {
      const idx = g.members.findIndex((m) => m.id === nodeId);
      if (idx >= 0) return { group: g, index: idx };
    }
    return null;
  }

  function groupsAnchoredAt(scope, parentNodeId) {
    return scopeGroups(scope).filter((g) => g.parent === parentNodeId);
  }

  function detachFromGroup(scope, nodeId) {
    const found = findGroupOf(scope, nodeId);
    if (!found) return null;
    const g = found.group;
    g.members.splice(found.index, 1);
    if (g.members.length === 0) {
      const arr = scopeGroups(scope);
      arr.splice(arr.indexOf(g), 1);
    }
    return g;
  }

  // ==================== ГЕОМЕТРИЯ СЛОТОВ ====================
  // Слот i вычисляется для массива фактических размеров членов (n штук).
  // Возвращает центры (scheme-local), БЕЗ group.offset и tweak.

  function computeSlots(pattern, modifier, parentBox, memberBoxes, opts) {
    const n = memberBoxes.length;
    if (n === 0) return [];
    const out = [];
    const gap = TUNING.minGap;
    // v0.5.16: индивидуальные параметры группы (group.params) переопределяют
    // глобальные TUNING. Гипотетические группы (params нет) используют стандарт.
    const prm = (opts && opts.params) || null;
    const pf = (key, fallback) => {
      if (prm) { const v = Number(prm[key]); if (Number.isFinite(v)) return v; }
      return fallback;
    };

    if (pattern === "stack") {
      const stackDx = pf("dx", TUNING.stackDx);
      const firstY = pf("firstY", TUNING.firstY);
      const stepY = pf("stepY", TUNING.stepY);
      const sideRight = modifier.indexOf("right") === 0;
      const colX = parentBox.cx + (sideRight ? stackDx : -stackDx);
      if (modifier === "right-center" || modifier === "left-center") {
        // Центрированная стопка: суммарная высота симметрична относительно cy.
        let total = memberBoxes[0].h;
        for (let i = 1; i < n; i++) {
          total += Math.max(stepY, memberBoxes[i - 1].h / 2 + memberBoxes[i].h / 2 + gap);
        }
        let y = parentBox.cy - total / 2 + memberBoxes[0].h / 2;
        for (let i = 0; i < n; i++) {
          out.push({ x: colX, y: y });
          if (i < n - 1) {
            y += Math.max(stepY, memberBoxes[i].h / 2 + memberBoxes[i + 1].h / 2 + gap);
          }
        }
      } else {
        const up = modifier.indexOf("up") >= 0;
        let y = parentBox.cy + (up ? -firstY : firstY);
        for (let i = 0; i < n; i++) {
          out.push({ x: colX, y: y });
          if (i < n - 1) {
            const step = Math.max(stepY, memberBoxes[i].h / 2 + memberBoxes[i + 1].h / 2 + gap);
            y += up ? -step : step;
          }
        }
      }
      return out;
    }

    if (pattern === "row") {
      const rowStepX = pf("stepX", TUNING.rowStepX);
      if (modifier === "right" || modifier === "left") {
        // Линейная привязка: блоки на строке родителя.
        const linearStepX = pf("dx", TUNING.linearStepX);
        const dir = modifier === "right" ? 1 : -1;
        let x = parentBox.cx + dir * linearStepX;
        for (let i = 0; i < n; i++) {
          out.push({ x: x, y: parentBox.cy });
          if (i < n - 1) {
            x += dir * Math.max(rowStepX, memberBoxes[i].w / 2 + memberBoxes[i + 1].w / 2 + gap);
          }
        }
        return out;
      }
      const above = modifier === "above";
      const rowDy = pf("dy", TUNING.rowDy);
      const rowY = parentBox.cy + (above ? -rowDy : rowDy);
      // Центрированный ряд: суммарная ширина симметрична относительно cx.
      let total = memberBoxes[0].w;
      for (let i = 1; i < n; i++) {
        total += Math.max(rowStepX, memberBoxes[i - 1].w / 2 + memberBoxes[i].w / 2 + gap);
      }
      let x = parentBox.cx - total / 2 + memberBoxes[0].w / 2;
      for (let i = 0; i < n; i++) {
        out.push({ x: x, y: rowY });
        if (i < n - 1) {
          x += Math.max(rowStepX, memberBoxes[i].w / 2 + memberBoxes[i + 1].w / 2 + gap);
        }
      }
      return out;
    }

    if (pattern === "radial") {
      // Радиусная группа: радиус и дуга сохранены в группе (opts.radius /
      // arcFrom / arcTo). Полный круг — arcFrom..arcFrom+360.
      const R = opts && Number.isFinite(opts.radius) ? opts.radius : defaultRadialRadius(parentBox, memberBoxes);
      const from = opts && Number.isFinite(opts.arcFrom) ? opts.arcFrom : -90;
      const to = opts && Number.isFinite(opts.arcTo) ? opts.arcTo : from + 360;
      const full = Math.abs(to - from) >= 359.9;
      if (full) {
        const start = from;
        for (let i = 0; i < n; i++) {
          const a = (start + (360 * i) / n) * Math.PI / 180;
          out.push({ x: parentBox.cx + R * Math.cos(a), y: parentBox.cy + R * Math.sin(a), angle: start + (360 * i) / n, r: R });
        }
      } else {
        const span = to - from;
        for (let i = 0; i < n; i++) {
          const a = (from + ((i + 0.5) * span) / n) * Math.PI / 180;
          out.push({ x: parentBox.cx + R * Math.cos(a), y: parentBox.cy + R * Math.sin(a), angle: from + ((i + 0.5) * span) / n, r: R });
        }
      }
      return out;
    }

    return out;
  }

  function defaultRadialRadius(parentBox, memberBoxes) {
    // Радиус по умолчанию: обход родителя + минимальная хорда между
    // соседями (cytoscape circle: R >= d / (2 sin(dθ/2)) при dθ = 360/n).
    let maxDiag = 0, maxSide = 0;
    memberBoxes.forEach((b) => {
      maxDiag = Math.max(maxDiag, halfDiag(b));
      maxSide = Math.max(maxSide, b.w, b.h);
    });
    const n = Math.max(1, memberBoxes.length);
    let R = Math.max(TUNING.radialMinR, halfDiag(parentBox) + maxDiag + TUNING.radialGap);
    const dMin = maxSide + TUNING.radialGap;
    const dth = (360 / n) * Math.PI / 180;
    if (dth > 0 && dth < Math.PI) {
      const RChord = dMin / (2 * Math.sin(dth / 2));
      R = Math.max(R, RChord);
    }
    return R;
  }

  // Минимальный угловой шаг (в градусах) для пары соседей при радиусе R:
  // хорда должна быть не меньше суммы проекций блоков + зазор.
  function minAngleDeg(boxA, boxB, R) {
    if (!(R > 0)) return 180;
    const d = Math.max((boxA.w + boxB.w) / 2, (boxA.h + boxB.h) / 2) + TUNING.radialGap;
    const s = clamp(d / (2 * R), 0, 1);
    return (2 * Math.asin(s)) * 180 / Math.PI;
  }

  function computeRadialGeometry(parentBox, memberBoxes, count, prefer) {
    // Вычисляет {radius, arcFrom, arcTo} для count блоков.
    // prefer: "circle" | "arc" | "auto" (учитывается вызывающим кодом через
    // проверку свободного места — здесь только геометрия при известных углах).
    let maxDiag = 0;
    memberBoxes.forEach((b) => { maxDiag = Math.max(maxDiag, halfDiag(b)); });
    const minR = Math.max(
      TUNING.radialMinR,
      halfDiag(parentBox) + maxDiag + TUNING.radialGap
    );
    return { minR: minR, maxDiag: maxDiag };
  }

  function slotsWithGroup(scope, group, extraMemberBox, insertIndex) {
    // Слоты группы с учётом group.offset (и, опционально, виртуальной
    // вставки нового члена на позицию insertIndex — для точек привязки).
    // Виртуальный член — это {virtual:{w,h}} без id (ещё не созданный блок).
    const parent = group.parent ? scopeNodeById(scope, group.parent) : null;
    if (!parent) return [];
    const pb = nodeBox(parent);
    const arr = group.members.slice();
    if (extraMemberBox) {
      arr.splice(clamp(insertIndex == null ? arr.length : insertIndex, 0, arr.length), 0, { virtual: extraMemberBox });
    }
    const memberBoxes = [];
    const tweaks = [];
    for (const m of arr) {
      if (m && m.virtual) {
        memberBoxes.push(m.virtual);
        tweaks.push({ dx: 0, dy: 0 });
      } else {
        const n = scopeNodeById(scope, m.id);
        if (!n) return []; // битая ссылка — слоты не считаем
        memberBoxes.push(nodeBox(n));
        tweaks.push(m.tweak || { dx: 0, dy: 0 });
      }
    }
    const slots = computeSlots(group.pattern, group.modifier, pb, memberBoxes, {
      radius: group.radius,
      arcFrom: group.arcFrom,
      arcTo: group.arcTo,
      params: group.params, // v0.5.16: индивидуальные параметры группы
    });
    return slots.map((s, i) => ({
      x: s.x + group.offset.dx + tweaks[i].dx,
      y: s.y + group.offset.dy + tweaks[i].dy,
      id: arr[i] && arr[i].id,
      angle: s.angle,
      r: s.r,
    }));
  }

  function groupSlots(scope, group) {
    return slotsWithGroup(scope, group, null, null);
  }

  function applySlotsToNodes(scope, group) {
    // Переприсваивает node.x/y по текущей конфигурации группы (слоты +
    // offset + tweak). Используется при пересчёте и сдвиге всей группы.
    const slots = groupSlots(scope, group);
    const nodes = scopeNodes(scope);
    slots.forEach((s) => {
      const n = nodes.find((x) => x.id === s.id);
      if (n) { n.x = s.x; n.y = s.y; }
    });
  }

  // ==================== v0.5.15: КОМПАКТАЦИЯ ГРУППЫ ====================
  // После удаления члена (отсоединение, удаление блока, перенос в другую
  // группу) освободившееся место занимают следующие по номеру элементы:
  // стопки/ряды пересчитывают слоты по индексам (хвостовой слот пустеет),
  // радиусные — пересобирают дугу/радиус под новое число членов.
  function compactGroupAfterRemoval(scope, group) {
    if (!group || !scopeGroups(scope).includes(group)) return;
    if (!group.members.length) return;
    if (group.pattern === "radial") {
      if (refitRadialGroup(scope, group)) applySlotsToNodes(scope, group);
    } else {
      applySlotsToNodes(scope, group);
    }
  }

  function translateGroup(scope, group, dx, dy) {
    // Сдвиг всей группы как юнита: offset меняется на (dx,dy), позиции
    // членов сдвигаются (сохраняя tweak).
    group.offset.dx += dx;
    group.offset.dy += dy;
    group.members.forEach((m) => {
      const n = scopeNodeById(scope, m.id);
      if (n) { n.x += dx; n.y += dy; }
    });
  }

  // ==================== ЮНИТЫ (единицы сдвига) ====================
  // Юнит = блок сам по себе ИЛИ явная группа целиком. Оптимизатор
  // двигает юниты: это сохраняет «привычный вид» расстановки.

  function buildUnits(scope, excludeIds) {
    // Возвращает [{ids:[nodeId], box:{minx,miny,maxx,maxy}, group?, groups?}]
    // v0.6.2: каждый блок входит ровно в ОДИН юнит. Раньше юнит группы,
    // расширенный членами дочерних групп (якоря на его членах), соседствовал
    // с отдельным юнитом самой дочерней группы: два юнита делили один блок,
    // их рамки всегда «пересекались», и resolveCollisions на каждом проходе
    // раздвигала их заново — привязанные цепочки блоков расползались
    // (накопление групповых offset при каждой новой привязке в цепочке).
    // Теперь юниты с общими блоками сливаются (union-find), а смещение
    // слитого юнита применяется ко всем его группам (см. unitGroupList).
    const nodes = scopeNodes(scope);
    const excl = new Set(excludeIds || []);
    const result = [];
    const claimed = new Set();

    // 1) Явные группы — целиком как юнит.
    const groups = scopeGroups(scope);
    const rawUnits = [];
    groups.forEach((g) => {
      const ids = g.members.map((m) => m.id).filter((id) => !excl.has(id));
      if (ids.length === 0) return;
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      ids.forEach((id) => {
        const n = scopeNodeById(scope, id);
        if (!n) return;
        const b = nodeBox(n);
        minx = Math.min(minx, b.x); miny = Math.min(miny, b.y);
        maxx = Math.max(maxx, b.x + b.w); maxy = Math.max(maxy, b.y + b.h);
        claimed.add(id);
      });
      if (minx === Infinity) return;
      // Расширяем юнит группами, заякоренными на блоках этого юнита
      // (сдвиг родителя тянет его привязанные группы; глубина ограничена —
      // защита от циклов и длинных цепочек).
      const acc = new Set(ids);
      const expand = (idSet, depth) => {
        if (depth > 2) return;
        idSet.forEach((pid) => {
          groupsAnchoredAt(scope, pid).forEach((gg) => {
            if (gg === g) return;
            gg.members.forEach((m) => {
              if (excl.has(m.id) || idSet.has(m.id)) return;
              idSet.add(m.id);
              acc.add(m.id);
              claimed.add(m.id);
              const n = scopeNodeById(scope, m.id);
              if (n) {
                const b = nodeBox(n);
                minx = Math.min(minx, b.x); miny = Math.min(miny, b.y);
                maxx = Math.max(maxx, b.x + b.w); maxy = Math.max(maxy, b.y + b.h);
              }
            });
          });
        });
        if (depth < 2) {
          const grown = new Set(idSet);
          let changed = false;
          idSet.forEach((pid) => {
            groupsAnchoredAt(scope, pid).forEach((gg) => {
              if (gg !== g) gg.members.forEach((m) => { if (!grown.has(m.id) && !excl.has(m.id)) { grown.add(m.id); acc.add(m.id); claimed.add(m.id); changed = true; } });
            });
          });
          if (changed) expand(grown, depth + 1);
        }
      };
      expand(new Set(ids), 0);
      rawUnits.push({ ids: Array.from(acc), box: { minx, miny, maxx, maxy }, group: g, groups: [g], implicit: false });
    });

    // 2) Оставшиеся свободные блоки — каждый сам по себе.
    // v0.6.0b: неявные группы удалены — вручную расставленные блоки
    // двигаются поодиночке.
    nodes.forEach((n) => {
      if (!isPatternNode(n) || excl.has(n.id) || claimed.has(n.id)) return;
      const b = nodeBox(n);
      rawUnits.push({ ids: [n.id], box: { minx: b.x, miny: b.y, maxx: b.x + b.w, maxy: b.y + b.h }, group: null, groups: [], implicit: null });
    });

    // 3) v0.6.2: слияние юнитов, делящих один блок (union-find). После
    // слияния каждый блок входит ровно в один юнит — «фантомных» пересечений
    // рамок больше нет, раздвижение сближений двигает реальные юниты.
    const parentIdx = new Map();
    const findRoot = (i) => {
      let r = i;
      while (parentIdx.get(r) !== r) r = parentIdx.get(r);
      return r;
    };
    rawUnits.forEach((_, i) => parentIdx.set(i, i));
    const ownerOf = new Map(); // nodeId -> индекс юнита-владельца
    rawUnits.forEach((u, i) => {
      u.ids.forEach((id) => {
        const j = ownerOf.get(id);
        if (j === undefined) { ownerOf.set(id, i); return; }
        const a = findRoot(j), b = findRoot(i);
        if (a !== b) parentIdx.set(a, b);
      });
    });
    const byRoot = new Map();
    rawUnits.forEach((u, i) => {
      const r = findRoot(i);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r).push(u);
    });
    byRoot.forEach((list) => {
      if (list.length === 1) { result.push(list[0]); return; }
      const ids = new Set();
      const mergedGroups = [];
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      list.forEach((u) => {
        u.ids.forEach((id) => ids.add(id));
        if (u.group && mergedGroups.indexOf(u.group) < 0) mergedGroups.push(u.group);
        minx = Math.min(minx, u.box.minx); miny = Math.min(miny, u.box.miny);
        maxx = Math.max(maxx, u.box.maxx); maxy = Math.max(maxy, u.box.maxy);
      });
      result.push({
        ids: Array.from(ids),
        box: { minx, miny, maxx, maxy },
        group: mergedGroups.length ? mergedGroups[0] : null,
        groups: mergedGroups,
        implicit: false,
      });
    });

    return result;
  }

  // v0.6.2: список групп слитого юнита. offset обновляется у КАЖДОЙ группы,
  // чей родитель не входит в юнит (родитель вне юнита не сдвинулся — иначе
  // слоты при следующем пересчёте вернут членов обратно).
  function unitGroupList(unit) {
    if (unit.groups && unit.groups.length) return unit.groups;
    return unit.group ? [unit.group] : [];
  }

  // ==================== ЗАНЯТОСТЬ ====================

  function occupiedBoxes(scope, excludeIds) {
    const excl = new Set(excludeIds || []);
    const out = [];
    scopeNodes(scope).forEach((n) => {
      if (!isPatternNode(n) || excl.has(n.id)) return;
      const b = nodeBox(n);
      out.push({ node: n, box: { x: b.x, y: b.y, w: b.w, h: b.h, cx: b.cx, cy: b.cy } });
    });
    return out;
  }

  function regionFree(scope, box, excludeIds) {
    // box = {minx,miny,maxx,maxy} (из groupBBoxFromSlots) или {x,y,w,h}.
    // Нормализуем к x/y/w/h — иначе сравнения с undefined всегда ложны и
    // любая позиция считалась бы «свободной».
    const b = box.minx !== undefined
      ? { x: box.minx, y: box.miny, w: box.maxx - box.minx, h: box.maxy - box.miny }
      : box;
    const list = occupiedBoxes(scope, excludeIds);
    for (const o of list) {
      if (b.x < o.box.x + o.box.w && b.x + b.w > o.box.x &&
          b.y < o.box.y + o.box.h && b.y + b.h > o.box.y) {
        return o.node; // возвращает первый мешающий блок
      }
    }
    return null;
  }

  function unitsBBox(units) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    units.forEach((u) => {
      minx = Math.min(minx, u.box.minx); miny = Math.min(miny, u.box.miny);
      maxx = Math.max(maxx, u.box.maxx); maxy = Math.max(maxy, u.box.maxy);
    });
    return { minx, miny, maxx, maxy };
  }

  // ==================== PUSH-APART НА ОСИ ====================
  // Жадный makeFeasible (WebCola): юниты по одну сторону от интервала
  // новой группы отодвигаются цепочкой с зазором minGap. Юниты с флагом
  // immovable (например, родитель, к которому привязываемся) сдвигать
  // нельзя — вариант считается неудачным.

  function pushUnitsAlongAxis(units, axis, groupMin, groupMax, budget) {
    const gap = TUNING.minGap;
    const moved = [];
    const movedSet = new Map(); // unit -> накопленный сдвиг
    const getCur = (u) => {
      const d = movedSet.get(u) || 0;
      return { min: axis === "x" ? u.box.minx + d : u.box.miny + d,
               max: axis === "x" ? u.box.maxx + d : u.box.maxy + d };
    };

    const right = [], left = [];
    units.forEach((u) => {
      const cur = getCur(u);
      const cMid = (cur.min + cur.max) / 2;
      const gMid = (groupMin + groupMax) / 2;
      if (cur.max > groupMin - gap && cur.min < groupMax + gap) {
        if (u.immovable) { moved.push({ unit: u, delta: 0, blocked: true }); return; }
        if (cMid >= gMid) right.push(u); else left.push(u);
      } else if (cur.min >= groupMax + gap) {
        right.push(u);
      } else if (cur.max <= groupMin - gap) {
        left.push(u);
      }
    });
    right.sort((a, b) => getCur(a).min - getCur(b).min);
    left.sort((a, b) => getCur(b).max - getCur(a).max);

    // Правая цепочка: frontier растёт вправо, задевает юниты по возрастанию min.
    let frontier = groupMax + gap;
    for (const u of right) {
      const cur = getCur(u);
      if (cur.min < frontier) {
        const delta = frontier - cur.min;
        movedSet.set(u, (movedSet.get(u) || 0) + delta);
        moved.push({ unit: u, delta: delta });
        frontier = (axis === "x" ? u.box.maxx : u.box.maxy) + movedSet.get(u) + gap;
        if (moved.length > budget) return null;
      } else {
        break; // дальние юниты не задеты — цепочка обрывается
      }
    }
    // Левая цепочка — зеркально.
    frontier = groupMin - gap;
    for (const u of left) {
      const cur = getCur(u);
      if (cur.max > frontier) {
        const delta = frontier - cur.max;
        movedSet.set(u, (movedSet.get(u) || 0) + delta);
        moved.push({ unit: u, delta: delta });
        frontier = (axis === "x" ? u.box.minx : u.box.miny) + movedSet.get(u) - gap;
        if (moved.length > budget) return null;
      } else {
        break;
      }
    }
    if (moved.some((m) => m.blocked)) return null; // родитель сдвинуть нельзя
    return moved;
  }

  // Применение плана push-apart: юниты целиком; явные группы обновляют
  // offset (если их родитель сам не сдвигался — тогда слоты поедут сами).
  // v0.6.2: юнит может объединять несколько групп — offset поехали у всех,
  // чей родитель остался на месте.
  function applyAxisPush(scope, axis, moved) {
    if (!moved || !moved.length) return { count: 0, disp: 0 };
    const movedNodes = new Set();
    let disp = 0;
    moved.forEach(({ unit, delta }) => {
      if (!delta) return;
      unit.ids.forEach((id) => {
        const n = scopeNodeById(scope, id);
        if (!n) return;
        if (axis === "x") n.x += delta; else n.y += delta;
        movedNodes.add(id);
      });
      disp += Math.abs(delta) * unit.ids.length;
      unitGroupList(unit).forEach((g) => {
        if (g && !unit.ids.includes(g.parent)) {
          if (axis === "x") g.offset.dx += delta;
          else g.offset.dy += delta;
        }
      });
    });
    return { count: movedNodes.size, disp: disp };
  }

  // ==================== РАДИАЛЬНАЯ ЗАНЯТОСТЬ ====================

  function angularObstacles(scope, parentBox, excludeIds, band) {
    // Угловые интервалы, занятые блоками вокруг родителя (в градусах).
    // Учитываются только блоки, чей радиальный интервал пересекается с
    // band = {r0, r1} — блок далеко внутри или далеко снаружи кольца
    // не мешает членам группы.
    const excl = new Set(excludeIds || []);
    const out = [];
    scopeNodes(scope).forEach((n) => {
      if (!isPatternNode(n) || excl.has(n.id)) return;
      const b = nodeBox(n);
      const dx = b.cx - parentBox.cx, dy = b.cy - parentBox.cy;
      const d = Math.hypot(dx, dy);
      if (d < 1) return;
      const hd = halfDiag(b);
      // радиальный интервал блока [d-hd, d+hd]
      if (d - hd > band.r1 || d + hd < band.r0) return;
      const a = Math.atan2(dy, dx) * 180 / Math.PI;
      // Угловая полуширина: блок + зазор, спроецированные на окружность.
      const w = Math.asin(clamp((hd + TUNING.radialGap) / d, 0, 1)) * 180 / Math.PI;
      out.push({ from: a - w, to: a + w, node: n });
    });
    out.sort((p, q) => p.from - q.from);
    const merged = [];
    out.forEach((iv) => {
      if (merged.length && iv.from <= merged[merged.length - 1].to + 1e-6) {
        merged[merged.length - 1].to = Math.max(merged[merged.length - 1].to, iv.to);
      } else {
        merged.push({ from: iv.from, to: iv.to });
      }
    });
    return merged;
  }

  function freeAngularGaps(merged) {
    // Свободные интервалы в [-180, 180) с корректной обработкой шва ±180:
    // интервалы дублируются со сдвигом ±360, сканируем от -180 до 180.
    const ivs = [];
    merged.forEach((iv) => {
      ivs.push(iv);
      ivs.push({ from: iv.from - 360, to: iv.to - 360 });
      ivs.push({ from: iv.from + 360, to: iv.to + 360 });
    });
    ivs.sort((a, b) => a.from - b.from);
    const gaps = [];
    let cursor = -180;
    for (const iv of ivs) {
      if (iv.to <= cursor) continue;
      const from = Math.max(iv.from, -180);
      if (from > cursor + 0.5) {
        gaps.push({ from: cursor, to: from, span: from - cursor });
      }
      cursor = Math.max(cursor, iv.to);
      if (cursor >= 180) break;
    }
    if (cursor < 180 - 0.5) {
      gaps.push({ from: cursor, to: 180, span: 180 - cursor });
    }
    return gaps.filter((g) => g.span > 1);
  }

  // Свободный сектор, содержащий угол mid (или ближайший к нему).
  // Учёт шва ±180: угловая дистанция через norm180.
  function freeGapAround(merged, mid) {
    const gaps = freeAngularGaps(merged);
    let best = null, bd = Infinity;
    gaps.forEach((g) => {
      let d;
      if (mid >= g.from && mid <= g.to) {
        d = 0;
      } else {
        d = Math.min(Math.abs(norm180(mid - g.from)), Math.abs(norm180(mid - g.to)));
      }
      if (d < bd) { bd = d; best = g; }
    });
    return best;
  }

  // ==================== v0.5.15: ПЕРЕСБОРКА ГЕОМЕТРИИ РАДИУСНОЙ ГРУППЫ ====
  // Радиус и дуга группы пересчитываются под ТЕКУЩЕЕ число членов и
  // текущие отладочные коэффициенты (radialMinR / radialGap). Дуга
  // расширяется в свободном секторе вокруг своей середины — блоки
  // распределяются по доступному месту вокруг материнского блока, а не
  // скучиваются у одного края. Если свободного угла не хватает — радиус
  // растёт до предела поиска.
  function refitRadialGroup(scope, group) {
    const parent = group.parent ? scopeNodeById(scope, group.parent) : null;
    if (!parent) return false;
    const members = group.members.map((m) => scopeNodeById(scope, m.id)).filter(Boolean);
    if (!members.length) return false;
    const pb = nodeBox(parent);
    const boxes = members.map(nodeBox);
    const n = members.length;
    const memberIds = members.map((m) => m.id);

    let maxDiag = 0, maxSide = 0;
    boxes.forEach((b) => {
      maxDiag = Math.max(maxDiag, halfDiag(b));
      maxSide = Math.max(maxSide, b.w, b.h);
    });

    const savedR = Number.isFinite(Number(group.radius)) && Number(group.radius) > 0 ? Number(group.radius) : 0;

    if (Math.abs((group.arcTo || 0) - (group.arcFrom || 0)) >= 359.9) {
      // --- Полный круг: радиус из хордовой формулы dθ = 360/n ---
      let R = savedR || defaultRadialRadius(pb, boxes);
      const dth = (360 / n) * Math.PI / 180;
      if (dth > 0 && dth < Math.PI) {
        const need = (maxSide + TUNING.radialGap) / (2 * Math.sin(dth / 2));
        if (need > R) R = need;
      }
      group.radius = R;
      return true;
    }

    // --- Дуга: расширяем вокруг текущей середины в свободном секторе ---
    const mid = norm180(((group.arcFrom || 0) + (group.arcTo || 0)) / 2);
    const minR = Math.max(TUNING.radialMinR, halfDiag(pb) + maxDiag + TUNING.radialGap);
    // Требуемый полный угол дуги при радиусе R: n промежутков по dθ
    // (слоты дуги стоят через span/n, хорда соседей = 2R·sin(span/2n)).
    const spanNeeded = (R) => n * minAngleDeg(boxes[0], boxes[Math.min(1, n - 1)], R);

    let R = Math.max(savedR, minR);
    let chosen = null;
    let guard = 0;
    while (R <= TUNING.radialMaxSearch && guard < 60) {
      const band = {
        r0: Math.max(0, R - maxDiag - TUNING.radialGap),
        r1: R + maxDiag + TUNING.radialGap,
      };
      const merged = angularObstacles(scope, pb, memberIds.concat([parent.id]), band);
      const gap = freeGapAround(merged, mid);
      if (gap) {
        chosen = chosen || { R: R, gap: gap };
        if (spanNeeded(R) <= gap.span) { chosen = { R: R, gap: gap }; break; }
      }
      R *= 1.2;
      guard++;
    }

    if (chosen) {
      const span = Math.min(spanNeeded(chosen.R), chosen.gap.span);
      let from = mid - span / 2;
      let to = mid + span / 2;
      // Центр дуги сохраняется, но дуга не выходит из свободного сектора.
      if (from < chosen.gap.from) { from = chosen.gap.from; to = from + span; }
      if (to > chosen.gap.to) { to = chosen.gap.to; from = to - span; }
      group.radius = chosen.R;
      group.arcFrom = from;
      group.arcTo = to;
      return true;
    }

    // Совсем нет свободного сектора: держим текущую дугу, но радиус
    // подтягиваем, чтобы хорды соседей не слипались (раздвижение конфликтов
    // — на вызывающем коде).
    const curSpan = Math.max(1, Math.abs((group.arcTo || 0) - (group.arcFrom || 0)));
    const needR = (curSpan > 0.5 && Math.sin((curSpan / n) * Math.PI / 360) > 0.001)
      ? (Math.max(boxes[0].w, boxes[0].h) + TUNING.radialGap) / (2 * Math.sin((curSpan / n) * Math.PI / 360))
      : minR;
    group.radius = Math.max(savedR, minR, needR);
    return true;
  }

  function planRadial(scope, parent, memberNodes, prefer) {
    // Возвращает {radius, arcFrom, arcTo, mode:"circle"|"arc", moved:[...]}
    // prefer: "circle"|"arc"|"auto". При "auto" сначала пытается полный круг,
    // затем дугу в свободном секторе, затем дугу с радиальным отодвиганием.
    const pb = nodeBox(parent);
    const nodes0 = memberNodes && memberNodes.length ? memberNodes : [{ id: "_virtual", shape: "rect", x: 0, y: 0 }];
    const excl = nodes0.map((n) => n.id).concat([parent.id]);
    const memberBoxes = nodes0.map(nodeBox);
    const geo = computeRadialGeometry(pb, memberBoxes, nodes0.length, prefer);
    const n = nodes0.length;
    let maxDiag = geo.maxDiag;

    const fullSpanNeeded = (R) => {
      // Суммарный угловой размер n блоков на окружности радиуса R (градусы).
      const dth = minAngleDeg(memberBoxes[0], memberBoxes[Math.min(1, n - 1)], R);
      return n * dth;
    };

    const obstaclesMax = TUNING.radialMaxSearch;

    function tryCircle() {
      // Ищем радиус, при котором кольцо членов круга не задевает чужие блоки.
      let R = geo.minR;
      while (R <= obstaclesMax) {
        const merged = angularObstacles(scope, pb, excl, { r0: R - maxDiag - TUNING.radialGap, r1: R + maxDiag + TUNING.radialGap });
        // проверяем занятость всех углов членов
        let ok = true;
        const step = 360 / n;
        for (let i = 0; i < n; i++) {
          const a = -90 + step * i;
          if (pointInMerged(merged, a, 2)) { ok = false; break; }
        }
        // также сами члены не должны пересекаться друг с другом: полнота круга
        // гарантируется формулой minAngleDeg, если R достаточен
        if (ok && fullSpanNeeded(R) <= 360 + 1e-6) return { radius: R, mode: "circle" };
        R += 40;
      }
      return null;
    }

    function pointInMerged(band, a, padDeg) {
      const na = norm180(a);
      for (const iv of band) {
        if (na >= iv.from - padDeg && na <= iv.to + padDeg) return true;
        // переход через ±180
        if (iv.to > 180 && na + 360 >= iv.from - padDeg && na + 360 <= iv.to + padDeg) return true;
        if (iv.from < -180 && na - 360 >= iv.from - padDeg && na - 360 <= iv.to + padDeg) return true;
      }
      return false;
    }

    if (prefer !== "arc") {
      const circ = tryCircle();
      if (circ) return { radius: circ.radius, arcFrom: -90, arcTo: 270, mode: "circle", moved: [] };
    }

    // --- Дуга в свободном секторе (кольцо от minR до предела поиска) ---
    const merged = angularObstacles(scope, pb, excl, { r0: Math.max(0, geo.minR - maxDiag), r1: obstaclesMax });
    const gaps = freeAngularGaps(merged);
    gaps.sort((a, b) => b.span - a.span);
    for (const gap of gaps) {
      // Радиус, при котором (n-1) промежутков по dθ влезают в сектор.
      let R = geo.minR;
      // требуемый полный угол дуги при радиусе R:
      const spanNeeded = (R) => {
        if (n === 1) return minAngleDeg(memberBoxes[0], memberBoxes[0], R);
        const dth = minAngleDeg(memberBoxes[0], memberBoxes[Math.min(1, n - 1)], R);
        return (n - 1) * dth + minAngleDeg(memberBoxes[0], memberBoxes[0], R);
      };
      let guard = 0;
      while (spanNeeded(R) > gap.span && R < obstaclesMax && guard < 60) {
        R *= 1.15;
        guard++;
      }
      if (spanNeeded(R) <= gap.span || R >= obstaclesMax) {
        const span = Math.min(spanNeeded(R), gap.span);
        const mid = (gap.from + gap.to) / 2;
        return {
          radius: R,
          arcFrom: mid - span / 2,
          arcTo: mid + span / 2,
          mode: "arc",
          moved: [],
        };
      }
    }
    // Совсем нет места: дуга в самом большом секторе с упиранием в предел,
    // пересечения разрешит радиальный сдвиг вызывающего кода.
    const big = gaps.length ? gaps[0] : { from: -90, to: 90, span: 180 };
    const span = Math.min(big.span, 180);
    const mid = (big.from + big.to) / 2;
    return {
      radius: Math.max(geo.minR, Math.min(obstaclesMax, geo.minR * 1.6)),
      arcFrom: mid - span / 2,
      arcTo: mid + span / 2,
      mode: "arc",
      moved: [],
      needsPush: true,
    };
  }

  function radialPushResolve(scope, parent, group, exclIds) {
    // Радиальное отодвигание блоков, пересекающихся с членами новой
    // радиусной группы: двигаем юнит вдоль луча от родителя (наружу/внутрь —
    // куда меньше препятствий).
    const pb = nodeBox(parent);
    const slots = groupSlots(scope, group);
    const moved = [];
    slots.forEach((s) => {
      const sBox = boxAt(s.x, s.y, { w: NODE_W_G, h: NODE_H_G });
      const list = occupiedBoxes(scope, exclIds);
      list.forEach((o) => {
        if (!boxesOverlap(o.box, sBox, -2)) return;
        // юнит, содержащий этот блок
        const units = buildUnits(scope, exclIds);
        const unit = units.find((u) => u.ids.indexOf(o.node.id) >= 0);
        if (!unit) return;
        const ux = (unit.box.minx + unit.box.maxx) / 2;
        const uy = (unit.box.miny + unit.box.maxy) / 2;
        let dx = ux - pb.cx, dy = uy - pb.cy;
        const len = Math.hypot(dx, dy) || 1;
        dx /= len; dy /= len;
        // сдвигаем наружу на величину пересечения + зазор
        const push = Math.max(sBox.w, sBox.h) + TUNING.minGap;
        moved.push({ unit: unit, dx: dx * push, dy: dy * push });
      });
    });
    return moved;
  }

  // Виртуальные размеры блока по умолчанию (для прикидочных проверок).
  const NODE_W_G = 120;
  const NODE_H_G = 50;

  // ==================== ОПТИМИЗАТОР РАЗМЕЩЕНИЯ ====================
  // Варианты: A) свободный сдвиг группы по оси; B) push-apart соседей;
  // C) смена стороны (зеркальный модификатор). Отсечка по числу ходов.

  function axisOfPattern(pattern, modifier) {
    if (pattern === "stack") return "y";
    if (pattern === "row") return modifier === "above" || modifier === "below" ? "x" : "x";
    return "x";
  }

  function mirrorModifier(pattern, modifier) {
    if (pattern === "stack") {
      const map = {
        "right-down": "left-down", "left-down": "right-down",
        "right-up": "left-up", "left-up": "right-up",
        "right-center": "left-center", "left-center": "right-center",
      };
      return map[modifier] || null;
    }
    if (pattern === "row") {
      const map = { "above": "below", "below": "above", "right": "left", "left": "right" };
      return map[modifier] || null;
    }
    return null;
  }

  function groupBBoxFromSlots(slots, memberBoxes) {
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    slots.forEach((s, i) => {
      const b = memberBoxes[i];
      minx = Math.min(minx, s.x - b.w / 2); miny = Math.min(miny, s.y - b.h / 2);
      maxx = Math.max(maxx, s.x + b.w / 2); maxy = Math.max(maxy, s.y + b.h / 2);
    });
    return { minx, miny, maxx, maxy };
  }

  function planLinearPlacement(scope, parent, memberNodes, pattern, modifier, extra) {
    // extra: { existingGroup, insertIndex } — вставка в существующую группу.
    const pb = nodeBox(parent);
    const excl = memberNodes.map((n) => n.id).concat([parent.id]);
    const memberBoxes = memberNodes.map(nodeBox);
    const axis = axisOfPattern(pattern, modifier);

    // Идеальные слоты (без offset).
    const slots0 = computeSlots(pattern, modifier, pb, memberBoxes, null);
    const bb0 = groupBBoxFromSlots(slots0, memberBoxes);

    // Учитываем членов существующей группы (они тоже переезжают при вставке):
    // bbox всей объединённой группы, а её члены — не препятствия.
    let allSlots = slots0;
    let allBoxes = memberBoxes;
    let baseBBox = bb0;
    if (extra && extra.existingGroup) {
      const g = extra.existingGroup;
      g.members.forEach((m) => excl.push(m.id));
      const mergedNodes = g.members.map((m) => scopeNodeById(scope, m.id)).filter(Boolean);
      const idx = clamp(extra.insertIndex == null ? mergedNodes.length : extra.insertIndex, 0, mergedNodes.length);
      mergedNodes.splice(idx, 0, ...memberNodes);
      const mergedBoxes = mergedNodes.map(nodeBox);
      // v0.5.16: вставка в существующую группу учитывает её индивидуальные параметры
      allSlots = computeSlots(pattern, g.modifier, pb, mergedBoxes, {
        params: g.params,
        radius: g.radius,
        arcFrom: g.arcFrom,
        arcTo: g.arcTo,
      });
      allBoxes = mergedBoxes;
      baseBBox = groupBBoxFromSlots(allSlots, mergedBoxes);
    }

    const variants = [];
    const budget = TUNING.maxCascade;

    // --- Вариант A: свободный сдвиг по оси (отдельно в каждую сторону) ---
    // v0.5.16: для существующей группы с индивидуальным шагом ищем место
    // с шагом этой группы, а не стандартным.
    const egStep = (extra && extra.existingGroup && extra.existingGroup.params)
      ? (pattern === "stack"
        ? (Number.isFinite(Number(extra.existingGroup.params.stepY)) ? Number(extra.existingGroup.params.stepY) : TUNING.stepY)
        : (Number.isFinite(Number(extra.existingGroup.params.stepX)) ? Number(extra.existingGroup.params.stepX) : TUNING.rowStepX))
      : null;
    const step = egStep != null ? egStep : ((pattern === "stack") ? TUNING.stepY : TUNING.rowStepX);
    const dirFound = [false, false, false]; // [0] — без сдвига, [1] — +, [2] — -
    for (let k = 0; k <= TUNING.maxShiftSteps && !(dirFound[0] && dirFound[1] && dirFound[2]); k++) {
      const ks = k === 0 ? [0] : [k, -k];
      for (const kk of ks) {
        const slot = kk === 0 ? 0 : (kk > 0 ? 1 : 2);
        if (dirFound[slot]) continue;
        const d = kk * step;
        const bb = {
          minx: baseBBox.minx + (axis === "x" ? d : 0),
          maxx: baseBBox.maxx + (axis === "x" ? d : 0),
          miny: baseBBox.miny + (axis === "y" ? d : 0),
          maxy: baseBBox.maxy + (axis === "y" ? d : 0),
        };
        if (!regionFree(scope, bb, excl)) {
          dirFound[slot] = true;
          variants.push({
            kind: "shift",
            shift: d,
            movedCount: 0,
            disp: 0,
            cost: TUNING.wAsym * Math.abs(d),
          });
        }
      }
    }

    // --- Вариант B: push-apart на месте (родитель — неподвижное препятствие) ---
    {
      const units = buildUnits(scope, excl);
      units.push({
        ids: [parent.id],
        box: { minx: pb.x, miny: pb.y, maxx: pb.x + pb.w, maxy: pb.y + pb.h },
        immovable: true,
      });
      const moved = pushUnitsAlongAxis(units, axis, baseBBox[axis === "x" ? "minx" : "miny"], baseBBox[axis === "x" ? "maxx" : "maxy"], budget);
      if (moved) {
        let disp = 0;
        let cnt = 0;
        moved.forEach((m) => { disp += Math.abs(m.delta) * m.unit.ids.length; cnt += m.unit.ids.length; });
        variants.push({
          kind: "push",
          shift: 0,
          movedCount: cnt,
          disp: disp,
          plan: moved,
          cost: TUNING.wMove * disp + TUNING.wMovedCount * cnt,
        });
      }
    }

    // --- Вариант C: зеркальный модификатор ---
    const mir = mirrorModifier(pattern, modifier);
    if (mir && !(extra && extra.existingGroup)) {
      const slotsM = computeSlots(pattern, mir, pb, memberBoxes, null);
      const bbM = groupBBoxFromSlots(slotsM, memberBoxes);
      const blocker = regionFree(scope, bbM, excl);
      if (!blocker) {
        variants.push({
          kind: "flip",
          modifier: mir,
          shift: 0,
          movedCount: 0,
          disp: 0,
          cost: TUNING.wFlip,
        });
      } else {
        const units = buildUnits(scope, excl);
        units.push({
          ids: [parent.id],
          box: { minx: pb.x, miny: pb.y, maxx: pb.x + pb.w, maxy: pb.y + pb.h },
          immovable: true,
        });
        const moved = pushUnitsAlongAxis(units, axis, bbM[axis === "x" ? "minx" : "miny"], bbM[axis === "x" ? "maxx" : "maxy"], budget);
        if (moved) {
          let disp = 0;
          let cnt = 0;
          moved.forEach((m) => { disp += Math.abs(m.delta) * m.unit.ids.length; cnt += m.unit.ids.length; });
          variants.push({
            kind: "flip-push",
            modifier: mir,
            shift: 0,
            movedCount: cnt,
            disp: disp,
            plan: moved,
            cost: TUNING.wFlip + TUNING.wMove * disp + TUNING.wMovedCount * cnt,
          });
        }
      }
    }

    // --- Отсечка по числу ходов (защита от комбинаторики) ---
    let bestMoves = Infinity;
    variants.forEach((v) => { bestMoves = Math.min(bestMoves, v.movedCount); });
    const cutoff = bestMoves * TUNING.cutoffMult + TUNING.cutoffBase;
    const allowed = variants.filter((v) => v.movedCount <= cutoff);
    allowed.sort((a, b) => a.cost - b.cost);
    return {
      slots: allSlots,
      memberBoxes: allBoxes,
      variants: allowed,
      axis: axis,
      step: step,
      baseBBox: baseBBox,
    };
  }

  // ==================== РАЗРЕШЕНИЕ ПЕРЕСЕЧЕНИЙ (v0.5.14) ====================
  // Финальная подстройка после авторасстановки: юниты (явные группы целиком,
  // неявные группы, свободные блоки), оказавшиеся в критичном сближении
  // (расширенные на minGap/2 рамки пересекаются), раздвигаются по оси
  // минимальной пенетрации. Юниты, содержащие immovable-блоки (например,
  // родитель свежей привязки), не двигаются — отодвигается сосед.

  function translateUnitBy(scope, unit, dx, dy) {
    if (!dx && !dy) return;
    unit.ids.forEach((id) => {
      const n = scopeNodeById(scope, id);
      if (n) { n.x += dx; n.y += dy; }
    });
    // Группа целиком: сдвигаем её offset, чтобы слоты не «разъезжались»
    // при следующем пересчёте (позиции членов уже сдвинуты выше).
    // v0.6.2: у слитого юнита несколько групп — едем всеми, чей родитель
    // остался вне юнита.
    unitGroupList(unit).forEach((g) => {
      if (g && unit.ids.indexOf(g.parent) < 0) {
        g.offset.dx += dx;
        g.offset.dy += dy;
      }
    });
  }

  function resolveCollisions(scope, opts) {
    opts = opts || {};
    const gap = TUNING.minGap;
    const passes = Math.max(1, TUNING.resolvePasses || 3);
    const immovable = new Set(opts.immovableIds || []);
    let resolved = 0;
    for (let pass = 0; pass < passes; pass++) {
      const units = buildUnits(scope, opts.excludeIds || []);
      let moved = 0;
      for (let i = 0; i < units.length; i++) {
        for (let j = i + 1; j < units.length; j++) {
          const a = units[i], b = units[j];
          // Расширенные рамки: пересечение = критичное сближение.
          // ovX2/ovY2 — перекрытие рамок, увеличенное на зазор minGap:
          // положительное значение = блоки ближе minGap друг к другу.
          const ovX2 = Math.min(a.box.maxx, b.box.maxx) - Math.max(a.box.minx, b.box.minx) + gap;
          const ovY2 = Math.min(a.box.maxy, b.box.maxy) - Math.max(a.box.miny, b.box.miny) + gap;
          if (ovX2 <= 0 || ovY2 <= 0) continue; // зазор достаточный
          const aImm = a.ids.some((id) => immovable.has(id));
          const bImm = b.ids.some((id) => immovable.has(id));
          if (aImm && bImm) continue; // оба неподвижны — разойтись не можем
          // Ось минимальной пенетрации и направление (по центрам).
          let axis, ov, sign;
          if (ovX2 <= ovY2) {
            axis = "x"; ov = ovX2;
            const ca = (a.box.minx + a.box.maxx) / 2, cb = (b.box.minx + b.box.maxx) / 2;
            sign = cb >= ca ? 1 : -1;
          } else {
            axis = "y"; ov = ovY2;
            const ca = (a.box.miny + a.box.maxy) / 2, cb = (b.box.miny + b.box.maxy) / 2;
            sign = cb >= ca ? 1 : -1;
          }
          // Распределение: неподвижный сосед не двигается; иначе — обратно
          // пропорционально размеру юнита (меньший уходит дальше).
          let da, db;
          if (aImm) { da = 0; db = ov * sign; }
          else if (bImm) { da = -ov * sign; db = 0; }
          else {
            const wa = 1 / Math.max(1, a.ids.length);
            const wb = 1 / Math.max(1, b.ids.length);
            const tot = wa + wb;
            da = -ov * (wb / tot) * sign;
            db = ov * (wa / tot) * sign;
          }
          if (da) {
            translateUnitBy(scope, a, axis === "x" ? da : 0, axis === "y" ? da : 0);
            if (axis === "x") { a.box.minx += da; a.box.maxx += da; } else { a.box.miny += da; a.box.maxy += da; }
          }
          if (db) {
            translateUnitBy(scope, b, axis === "x" ? db : 0, axis === "y" ? db : 0);
            if (axis === "x") { b.box.minx += db; b.box.maxx += db; } else { b.box.miny += db; b.box.maxy += db; }
          }
          moved++;
          resolved++;
        }
      }
      if (!moved) break;
    }
    return resolved;
  }

  // ==================== ПУБЛИЧНЫЕ ОПЕРАЦИИ РАССТАНОВКИ ====================

  function placeNodes(opts) {
    // opts: { scope, parent, pattern, modifier, nodeIds, slot }
    // Возвращает { ok, groupId, applied } или { ok:false, error }
    const scope = opts.scope;
    const data = scope.data;
    if (!data) return { ok: false, error: "no scope data" };
    const parent = scopeNodeById(scope, opts.parent);
    if (!parent) return { ok: false, error: "parent not found: " + opts.parent };
    if (parent.shape === "note") return { ok: false, error: "parent is note" };
    const pattern = ["stack", "row", "radial"].indexOf(opts.pattern) >= 0 ? opts.pattern : null;
    if (!pattern) return { ok: false, error: "bad pattern: " + opts.pattern };
    let modifier = opts.modifier || (pattern === "stack" ? "right-center" : pattern === "row" ? "below" : "auto");
    if (pattern === "stack" && STACK_MODS.indexOf(modifier) < 0) return { ok: false, error: "bad stack modifier: " + modifier };
    if (pattern === "row" && ROW_MODS.indexOf(modifier) < 0) return { ok: false, error: "bad row modifier: " + modifier };

    const nodes = (opts.nodeIds || []).map((id) => scopeNodeById(scope, id)).filter(Boolean).filter(isPatternNode);
    if (nodes.length === 0) return { ok: false, error: "no valid nodes" };

    // Отвязываем от старых групп (позиции не меняются).
    nodes.forEach((n) => detachFromGroup(scope, n.id));

    // Существующая группа с той же комбинацией?
    let existingGroup = null;
    if (modifier !== "auto") {
      existingGroup = scopeGroups(scope).find((g) =>
        g.parent === parent.id && g.pattern === pattern && g.modifier === modifier) || null;
    }


    if (pattern === "radial") {
      return placeRadial(scope, parent, nodes, modifier, existingGroup, opts);
    }

    // --- Стопка / ряд ---
    const insertIndex = (existingGroup && Number.isFinite(Number(opts.slot)))
      ? clamp(Number(opts.slot), 0, existingGroup.members.length)
      : null;

    const plan = planLinearPlacement(scope, parent, nodes, pattern,
      existingGroup ? existingGroup.modifier : modifier,
      { existingGroup: existingGroup, insertIndex: insertIndex });
    if (!plan.variants.length) {
      // нет вариантов вообще — ставим как есть (без сдвигов)
      plan.variants.push({ kind: "shift", shift: 0, movedCount: 0, disp: 0, cost: 0 });
    }
    const v = plan.variants[0];

    // Применяем выбранный вариант.
    let group = existingGroup;
    if (v.kind === "flip" || v.kind === "flip-push") {
      modifier = v.modifier;
      existingGroup = null;
      group = null;
    }
    if (!group) {
      group = {
        id: newGroupId(data),
        parent: parent.id,
        pattern: pattern,
        modifier: modifier,
        offset: { dx: 0, dy: 0 },
        radius: null, arcFrom: null, arcTo: null,
        members: [],
      };
      scopeGroups(scope).push(group);
    } else if (group.pattern !== pattern) {
      return { ok: false, error: "group pattern mismatch" };
    }

    // Составляем итоговый список членов с учётом вставки.
    const insertAt = group === existingGroup && insertIndex != null
      ? insertIndex
      : group.members.length;
    const newMembers = nodes.map((n) => ({ id: n.id, tweak: { dx: 0, dy: 0 } }));
    group.members.splice(insertAt, 0, ...newMembers);

    // Смещение группы (свободный сдвиг).
    if (v.shift) {
      if (plan.axis === "x") group.offset.dx += v.shift;
      else group.offset.dy += v.shift;
    }

    // Push существующих юнитов.
    let pushedInfo = { count: 0, disp: 0 };
    if (v.plan) {
      pushedInfo = applyAxisPush(scope, plan.axis, v.plan);
    }

    // Расставляем всех членов группы по слотам (с учётом нового offset).
    applySlotsToNodes(scope, group);

    // v0.5.14: финальное раздвижение критичных сближений с чужими юнитами
    // (в т.ч. группами других типов) — родитель неприкосновенен.
    const resolvedN = resolveCollisions(scope, { immovableIds: [parent.id] });

    return {
      ok: true,
      groupId: group.id,
      applied: { variant: v.kind, shift: v.shift || 0, pushed: pushedInfo.count, resolved: resolvedN, modifier: group.modifier },
    };
  }

  function placeRadial(scope, parent, nodes, modifier, existingGroup, opts) {
    const data = scope.data;
    const prefer = (opts && opts.radialPrefer) || (["circle", "arc", "auto"].indexOf(modifier) >= 0 ? modifier : "auto");
    let group = existingGroup;
    let geo;
    if (group) {
      // Добавление в существующую радиусную группу: геометрия пересобирается
      // ПОД НОВОЕ ЧИСЛО ЧЛЕНОВ (v0.5.15) — дуга расширяется в свободном
      // секторе, радиус подтягивается по хордам (тип привязки сохраняется).
      geo = { radius: group.radius, arcFrom: group.arcFrom, arcTo: group.arcTo, mode: Math.abs((group.arcTo || 0) - (group.arcFrom || 0)) >= 359.9 ? "circle" : "arc" };
    } else {
      geo = planRadial(scope, parent, nodes, prefer);
    }
    if (!group) {
      group = {
        id: newGroupId(data),
        parent: parent.id,
        pattern: "radial",
        modifier: geo.mode,
        offset: { dx: 0, dy: 0 },
        radius: geo.radius,
        arcFrom: geo.arcFrom,
        arcTo: geo.arcTo,
        members: [],
      };
      scopeGroups(scope).push(group);
    }
    const insertAt = (existingGroup && Number.isFinite(Number(opts.slot)))
      ? clamp(Number(opts.slot), 0, existingGroup.members.length)
      : group.members.length;
    group.members.splice(insertAt, 0, ...nodes.map((n) => ({ id: n.id, tweak: { dx: 0, dy: 0 } })));
    // v0.5.15: пересборка геометрии существующей группы под новое число
    // членов (раньше радиус рос только по старым членам, а новые
    // вставленные скуичвались в прежнюю дугу).
    if (existingGroup) refitRadialGroup(scope, group);
    applySlotsToNodes(scope, group);
    // Радиальное отодвигание пересечений (только для новых групп без места).
    if (geo.needsPush) {
      const excl = nodes.map((n) => n.id).concat([parent.id]);
      const moved = radialPushResolve(scope, parent, group, excl);
      const done = new Set();
      moved.forEach(({ unit, dx, dy }) => {
        if (done.has(unit)) return;
        done.add(unit);
        unit.ids.forEach((id) => {
          const n = scopeNodeById(scope, id);
          if (n) { n.x += dx; n.y += dy; }
        });
        // v0.6.2: offset у всех групп юнита, чей родитель не сдвинулся
        unitGroupList(unit).forEach((g) => {
          if (g && !unit.ids.includes(g.parent)) {
            g.offset.dx += dx;
            g.offset.dy += dy;
          }
        });
      });
    }
    // v0.5.14: раздвижение критичных сближений кольца с чужими юнитами.
    resolveCollisions(scope, { immovableIds: [parent.id] });
    return {
      ok: true,
      groupId: group.id,
      applied: { variant: geo.mode, radius: Math.round(group.radius), modifier: group.modifier },
    };
  }

  function freeNodes(scope, nodeIds) {
    // Снять привязку: блоки остаются на текущих координатах.
    // v0.5.15: группы, потерявшие членов, компактуются — освободившиеся
    // места занимают следующие по номеру элементы.
    let removed = 0;
    const affected = [];
    (nodeIds || []).forEach((id) => {
      const found = findGroupOf(scope, id);
      if (found) affected.push(found.group);
      if (detachFromGroup(scope, id)) removed++;
    });
    affected.forEach((g) => compactGroupAfterRemoval(scope, g));
    // v0.5.15: разводим критичные сближения после компактации.
    resolveCollisions(scope, { immovableIds: nodeIds || [] });
    return { ok: true, removed: removed };
  }

  function setModifier(scope, nodeIds, modifier) {
    // Перенос привязанных блоков в НОВУЮ группу с другим модификатором
    // (жест смены модификатора). Блоки должны быть привязаны к группам
    // одного родителя и одного паттерна.
    const ids = (nodeIds || []).slice();
    if (!ids.length) return { ok: false, error: "no nodes" };
    const found = findGroupOf(scope, ids[0]);
    if (!found) return { ok: false, error: "node not bound: " + ids[0] };
    const src = found.group;
    const parent = src.parent ? scopeNodeById(scope, src.parent) : null;
    if (!parent) return { ok: false, error: "group has no parent" };
    if (src.pattern === "stack" && STACK_MODS.indexOf(modifier) < 0) return { ok: false, error: "bad stack modifier" };
    if (src.pattern === "row" && ROW_MODS.indexOf(modifier) < 0) return { ok: false, error: "bad row modifier" };

    // Отбираем выбранные члены (в порядке их индексов) — только из src.
    const moving = ids
      .map((id) => ({ id: id, idx: src.members.findIndex((m) => m.id === id) }))
      .filter((x) => x.idx >= 0)
      .sort((a, b) => a.idx - b.idx);
    if (!moving.length) return { ok: false, error: "nodes not in same group" };

    // Создаём новую группу и переносим.
    const data = scope.data;
    const newGroup = {
      id: newGroupId(data),
      parent: src.parent,
      pattern: src.pattern,
      modifier: modifier,
      offset: { dx: 0, dy: 0 },
      radius: null, arcFrom: null, arcTo: null,
      // v0.5.16: индивидуальные параметры группы переезжают вместе с блоками
      params: (src.pattern !== "radial" && src.params && typeof src.params === "object")
        ? Object.assign({}, src.params) : undefined,
      members: moving.map((m) => {
        const old = src.members[m.idx];
        return { id: m.id, tweak: old ? { dx: old.tweak.dx, dy: old.tweak.dy } : { dx: 0, dy: 0 } };
      }),
    };
    // Удаляем из старой (с конца, чтобы индексы не поехали).
    moving.slice().reverse().forEach((m) => src.members.splice(m.idx, 1));
    if (src.members.length === 0) {
      const arr = scopeGroups(scope);
      arr.splice(arr.indexOf(src), 1);
    } else {
      // v0.5.15: компактация исходной группы — освободившиеся места
      // занимают следующие по номеру члены.
      compactGroupAfterRemoval(scope, src);
    }
    scopeGroups(scope).push(newGroup);

    // Расставляем новую группу с оптимизацией места (стопки/ряды) или
    // пересчётом геометрии (радиусные).
    if (newGroup.pattern === "radial") {
      const prefer = ["circle", "arc"].indexOf(modifier) >= 0 ? modifier : "auto";
      const geo = planRadial(scope, parent, newGroup.members.map((m) => scopeNodeById(scope, m.id)).filter(Boolean), prefer);
      newGroup.modifier = geo.mode;
      newGroup.radius = geo.radius;
      newGroup.arcFrom = geo.arcFrom;
      newGroup.arcTo = geo.arcTo;
      applySlotsToNodes(scope, newGroup);
      if (geo.needsPush) {
        const excl = newGroup.members.map((m) => m.id).concat([parent.id]);
        const moved = radialPushResolve(scope, parent, newGroup, excl);
        const done = new Set();
        moved.forEach(({ unit, dx, dy }) => {
          if (done.has(unit)) return;
          done.add(unit);
          unit.ids.forEach((id) => {
            const n = scopeNodeById(scope, id);
            if (n) { n.x += dx; n.y += dy; }
          });
          // v0.6.2: offset у всех групп юнита, чей родитель не сдвинулся
          unitGroupList(unit).forEach((g) => {
            if (g && !unit.ids.includes(g.parent)) {
              g.offset.dx += dx;
              g.offset.dy += dy;
            }
          });
        });
      }
    } else {
      const nodes = newGroup.members.map((m) => scopeNodeById(scope, m.id)).filter(Boolean);
      const plan = planLinearPlacement(scope, parent, nodes, newGroup.pattern, modifier, null);
      const v = plan.variants.length ? plan.variants[0] : { kind: "shift", shift: 0 };
      if (v.modifier) newGroup.modifier = v.modifier;
      if (v.shift) {
        if (plan.axis === "x") newGroup.offset.dx += v.shift;
        else newGroup.offset.dy += v.shift;
      }
      if (v.plan) applyAxisPush(scope, plan.axis, v.plan);
      applySlotsToNodes(scope, newGroup);
    }
    // v0.5.14: раздвижение критичных сближений после смены модификатора.
    resolveCollisions(scope, { immovableIds: [parent.id] });
    return { ok: true, groupId: newGroup.id };
  }

  function onNodeDeleted(data, nodeId) {
    // Очистка групп при удалении блока: убираем из членов; группы,
    // заякоренные на удалённом блоке, распускаются (члены остаются на
    // текущих координатах).
    // v0.5.15: выжившие группы компактуются — освободившееся место
    // занимают следующие по номеру элементы.
    if (!data || !Array.isArray(data.layoutGroups)) return;
    const scope = { frame: null, data: data };
    const affected = [];
    data.layoutGroups = data.layoutGroups.filter((g) => {
      const before = g.members.length;
      g.members = g.members.filter((m) => m.id !== nodeId);
      if (g.parent === nodeId) return false; // распуск
      if (g.members.length > 0) {
        if (g.members.length !== before) affected.push(g);
        return true;
      }
      return false;
    });
    affected.forEach((g) => compactGroupAfterRemoval(scope, g));
    // v0.5.15: компактация могла придвинуть членов к чужим блокам — разводим
    // критичные сближения (двигаются только выжившие юниты).
    resolveCollisions(scope, {});
  }

  function recomputeAll(scope) {
    // «Пересчитать группы» из отладочного меню: применяем сохранённые
    // конфигурации к текущим настройкам шагов. Порядок групп важен —
    // двигаем снизу вверх (дочерние группы после родительских).
    // v0.5.15: радиусные группы пересобирают геометрию под текущие
    // коэффициенты (radialMinR / radialGap) — отладочные параметры
    // радиусного расположения заработали на уже существующих группах.
    const groups = scopeGroups(scope).slice();
    groups.forEach((g) => {
      if (g.pattern === "radial") refitRadialGroup(scope, g);
      applySlotsToNodes(scope, g);
    });
    // v0.5.15: финальное раздвижение критичных сближений после пересчёта.
    resolveCollisions(scope, {});
    return groups.length;
  }

  // ==================== DRAG-СОПРОВОЖДЕНИЕ ====================
  // 1) Тянем родителя — его явные группы едут следом (паттерн сохраняется).
  // 2) Тянем член неявной группы «вдоль паттерна» — соседи едут тоже.
  // 3) Отпускаем член явной группы: в окрестности точки привязки —
  //    запоминаем tweak; дальше — отсоединение от группы.

  const drag = {
    onNodeMove: function (node, dx, dy, selectedIds) {
      if (!node || (!dx && !dy)) return;
      const scope = (window.schemeScopeOfNodeObj ? window.schemeScopeOfNodeObj(node) : null) || { frame: null, data: window.ws() };
      const sel = new Set(selectedIds || []);

      // Родитель явных групп тянет своих членов (не входящих в выделение).
      const anchored = groupsAnchoredAt(scope, node.id);
      if (anchored.length) {
        anchored.forEach((g) => {
          g.members.forEach((m) => {
            if (sel.has(m.id)) return;
            const n = scopeNodeById(scope, m.id);
            if (n) { n.x += dx; n.y += dy; }
          });
        });
        return;
      }

      // v0.6.0b: неявные группы удалены — свободные блоки двигаются
      // поодиночке, «следование вдоль паттерна» больше не существует.
    },

    onNodeUp: function (node, moved) {
      if (!node) return null;
      const scope = (window.schemeScopeOfNodeObj ? window.schemeScopeOfNodeObj(node) : null) || { frame: null, data: window.ws() };

      // Жест 2: сброс на точку смены модификатора (только в той же схеме).
      if (g2.active && g2.points.length && sameScope(scope, g2.scope)) {
        const hit = nearestPoint(g2.points, node.x, node.y, TUNING.anchorGrabR);
        if (hit && hit.modifier !== g2.srcModifier) {
          const scopeSel = getSelection().filter((id) => {
            const f = findGroupOf(scope, id);
            return f && f.group === g2.srcGroup;
          });
          const ids = scopeSel.length ? scopeSel : [node.id];
          const res = setModifier(scope, ids, hit.modifier);
          g2.reset();
          if (res.ok) {
            if (window.markUnsaved) window.markUnsaved();
            if (window.renderGraph) window.renderGraph();
          }
          return { rebound: res.ok };
        }
      }

      // Член явной группы: tweak или отсоединение.
      const found = findGroupOf(scope, node.id);
      if (found && moved) {
        const g = found.group;
        const slots = groupSlots(scope, g);
        const s = slots[found.index];
        if (s) {
          const ddx = node.x - s.x;
          const ddy = node.y - s.y;
          const dist = Math.hypot(ddx, ddy);
          if (dist <= TUNING.tweakRadius) {
            // остаётся в группе: смещение от точки привязки сохраняется
            g.members[found.index].tweak.dx = ddx;
            g.members[found.index].tweak.dy = ddy;
          } else {
            // вышел за радиус окрестности — отсоединяется от группы;
            // v0.5.15: группа компактуется — освободившееся место занимают
            // следующие по номеру члены; раздвижение — отсоединённый блок
            // (его только что поставил пользователь) неприкосновенен.
            detachFromGroup(scope, node.id);
            compactGroupAfterRemoval(scope, g);
            resolveCollisions(scope, { immovableIds: [node.id] });
            return { detached: true };
          }
        }
      }
      return null;
    },
  };

  // ==================== ЖЕСТ 1: СОЗДАНИЕ БЛОКА ИЗ ПОРТА ====================
  // Пользователь тянет связь из порта, возвращает курсор на исходный блок
  // и удерживает — под блоком появляются 3 пиктограммы паттернов; наведение
  // на пиктограмму зажигает точки привязки (существующие слоты группы +
  // гипотетические модификаторы). Отпускание на точке создаёт блок и
  // привязывает его в выбранную позицию.

  const g1 = {
    active: false,
    srcNode: null,
    scope: null,
    pattern: null,       // выбранная пиктограмма ("stack"|"row"|"radial")
    points: [],          // [{x,y,modifier,groupId,slot,label}] — absolute coords
    pictRects: [],       // [{x,y,w,h,pattern}] — absolute coords
    dwellStart: 0,
    dwellPos: null,
    pictHover: null,
    pictHoverSince: 0,
  };

  const g2 = {
    active: false,
    srcGroup: null,
    srcModifier: null,
    pattern: null,
    parent: null,
    points: [],
    pointsShown: false,
    lastSelectionKey: "",
    reset: function () {
      this.active = false; this.srcGroup = null; this.srcModifier = null;
      this.pattern = null; this.parent = null; this.points = [];
      this.pointsShown = false; this.lastSelectionKey = "";
      // v0.5.16: панель настроек привязана к группе жеста 2 — при сбросе
      // жеста (смена выделения, undo, роспуск группы) закрываем её и
      // коммитим отложенный чекпойн подстройки параметров.
      closeTunePanel(true);
    },
  };

  function pointerInScope(e, scope) {
    const gp = window.getGraphPos(e);
    if (scope && scope.frame && window.asmContentPoint) {
      return window.asmContentPoint(scope.frame, gp.x, gp.y);
    }
    return gp;
  }

  function sameScope(a, b) {
    // Объекты scope создаются заново при каждом вызове — сравниваем по сути.
    if (!a || !b) return false;
    return (a.data === b.data) && ((a.frame || null) === (b.frame || null));
  }

  function getSelection() {
    // selectedNodes — top-level let-переменная app.js: она живёт в общем
    // лексическом окружении классических скриптов, но НЕ в свойстве window,
    // поэтому чтение идёт по имени (typeof безопасен при отсутствии).
    try {
      if (typeof selectedNodes !== "undefined" && Array.isArray(selectedNodes)) {
        return selectedNodes;
      }
    } catch (e) { /* binding ещё не создан — идём в fallback */ }
    return window.selectedNodes || [];
  }

  function toAbsolute(scope, x, y) {
    if (scope && scope.frame && window.schemeAbsPointForScope) {
      const p = window.schemeAbsPointForScope(scope, x, y);
      return { x: p.x, y: p.y };
    }
    return { x: x, y: y };
  }

  function nearestPoint(points, x, y, r) {
    let best = null, bd = r != null ? r * r : Infinity;
    points.forEach((p) => {
      const d = (p.x - x) * (p.x - x) + (p.y - y) * (p.y - y);
      if (d <= bd) { bd = d; best = p; }
    });
    return best;
  }

  // v0.5.14: слежение за курсором для подсветки точек привязки — «при
  // попадании в радиус привязки точка светится сильнее». Глобальный
  // capture-слушатель обновляет координаты и перерисовывает оверлей,
  // когда точки смены модификатора (жест 2) показаны.
  let lastPointer = { x: null, y: null };
  document.addEventListener("mousemove", (e) => {
    lastPointer.x = e.clientX;
    lastPointer.y = e.clientY;
    if (!g1.active && g2.active && g2.pointsShown) renderOverlay();
  }, true);

  function pointerScopePos(scope) {
    if (lastPointer.x == null || !window.getGraphPos) return null;
    const gp = window.getGraphPos({ clientX: lastPointer.x, clientY: lastPointer.y });
    if (scope && scope.frame && window.asmContentPoint) {
      return window.asmContentPoint(scope.frame, gp.x, gp.y);
    }
    return gp;
  }

  const gesture = {
    state: g1,
    reset: function () {
      g1.active = false;
      g1.srcNode = null; g1.scope = null;
      g1.pattern = null; g1.points = []; g1.pictRects = [];
      g1.dwellStart = 0; g1.dwellPos = null; g1.pictHover = null;
      g1.pendingSrc = null; g1.pointerClient = null; g1.spos = null;
      this._stopTimer();
      hideOverlay();
    },

    // v0.5.14: таймер удержания — пиктограммы появляются без движения
    // мыши (dwell-логика раньше срабатывала только на mousemove).
    _startTimer: function () {
      if (this._timer) return;
      this._timer = setInterval(() => {
        // Жест отменён приложением (соединение сброшено)?
        let alive = true;
        try {
          if (typeof connectingNode !== "undefined" && !connectingNode) alive = false;
        } catch (err) { /* переменная недоступна — считаем живым */ }
        if (!alive || (!g1.srcNode && !g1.pendingSrc)) { if (!alive) this.reset(); return; }
        const src = g1.srcNode || g1.pendingSrc;
        const e = g1.pointerClient
          ? { clientX: g1.pointerClient.x, clientY: g1.pointerClient.y }
          : null;
        if (e) this.onConnectMove(e, src);
      }, Math.max(50, TUNING.dwellTickMs || 100));
    },

    _stopTimer: function () {
      if (this._timer) { clearInterval(this._timer); this._timer = null; }
    },

    // Вызывается из app.js на mousedown порта связи: запускает таймер
    // удержания и сразу оценивает dwell (курсор уже у блока).
    onConnectStart: function (e, srcNode) {
      if (!srcNode) return;
      g1.pendingSrc = srcNode;
      g1.pointerClient = { x: e.clientX, y: e.clientY };
      this._startTimer();
      this.onConnectMove(e, srcNode);
    },

    // Вызывается из app.js на mousemove при активной связи из порта.
    onConnectMove: function (e, srcNode) {
      if (!srcNode) { this.reset(); return; }
      if (e && typeof e.clientX === "number") {
        g1.pointerClient = { x: e.clientX, y: e.clientY };
      }
      const scope = (window.schemeScopeOfNodeObj ? window.schemeScopeOfNodeObj(srcNode) : null) || { frame: null, data: window.ws() };
      const spos = pointerInScope(e, scope);
      g1.spos = spos;
      const b = nodeBox(srcNode);
      const cancelInflate = 30;
      const inZone = spos.x >= b.x - cancelInflate && spos.x <= b.x + b.w + cancelInflate &&
                     spos.y >= b.y - cancelInflate && spos.y <= b.y + b.h + cancelInflate;

      const now = performance.now();

      if (!inZone) {
        // вне блока жест может оставаться активным (пиктограммы уже показаны)
        if (!g1.active) { g1.dwellStart = 0; g1.dwellPos = null; }
      } else if (!g1.active) {
        if (!g1.dwellPos || Math.hypot(spos.x - g1.dwellPos.x, spos.y - g1.dwellPos.y) > TUNING.dwellMoveTol) {
          g1.dwellPos = { x: spos.x, y: spos.y };
          g1.dwellStart = now;
        } else if (now - g1.dwellStart >= TUNING.dwellMs) {
          g1.active = true;
          g1.srcNode = srcNode;
          g1.scope = scope;
          g1.pattern = null;
          g1.points = [];
        }
      }

      if (g1.active) {
        // Пиктограммы под родителем (считаем каждый раз — позиция могла меняться)
        g1.pictRects = computePictRects(scope, srcNode);
        // Наведение на пиктограмму (в координатах указателя scheme)
        const hovered = hitPict(spos, scope, srcNode);
        if (hovered) {
          if (g1.pictHover !== hovered) {
            g1.pictHover = hovered;
            g1.pictHoverSince = now;
          } else if (now - g1.pictHoverSince >= TUNING.pictDwellMs && g1.pattern !== hovered) {
            g1.pattern = hovered;
            g1.points = computeAnchorPoints(scope, srcNode, hovered);
          }
        } else {
          g1.pictHover = null;
          // Точки остаются липкими: исчезают только при выборе другой
          // пиктограммы или отпускании кнопки.
        }
        renderOverlay();
      }
    },

    // Вызывается из app.js на mouseup при активной связи. Возвращает true,
    // если отпускание обработано жестом (создан блок на точке привязки).
    onConnectUp: function (e, srcNode) {
      if (!g1.active || !srcNode) { this.reset(); return false; }
      const scope = g1.scope || (window.schemeScopeOfNodeObj ? window.schemeScopeOfNodeObj(srcNode) : null) || { frame: null, data: window.ws() };
      const spos = pointerInScope(e, scope);
      const hit = nearestPoint(g1.points, spos.x, spos.y, TUNING.anchorGrabR);
      if (hit) {
        createBoundNode(scope, srcNode, hit);
        this.reset();
        return true;
      }
      this.reset();
      return false;
    },
  };

  function computePictRects(scope, parent) {
    const b = nodeBox(parent);
    const cy = b.y + b.h + 18;
    const xs = [b.cx - 34, b.cx, b.cx + 34];
    return xs.map((x, i) => ({
      cx: x, cy: cy,
      x: x - 13, y: cy - 13, w: 26, h: 26,
      pattern: ["row", "stack", "radial"][i],
    }));
  }

  function hitPict(spos, scope, parent) {
    const rects = computePictRects(scope, parent);
    for (const r of rects) {
      if (spos.x >= r.x - 4 && spos.x <= r.x + r.w + 4 && spos.y >= r.y - 4 && spos.y <= r.y + r.h + 4) {
        return r.pattern;
      }
    }
    return null;
  }

  function computeAnchorPoints(scope, parent, pattern) {
    // Точки привязки для выбранной пиктограммы: существующие группы — все
    // позиции вставки (0..n), отсутствующие модификаторы — первый слот.
    // v0.5.15: точка запоминает pattern — жест 3 (привязка существующего
    // блока) обрабатывает отпускание без активного жеста 1.
    const points = [];
    const pb = nodeBox(parent);
    const newBox = { w: NODE_W_G, h: NODE_H_G };
    const groups = scopeGroups(scope);

    if (pattern === "stack") {
      STACK_MODS.forEach((mod) => {
        const g = groups.find((x) => x.parent === parent.id && x.pattern === "stack" && x.modifier === mod);
        if (g) {
          for (let s = 0; s <= g.members.length; s++) {
            const slots = slotsWithGroup(scope, g, newBox, s);
            if (slots[s]) {
              points.push({ x: slots[s].x, y: slots[s].y, modifier: mod, groupId: g.id, slot: s, label: String(s) });
            }
          }
        } else {
          const fake = { parent: parent.id, pattern: "stack", modifier: mod, offset: { dx: 0, dy: 0 }, members: [] };
          const slots = slotsWithGroup(scope, fake, newBox, 0);
          if (slots[0]) {
            points.push({ x: slots[0].x, y: slots[0].y, modifier: mod, groupId: null, slot: 0, label: "" });
          }
        }
      });
    } else if (pattern === "row") {
      // v0.5.14: только above/below (справа/слева линии накладываются)
      ROW_GESTURE_MODS.forEach((mod) => {
        const g = groups.find((x) => x.parent === parent.id && x.pattern === "row" && x.modifier === mod);
        if (g) {
          for (let s = 0; s <= g.members.length; s++) {
            const slots = slotsWithGroup(scope, g, newBox, s);
            if (slots[s]) {
              points.push({ x: slots[s].x, y: slots[s].y, modifier: mod, groupId: g.id, slot: s, label: String(s) });
            }
          }
        } else {
          const fake = { parent: parent.id, pattern: "row", modifier: mod, offset: { dx: 0, dy: 0 }, members: [] };
          const slots = slotsWithGroup(scope, fake, newBox, 0);
          if (slots[0]) {
            points.push({ x: slots[0].x, y: slots[0].y, modifier: mod, groupId: null, slot: 0, label: "" });
          }
        }
      });
    } else if (pattern === "radial") {
      const radialGroups = groups.filter((x) => x.parent === parent.id && x.pattern === "radial");
      radialGroups.forEach((g) => {
        for (let s = 0; s <= g.members.length; s++) {
          const slots = slotsWithGroup(scope, g, newBox, s);
          if (slots[s]) {
            points.push({ x: slots[s].x, y: slots[s].y, modifier: g.modifier, groupId: g.id, slot: s, label: String(s) });
          }
        }
      });
      // Гипотетические: полный круг (верхняя точка) и дуга в свободном секторе.
      const fakeCircle = { parent: parent.id, pattern: "radial", modifier: "circle", offset: { dx: 0, dy: 0 }, radius: defaultRadialRadius(pb, [newBox]), arcFrom: -90, arcTo: 270, members: [] };
      const s1 = slotsWithGroup(scope, fakeCircle, newBox, 0);
      if (s1[0]) points.push({ x: s1[0].x, y: s1[0].y, modifier: "auto", groupId: null, slot: 0, label: "", radialPrefer: "circle" });
      const geo = planRadial(scope, parent, [ ], "arc");
      const fakeArc = { parent: parent.id, pattern: "radial", modifier: "arc", offset: { dx: 0, dy: 0 }, radius: geo.radius, arcFrom: geo.arcFrom, arcTo: geo.arcTo, members: [] };
      const s2 = slotsWithGroup(scope, fakeArc, newBox, 0);
      if (s2[0]) points.push({ x: s2[0].x, y: s2[0].y, modifier: "auto", groupId: null, slot: 0, label: "", radialPrefer: "arc" });
    }

    // Переводим в абсолютные координаты для отрисовки.
    points.forEach((p) => {
      p.pattern = pattern;
      const a = toAbsolute(scope, p.x, p.y);
      p.ax = a.x; p.ay = a.y;
    });
    return points;
  }

  function bindNodeToGroupPoint(scope, srcNode, point, node, pattern) {
    // Привязка созданного блока к выбранной позиции группы (v0.5.14:
    // вызывается после создания блока через окно настроек или напрямую).
    // pattern передаётся ЗАРАНЕЕ: к моменту клика «Создать» в окне жест
    // уже сброшен и g1.pattern === null.
    const data = scope.data;
    void data;
    // Привязка в существующую группу (позиция slot) или новая группа.
    let group = point.groupId
      ? scopeGroups(scope).find((g) => g.id === point.groupId)
      : null;
    if (group) {
      group.members.splice(clamp(point.slot, 0, group.members.length), 0, { id: node.id, tweak: { dx: 0, dy: 0 } });
      // v0.5.15: радиусная группа пересобирает геометрию под новое число
      // членов (дуга расширяется в свободном секторе, радиус — по хордам).
      if (group.pattern === "radial") refitRadialGroup(scope, group);
      applySlotsToNodes(scope, group);
      // v0.5.14: раздвижение критичных сближений (родитель неприкосновенен)
      resolveCollisions(scope, { immovableIds: [group.parent] });
    } else {
      placeNodes({
        scope: scope,
        parent: srcNode.id,
        pattern: pattern,
        modifier: point.modifier === "auto" ? "auto" : point.modifier,
        nodeIds: [node.id],
        slot: 0,
        radialPrefer: point.radialPrefer,
      });
    }
    if (window.markUnsaved) window.markUnsaved();
    if (window.renderGraph) window.renderGraph();
  }

  function createBoundNode(scope, srcNode, point) {
    // v0.5.14: при постановке блока в визуальную группу открывается окно
    // настроек нового блока — то же, что при обычном создании (имя, форма,
    // цвет, задачи, аргументы, Гант). Привязка выполняется в колбэке
    // onCreated после фактического создания блока.
    const pattern = g1.pattern; // фиксируем ДО сброса жеста (окно открывается асинхронно)
    if (window.showNewNodeModal) {
      window.showNewNodeModal(point.x, point.y, {
        sourceId: srcNode.id,
        scopeFrame: scope.frame || null,
        onCreated: (node) => bindNodeToGroupPoint(scope, srcNode, point, node, pattern),
      });
      return null;
    }
    // Резервный путь (без окна настроек): блок создаётся сразу.
    const data = scope.data;
    let idgen;
    if (window.nextScopedSchemeId) {
      idgen = window.nextScopedSchemeId(data, "n");
    } else {
      data.nextId = (data.nextId || 1);
      idgen = "n" + data.nextId;
      data.nextId++;
    }
    const node = window.createDefaultNode("rect", point.x, point.y, true);
    node.id = idgen;
    data.nodes.push(node);
    // Связь от исходного блока (жест идёт из порта).
    if (window.addEdge) {
      window.addEdge(srcNode.id, node.id, srcNode, node);
    }
    bindNodeToGroupPoint(scope, srcNode, point, node, pattern);
    // Переименование нового блока сразу после создания.
    if (window.startInlineEditNode) window.startInlineEditNode(node.id, node);
    return node;
  }

  // ==================== ЖЕСТ 2: СМЕНА МОДИФИКАТОРА ====================
  // Выделен привязанный блок (или несколько через Ctrl) — под родителем
  // появляется пиктограмма типа привязки. Клик по ней зажигает точки других
  // модификаторов. Перетаскивание выделенного блока на точку переносит все
  // выделенные блоки этой группы в новую группу с тем модификатором.

  function updateGesture2FromSelection() {
    const sel = getSelection();
    const key = sel.join(",");
    if (key !== g2.lastSelectionKey) {
      // v0.5.14: reset идёт ПЕРЕД записью ключа — reset стирает
      // lastSelectionKey, из-за чего пустое выделение (ключ "") совпадало
      // с затёртым значением и g2 оставался активным навсегда (значок
      // группы не пропадал до клика по блоку без группы).
      g2.reset();
      g2.lastSelectionKey = key;
    } else if (g2.active && !scopeGroups(g2.scope).includes(g2.srcGroup)) {
      // группа распалась (смена модификатора, undo, удаление) — сброс,
      // ключ выделения сохраняем, чтобы не зациклить пересканирование
      g2.reset();
      g2.lastSelectionKey = key;
    }
    if (!g2.active && sel.length) {
      // v0.5.14: пересканируем выделение при каждой отрисовке, пока значок
      // не показан: состав привязок мог измениться без смены выделения
      // (блок привязан ПОСЛЕ создания через окно настроек — selectSingleNode
      // отрисовывает раньше, чем создаётся группа).
      for (const id of sel) {
        const node = window.getNodeById ? window.getNodeById(id) : null;
        if (!node) continue;
        const scope = (window.schemeScopeOfNodeObj ? window.schemeScopeOfNodeObj(node) : null) || { frame: null, data: window.ws() };
        const found = findGroupOf(scope, id);
        if (found && found.group.parent) {
          g2.active = true;
          g2.srcGroup = found.group;
          g2.srcModifier = found.group.modifier;
          g2.pattern = found.group.pattern;
          g2.parent = scopeNodeById(scope, found.group.parent);
          g2.scope = scope;
          g2.selIds = sel;
          break;
        }
      }
    }
  }

  function computeGesture2Points() {
    // Точки для всех модификаторов, КРОМЕ текущего. Существующие группы с
    // тем же паттерном показывают позицию добавления в конец; отсутствующие
    // — первый слот гипотетической группы.
    const points = [];
    if (!g2.active || !g2.parent) return points;
    const pb = nodeBox(g2.parent);
    const count = getSelection().filter((id) => {
      const f = findGroupOf(g2.scope, id);
      return f && f.group === g2.srcGroup;
    }).length || 1;
    const fakeBoxes = [];
    for (let i = 0; i < count; i++) fakeBoxes.push({ w: NODE_W_G, h: NODE_H_G });

    const mods = g2.pattern === "stack" ? STACK_MODS : g2.pattern === "row" ? ROW_GESTURE_MODS : ["circle", "arc"];
    mods.forEach((mod) => {
      if (mod === g2.srcModifier) return;
      if (g2.pattern === "radial") {
        const geo = mod === "circle"
          ? { radius: defaultRadialRadius(pb, fakeBoxes), arcFrom: -90, arcTo: 270 }
          : planRadial(g2.scope, g2.parent, [], "arc");
        const fake = { parent: g2.parent.id, pattern: "radial", modifier: mod, offset: { dx: 0, dy: 0 }, radius: geo.radius, arcFrom: geo.arcFrom, arcTo: geo.arcTo, members: [] };
        const slots = slotsWithGroup(g2.scope, fake, fakeBoxes[0], 0);
        if (slots[0]) points.push({ x: slots[0].x, y: slots[0].y, modifier: mod, label: "" });
        return;
      }
      const fake = { parent: g2.parent.id, pattern: g2.pattern, modifier: mod, offset: { dx: 0, dy: 0 }, members: [] };
      const slots = slotsWithGroup(g2.scope, fake, fakeBoxes[0], 0);
      if (slots[0]) points.push({ x: slots[0].x, y: slots[0].y, modifier: mod, label: "" });
    });
    points.forEach((p) => {
      const a = toAbsolute(g2.scope, p.x, p.y);
      p.ax = a.x; p.ay = a.y;
    });
    return points;
  }

  // ==================== ЖЕСТ 3: ПРИВЯЗКА СУЩЕСТВУЮЩЕГО БЛОКА (v0.5.15) ====
  // Дочерний блок тащат мышкой на будущий материнский: после удержания под
  // материнским появляются ТЕ ЖЕ пиктограммы паттернов, что и при создании
  // блоков; наведение на пиктограмму зажигает точки привязки; отпускание
  // на точке привязывает блок (и выделенные вместе с ним) в выбранную
  // позицию группы — без создания нового блока.

  const g3 = {
    active: false,
    srcNode: null,
    scope: null,
    mother: null,        // блок, на который навели тащимый
    pattern: null,       // выбранная пиктограмма ("stack"|"row"|"radial")
    points: [],
    pictHover: null,
    pictHoverSince: 0,
    dwellStart: 0,
    dwellPos: null,
    spos: null,
    _timer: null,

    reset: function () {
      const wasActive = this.active;
      this._stopTimer();
      this.active = false;
      this.srcNode = null; this.scope = null; this.mother = null;
      this.pattern = null; this.points = []; this.pictHover = null;
      this.pictHoverSince = 0; this.dwellStart = 0; this.dwellPos = null;
      this.spos = null;
      if (wasActive) renderOverlay(); // вернуть значки групп/отладку
    },

    // Таймер удержания: пиктограммы появляются и без движения мыши
    // (тащимый блок просто держат над материнским).
    _startTimer: function () {
      if (this._timer) return;
      this._timer = setInterval(() => {
        if (!g3.srcNode) { this._stopTimer(); return; }
        this._evaluate();
      }, Math.max(50, TUNING.dwellTickMs || 100));
    },

    _stopTimer: function () {
      if (this._timer) { clearInterval(this._timer); this._timer = null; }
    },

    // Вызывается из app.js на mousemove при перетаскивании блока.
    onDragMove: function (node) {
      if (!node || !isPatternNode(node)) return;
      if (!g3.srcNode || g3.srcNode.id !== node.id) {
        g3.srcNode = node;
        g3.scope = (window.schemeScopeOfNodeObj ? window.schemeScopeOfNodeObj(node) : null) || { frame: null, data: window.ws() };
        g3.active = false; g3.mother = null; g3.pattern = null; g3.points = [];
        g3.pictHover = null; g3.pictHoverSince = 0;
        g3.dwellStart = 0; g3.dwellPos = null; g3.spos = null;
        this._startTimer();
      }
      this._evaluate();
    },

    _evaluate: function () {
      if (!g3.srcNode || !g3.scope) return;
      const scope = g3.scope;
      const spos = pointerScopePos(scope);
      if (!spos) return;
      g3.spos = spos;
      const now = performance.now();

      if (!g3.active) {
        // Материнский: блок под курсором — не тащимый и не из выделения.
        const sel = getSelection();
        const mother = nodeUnderPointer(scope, spos, (n) =>
          n.id !== g3.srcNode.id && sel.indexOf(n.id) < 0);
        if (!mother) {
          g3.dwellStart = 0; g3.dwellPos = null; g3.mother = null;
        } else {
          const b = nodeBox(mother);
          const inZone = spos.x >= b.x - 30 && spos.x <= b.x + b.w + 30 &&
                         spos.y >= b.y - 30 && spos.y <= b.y + b.h + 30;
          if (!inZone) {
            g3.dwellStart = 0; g3.dwellPos = null; g3.mother = null;
          } else if (!g3.dwellPos || Math.hypot(spos.x - g3.dwellPos.x, spos.y - g3.dwellPos.y) > TUNING.dwellMoveTol) {
            g3.dwellPos = { x: spos.x, y: spos.y };
            g3.dwellStart = now;
            g3.mother = mother;
          } else if (g3.mother === mother && now - g3.dwellStart >= TUNING.dwellMs) {
            g3.active = true;
            g3.pattern = null;
            g3.points = [];
            g3.pictHover = null;
          }
        }
      }

      if (g3.active && g3.mother) {
        // Пиктограммы под материнским + наведение; точки липкие, как в жесте 1.
        const hovered = hitPict(spos, scope, g3.mother);
        if (hovered) {
          if (g3.pictHover !== hovered) {
            g3.pictHover = hovered;
            g3.pictHoverSince = now;
          } else if (now - g3.pictHoverSince >= TUNING.pictDwellMs && g3.pattern !== hovered) {
            g3.pattern = hovered;
            g3.points = computeAnchorPoints(scope, g3.mother, hovered);
          }
        } else {
          g3.pictHover = null;
        }
      }
      renderOverlay();
    },

    // Вызывается из app.js на mouseup при перетаскивании (до tweak/
    // отсоединения члена группы). Возвращает true, если отпускание
    // обработано жестом — блок привязан к группе.
    onDragUp: function (node) {
      if (!g3.active || !g3.srcNode || (node && g3.srcNode.id !== node.id)) {
        this.reset();
        return false;
      }
      const scope = g3.scope;
      const mother = g3.mother;
      const srcNode = g3.srcNode;
      const spos = g3.spos || pointerScopePos(scope);
      const hit = (g3.pattern && spos)
        ? nearestPoint(g3.points, spos.x, spos.y, TUNING.anchorGrabR)
        : null;
      this.reset();
      if (!hit || !mother || !scope) return false;
      bindExistingNodesToPoint(scope, mother, hit, srcNode);
      return true;
    },
  };

  // Блок scheme-координат под курсором (верхний по порядку отрисовки).
  function nodeUnderPointer(scope, spos, filter) {
    let found = null;
    scopeNodes(scope).forEach((n) => {
      if (!isPatternNode(n)) return;
      if (filter && !filter(n)) return;
      const b = nodeBox(n);
      const inflate = 6;
      if (spos.x >= b.x - inflate && spos.x <= b.x + b.w + inflate &&
          spos.y >= b.y - inflate && spos.y <= b.y + b.h + inflate) {
        found = n;
      }
    });
    return found;
  }

  function bindExistingNodesToPoint(scope, mother, point, draggedNode) {
    // v0.5.15: привязка СУЩЕСТВУЮЩИХ блоков к позиции группы (жест 3).
    // Тащимый блок встаёт в выбранную позицию; при мультивыделении остальные
    // выделенные блоки этой же схемы встают следом по порядку.
    const sel = getSelection();
    const ids = [draggedNode.id];
    if (sel.length > 1 && sel.indexOf(draggedNode.id) >= 0) {
      sel.forEach((id) => {
        if (id === draggedNode.id) return;
        const n = scopeNodeById(scope, id);
        if (n && isPatternNode(n)) ids.push(id);
      });
    }
    const nodes = ids
      .map((id) => scopeNodeById(scope, id))
      .filter(Boolean)
      .filter(isPatternNode);
    if (!nodes.length) return;

    nodes.forEach((n) => detachFromGroup(scope, n.id));

    const group = point.groupId
      ? scopeGroups(scope).find((g) => g.id === point.groupId)
      : null;
    if (group) {
      nodes.forEach((n, i) => {
        group.members.splice(clamp(point.slot + i, 0, group.members.length), 0, { id: n.id, tweak: { dx: 0, dy: 0 } });
      });
      if (group.pattern === "radial") refitRadialGroup(scope, group);
      applySlotsToNodes(scope, group);
      resolveCollisions(scope, { immovableIds: [group.parent] });
    } else {
      placeNodes({
        scope: scope,
        parent: mother.id,
        pattern: point.pattern || "stack",
        modifier: point.modifier === "auto" ? "auto" : point.modifier,
        nodeIds: nodes.map((n) => n.id),
        slot: 0,
        radialPrefer: point.radialPrefer,
      });
    }
    if (window.markUnsaved) window.markUnsaved();
    if (window.showToast) {
      window.showToast(nodes.length > 1
        ? "Привязано блоков: " + nodes.length
        : "Блок привязан к группе");
    }
    if (window.renderGraph) window.renderGraph();
  }

  // ==================== ОТРИСОВКА ОВЕРЛЕЯ ====================

  let overlayLayer = null;

  function getLayer() {
    if (!overlayLayer) {
      overlayLayer = document.getElementById("layout-layer");
    }
    return overlayLayer;
  }

  function hideOverlay() {
    const l = getLayer();
    if (l) l.innerHTML = "";
  }

  const SVGNS = "http://www.w3.org/2000/svg";

  function el(tag, attrs) {
    const e = document.createElementNS(SVGNS, tag);
    if (attrs) {
      Object.keys(attrs).forEach((k) => e.setAttribute(k, attrs[k]));
    }
    return e;
  }

  // Пиктограммы: 3 типа привязки под родительским блоком.
  function drawPictogram(g, rect, pattern, hovered, onClick) {
    const grp = el("g", {
      "class": "vp-lay-pict" + (hovered ? " vp-lay-pict-hover" : ""),
      "transform": "translate(" + rect.cx + "," + rect.cy + ")",
      "data-vp-pict": pattern,
    });
    const r = el("rect", { x: -13, y: -13, width: 26, height: 26, rx: 6, "class": "vp-lay-pict-bg" });
    grp.appendChild(r);
    if (pattern === "stack") {
      // три маленьких блока вертикально
      for (let i = -1; i <= 1; i++) {
        grp.appendChild(el("rect", { x: -6, y: i * 8 - 3, width: 12, height: 6, rx: 1.5, "class": "vp-lay-pict-fg" }));
      }
    } else if (pattern === "row") {
      // v0.5.15: ряд — ТРИ ГОРИЗОНТАЛЬНЫЕ линии (раньше были вертикальные,
      // что путалось со стопкой)
      for (let i = -1; i <= 1; i++) {
        grp.appendChild(el("rect", { x: -6, y: i * 8 - 3, width: 12, height: 6, rx: 1.5, "class": "vp-lay-pict-fg" }));
      }
    } else {
      // радиусная: центр + 6 точек по окружности
      grp.appendChild(el("rect", { x: -3, y: -3, width: 6, height: 6, rx: 1.5, "class": "vp-lay-pict-fg" }));
      for (let i = 0; i < 6; i++) {
        const a = (i * 60) * Math.PI / 180;
        grp.appendChild(el("circle", { cx: 10 * Math.cos(a), cy: 10 * Math.sin(a), r: 2.2, "class": "vp-lay-pict-dot" }));
      }
    }
    if (onClick) {
      grp.style.cursor = "pointer";
      grp.setAttribute("title", pattern === "stack"
        ? "Стопка: клик — настройки расположения, Ctrl+клик — сменить модификатор"
        : pattern === "row"
          ? "Ряд: клик — настройки расположения, Ctrl+клик — сменить модификатор"
          : "Радиус: клик — настройки расположения, Ctrl+клик — сменить тип");
      // v0.5.14: в обработчик передаётся событие — Ctrl+клик по значку
      // группы сразу меняет модификатор выделенных блоков.
      grp.addEventListener("click", (e) => { e.stopPropagation(); onClick(e); });
    }
    g.appendChild(grp);
  }

  function drawAnchorPoint(g, p, hovered, onClick) {
    // v0.5.15: точки СУЩЕСТВУЮЩИХ групп (вставка в уже привязанные члены)
    // рисуются другим цветом — видно, куда попадёшь в готовую группу, а
    // куда в гипотетическую.
    const existing = p.groupId != null;
    const grp = el("g", {
      "class": "vp-lay-point" + (existing ? " vp-lay-point-existing" : "") + (hovered ? " vp-lay-point-hover" : "") + (onClick ? " vp-lay-point-clickable" : ""),
      "transform": "translate(" + p.ax + "," + p.ay + ")",
    });
    grp.appendChild(el("circle", { r: 9, "class": "vp-lay-point-glow" }));
    grp.appendChild(el("circle", { r: 4.5, "class": "vp-lay-point-core" }));
    if (p.label) {
      const t = el("text", { x: 0, y: -13, "text-anchor": "middle", "class": "vp-lay-point-label" });
      t.textContent = p.label;
      grp.appendChild(t);
    }
    if (onClick) {
      grp.style.cursor = "pointer";
      // v0.5.14: клик по точке смены модификатора переносит выделенные
      // блоки в новую группу с этим модификатором (раньше клик ничего
      // не делал — точки были чисто визуальными).
      grp.addEventListener("click", (e) => { e.stopPropagation(); onClick(e); });
    }
    g.appendChild(grp);
    return grp;
  }

  function drawGesture1(layer) {
    // Визуализация жеста 1 (уже в абсолютных координатах).
    if (!g1.active || !g1.srcNode) return;
    const scope = g1.scope;
    const rects = computePictRects(scope, g1.srcNode);
    rects.forEach((r) => {
      const a = toAbsolute(scope, r.cx, r.cy);
      drawPictogram(layer, { cx: a.x, cy: a.y, x: a.x - 13, y: a.y - 13, w: 26, h: 26, pattern: r.pattern }, r.pattern, g1.pictHover === r.pattern, null);
    });
    if (g1.pattern) {
      // v0.5.14: точка под курсором (в радиусе захвата) подсвечивается —
      // визуальное подтверждение попадания в точку привязки.
      const hp = g1.spos
        ? nearestPoint(g1.points, g1.spos.x, g1.spos.y, TUNING.anchorGrabR)
        : null;
      g1.points.forEach((p) => drawAnchorPoint(layer, p, hp === p));
    }
  }

  // ==================== ДЕЙСТВИЯ ЖЕСТА 2 (v0.5.14) ====================

  function gesture2SelectionIds() {
    // Выделенные блоки, принадлежащие группе жеста 2 (или — при
    // рассинхронизации выделения — состав выделения на момент активации).
    if (!g2.active || !g2.srcGroup) return [];
    const sel = getSelection();
    let ids = sel.filter((id) => {
      const f = findGroupOf(g2.scope, id);
      return f && f.group === g2.srcGroup;
    });
    if (!ids.length && Array.isArray(g2.selIds)) {
      ids = g2.selIds.filter((id) => {
        const f = findGroupOf(g2.scope, id);
        return f && f.group === g2.srcGroup;
      });
    }
    return ids;
  }

  function applyGesture2Modifier(mod) {
    // Клик по точке: переносит все выделенные блоки группы в новую группу
    // с выбранным модификатором (тот же механизм, что и перетаскивание
    // блока на точку).
    if (!g2.active || !g2.srcGroup) return;
    const ids = gesture2SelectionIds();
    if (!ids.length) return;
    const res = setModifier(g2.scope, ids, mod);
    if (res.ok) {
      if (window.markUnsaved) window.markUnsaved();
      // Группа пересоздана — принудительно переинициализируем g2 при
      // следующей отрисовке (значок остаётся видимым над новым составом).
      g2.lastSelectionKey = "\u0000stale";
      const labels = g2.pattern === "stack" ? STACK_MOD_LABELS
        : g2.pattern === "row" ? ROW_MOD_LABELS
        : { circle: "равномерно по кругу", arc: "дугой в свободном секторе" };
      if (window.showToast) window.showToast("Привязка изменена: " + (labels[mod] || mod));
      if (window.renderGraph) window.renderGraph();
      else renderOverlay();
    }
  }

  function cycleGesture2Modifier() {
    // Ctrl+клик по значку группы: немедленная смена модификатора на
    // следующий доступный (стопка — 6 модификаторов, ряд — над/под,
    // радиус — круг/дуга).
    if (!g2.active || !g2.srcGroup) return;
    const mods = g2.pattern === "stack" ? STACK_MODS : g2.pattern === "row" ? ROW_GESTURE_MODS : ["circle", "arc"];
    const i = mods.indexOf(g2.srcModifier);
    const next = mods[((i < 0 ? -1 : i) + 1) % mods.length];
    applyGesture2Modifier(next);
  }

  function drawGesture3(layer) {
    // Визуализация жеста 3 — те же пиктограммы/точки, что в жесте 1,
    // но над МАТЕРИНСКИМ блоком, на который навели тащимый (уже
    // в абсолютных координатах).
    if (!g3.active || !g3.srcNode || !g3.mother) return;
    const scope = g3.scope;
    const rects = computePictRects(scope, g3.mother);
    rects.forEach((r) => {
      const a = toAbsolute(scope, r.cx, r.cy);
      drawPictogram(layer, { cx: a.x, cy: a.y, x: a.x - 13, y: a.y - 13, w: 26, h: 26, pattern: r.pattern }, r.pattern, g3.pictHover === r.pattern, null);
    });
    if (g3.pattern) {
      // Точка под курсором подсвечивается — подтверждение попадания.
      const hp = g3.spos
        ? nearestPoint(g3.points, g3.spos.x, g3.spos.y, TUNING.anchorGrabR)
        : null;
      g3.points.forEach((p) => drawAnchorPoint(layer, p, hp === p));
    }
  }

  function renderOverlay() {
    // Главный вход от renderGraph (патч в app.js): рисует активные жесты
    // (создание блока, смена модификатора, привязка существующего блока)
    // и отладочную визуализацию. Все элементы — в едином слое layout-layer.
    // v0.5.15: страховка жеста 3 — если перетаскивание в app.js завершилось
    // мимо хука (отчуждение, отмена), гасим пиктограммы.
    if (g3.active) {
      let dragAlive = true;
      try {
        if (typeof draggingNode !== "undefined" && !draggingNode) dragAlive = false;
      } catch (err) { /* переменная недоступна — считаем живым */ }
      if (!dragAlive) g3.reset();
    }
    const layer = getLayer();
    if (!layer) return;
    layer.innerHTML = "";

    if (g1.active) drawGesture1(layer);
    if (g3.active) drawGesture3(layer);
    if (debugShow.slots) renderDebugSlots(layer);

    updateGesture2FromSelection();
    // v0.5.16: панель настроек расположения группы — скрыть/обновить/перепозиционировать
    ensureTunePanel();
    if (!g2.active || !g2.parent) return;
    const a = toAbsolute(g2.scope, nodeBox(g2.parent).cx, nodeBox(g2.parent).y + nodeBox(g2.parent).h + 18);
    drawPictogram(layer, { cx: a.x, cy: a.y, x: a.x - 13, y: a.y - 13, w: 26, h: 26, pattern: g2.pattern }, g2.pattern, false, (e) => {
      if (e && (e.ctrlKey || e.metaKey)) {
        // v0.5.14: Ctrl+клик — сразу сменить модификатор выделенных блоков
        cycleGesture2Modifier();
        return;
      }
      // v0.5.16: клик по значку группы открывает панель настроек расположения
      // (индивидуальные параметры группы с «хваталками»). Точки смены
      // модификатора доступны кнопкой «точки» в панели.
      toggleTunePanel();
      renderOverlay();
    });
    if (g2.pointsShown) {
      g2.points = computeGesture2Points();
      // v0.5.14: подсветка точки под курсором + клик по точке применяет
      // модификатор к выделенным блокам группы.
      const sp = pointerScopePos(g2.scope);
      const hp = sp ? nearestPoint(g2.points, sp.x, sp.y, TUNING.anchorGrabR * 1.6) : null;
      g2.points.forEach((p) => drawAnchorPoint(layer, p, hp === p, () => applyGesture2Modifier(p.modifier)));
    }
  }

  // ==================== v0.5.16: ПАНЕЛЬ НАСТРОЕК РАСПОЛОЖЕНИЯ ГРУППЫ =====
  // Клик по значку типа привязки под материнским блоком открывает панель с
  // «хваталками»: индивидуальные параметры ЭТОЙ группы (стопка — смещение
  // вбок, отступ первого блока, шаг; ряды — отступ ряда и шаг; радиус —
  // радиус и допустимый сектор). Регулировка дискретная (20 px / 10°),
  // раскладка пересчитывается на каждом шаге, остальные блоки подстраиваются
  // динамически. Последовательная подстройка ОДНОГО параметра — ОДИН
  // чекпойн (коалесинг через window.VPParamUndo в app.js): отмена возвращает
  // параметр к значению ДО начала всей подстройки, а не на один шаг.

  const TUNE_STEP_PX = 20;   // дискретный шаг линейных параметров (мировые px)
  const TUNE_STEP_DEG = 10;  // дискретный шаг углов сектора (градусы)

  const TUNE_PARAM_DEFS = {
    stack: [
      { key: "dx", label: "Смещение вбок", min: 40, max: 2000, step: TUNE_STEP_PX, unit: "px" },
      { key: "firstY", label: "Отступ 1-го блока", min: 20, max: 2000, step: TUNE_STEP_PX, unit: "px" },
      { key: "stepY", label: "Шаг между блоками", min: 40, max: 2000, step: TUNE_STEP_PX, unit: "px" },
    ],
    row: [
      { key: "dy", label: "Отступ ряда от блока", min: 20, max: 2000, step: TUNE_STEP_PX, unit: "px" },
      { key: "dx", label: "Отступ от родителя", min: 40, max: 2000, step: TUNE_STEP_PX, unit: "px" },
      { key: "stepX", label: "Шаг между блоками", min: 40, max: 2000, step: TUNE_STEP_PX, unit: "px" },
    ],
    radial: [
      { key: "radius", label: "Радиус", min: 30, max: 3000, step: TUNE_STEP_PX, unit: "px" },
      { key: "arcFrom", label: "Сектор от", min: -180, max: 180, step: TUNE_STEP_DEG, unit: "°" },
      { key: "arcTo", label: "Сектор до", min: -180, max: 360, step: TUNE_STEP_DEG, unit: "°" },
    ],
  };

  function tuneParamDef(pattern, key) {
    const defs = TUNE_PARAM_DEFS[pattern] || [];
    return defs.find((d) => d.key === key) || null;
  }

  // Действующее значение параметра (индивидуальное или стандартное).
  // Для не заданного радиуса возвращает null (режим «авто»).
  // ВАЖНО: Number(null) === 0, поэтому null проверяется явно (v0.5.16 —
  // иначе «авто» трактовался бы как радиус 0 / сектор 0°).
  function groupParamValue(group, key) {
    if (group.pattern === "radial") {
      if (key === "radius") return (group.radius != null && Number.isFinite(Number(group.radius))) ? Number(group.radius) : null;
      if (key === "arcFrom") return (group.arcFrom != null && Number.isFinite(Number(group.arcFrom))) ? Number(group.arcFrom) : -90;
      if (key === "arcTo") return (group.arcTo != null && Number.isFinite(Number(group.arcTo))) ? Number(group.arcTo) : 270;
      return null;
    }
    const p = group.params || {};
    const v = Number(p[key]);
    if (Number.isFinite(v)) return v;
    if (group.pattern === "stack") {
      if (key === "dx") return TUNING.stackDx;
      if (key === "firstY") return TUNING.firstY;
      if (key === "stepY") return TUNING.stepY;
    }
    if (group.pattern === "row") {
      if (key === "dy") return TUNING.rowDy;
      if (key === "dx") return TUNING.linearStepX;
      if (key === "stepX") return TUNING.rowStepX;
    }
    return null;
  }

  function radialAutoRadius(scope, group) {
    // Автоматический радиус (как его считает движок при group.radius = null).
    const parent = group.parent ? scopeNodeById(scope, group.parent) : null;
    const boxes = group.members.map((m) => {
      const n = scopeNodeById(scope, m.id);
      return n ? nodeBox(n) : null;
    }).filter(Boolean);
    return parent ? defaultRadialRadius(nodeBox(parent), boxes) : TUNING.radialMinR;
  }

  function radialMinRadiusFor(scope, group) {
    // Нижняя граница радиуса: родитель + самый крупный член + зазор.
    const parent = group.parent ? scopeNodeById(scope, group.parent) : null;
    let maxDiag = 0;
    group.members.forEach((m) => {
      const n = scopeNodeById(scope, m.id);
      if (n) maxDiag = Math.max(maxDiag, halfDiag(nodeBox(n)));
    });
    const base = parent ? halfDiag(nodeBox(parent)) + maxDiag + TUNING.radialGap : TUNING.radialMinR;
    return Math.max(TUNING.radialMinR, base);
  }

  function clampGroupParam(scope, group, key, v) {
    v = Math.round(v);
    if (group.pattern === "radial") {
      if (key === "radius") return clamp(v, Math.round(radialMinRadiusFor(scope, group)), 3000);
      if (key === "arcFrom") {
        const to = (group.arcTo != null && Number.isFinite(Number(group.arcTo))) ? Number(group.arcTo) : 270;
        return clamp(v, to - 360, to - 30);
      }
      if (key === "arcTo") {
        const from = (group.arcFrom != null && Number.isFinite(Number(group.arcFrom))) ? Number(group.arcFrom) : -90;
        return clamp(v, from + 30, from + 360);
      }
      return v;
    }
    const def = tuneParamDef(group.pattern, key);
    return def ? clamp(v, def.min, def.max) : v;
  }

  function setGroupParam(scope, group, key, value) {
    if (group.pattern === "radial") {
      if (key === "radius") {
        group.radius = value;
      } else if (key === "arcFrom") {
        group.arcFrom = value;
        // Второй конец сектора ещё не задан — фиксируем стандартный, чтобы
        // дуга считалась явно (а не «полный круг от новой точки»).
        if (!(group.arcTo != null && Number.isFinite(Number(group.arcTo)))) group.arcTo = 270;
      } else if (key === "arcTo") {
        group.arcTo = value;
        if (!(group.arcFrom != null && Number.isFinite(Number(group.arcFrom)))) group.arcFrom = -90;
      }
    } else {
      if (!group.params || typeof group.params !== "object") group.params = {};
      group.params[key] = value;
    }
    relayoutTunedGroup(scope, group);
  }

  function relayoutTunedGroup(scope, group) {
    // Переложить блоки группы по новым параметрам и динамически подстроить
    // ОСТАЛЬНЫЕ блоки: группа и её родитель неподвижны, чужие юниты
    // раздвигаются по оси минимальной пенетрации.
    applySlotsToNodes(scope, group);
    const immovable = [];
    if (group.parent) immovable.push(group.parent);
    group.members.forEach((m) => immovable.push(m.id));
    resolveCollisions(scope, { immovableIds: immovable });
  }

  // --- Состояние панели ---
  const tune = {
    active: false,
    groupId: null,
    group: null,
    scope: null,
    builtFor: null,
    el: null,
  };

  function tuneEl() {
    if (!tune.el) {
      const p = document.createElement("div");
      p.id = "vp-tune-panel";
      p.style.display = "none";
      // Клики внутри панели не должны попадать в канвас (иначе снимется
      // выделение и панель закроется сама).
      p.addEventListener("mousedown", (e) => e.stopPropagation());
      p.addEventListener("dblclick", (e) => e.stopPropagation());
      document.body.appendChild(p);
      tune.el = p;
    }
    return tune.el;
  }

  function worldToScreen(x, y) {
    const svg = document.getElementById("graph-svg");
    const rect = svg ? svg.getBoundingClientRect() : { left: 0, top: 0 };
    const w = (window.ws && window.ws()) || null;
    const gt = (w && w.graphTransform) || { x: 0, y: 0, scale: 1 };
    const scale = gt.scale || 1;
    return {
      x: rect.left + x * scale + gt.x,
      y: rect.top + y * scale + gt.y,
      scale: scale,
    };
  }

  function toggleTunePanel() {
    if (tune.active && g2.active && tune.group === g2.srcGroup) {
      closeTunePanel(true);
      return;
    }
    if (!g2.active || !g2.srcGroup || !g2.scope) return;
    tune.active = true;
    tune.group = g2.srcGroup;
    tune.groupId = String(g2.srcGroup.id);
    tune.scope = g2.scope;
    tune.builtFor = null; // содержимое соберёт ensureTunePanel
  }

  function closeTunePanel(flushPending) {
    if (!tune.active) return;
    tune.active = false;
    tune.group = null;
    tune.groupId = null;
    tune.scope = null;
    tune.builtFor = null;
    if (tune.el) tune.el.style.display = "none";
    // Панель закрыта — последовательная подстройка параметров завершена:
    // коммитим отложенный чекпойн (вся подстройка = одна операция).
    if (flushPending && window.VPParamUndo) window.VPParamUndo.flush();
  }

  function tuneGroupTitle(g) {
    if (g.pattern === "stack") return STACK_MOD_LABELS[g.modifier] || "Стопка";
    if (g.pattern === "row") return ROW_MOD_LABELS[g.modifier] || "Ряд";
    return "Радиусная группа";
  }

  function tuneModShortLabel(pattern, mod) {
    if (pattern === "stack") {
      return (STACK_MOD_LABELS[mod] || mod).replace("Стопка ", "");
    }
    if (pattern === "row") {
      if (mod === "above") return "над блоком";
      if (mod === "below") return "под блоком";
      if (mod === "right") return "линия вправо";
      if (mod === "left") return "линия влево";
      return mod;
    }
    return mod === "circle" ? "по кругу" : "дуга";
  }

  function tuneRowVisible(g, key) {
    if (g.pattern === "stack") {
      // У центрированной стопки «отступ 1-го блока» не применяется.
      if (key === "firstY") return g.modifier !== "right-center" && g.modifier !== "left-center";
      return true;
    }
    if (g.pattern === "row") {
      const vertical = g.modifier === "above" || g.modifier === "below";
      if (key === "dy") return vertical;   // отступ ряда над/под родителем
      if (key === "dx") return !vertical;  // отступ линейной привязки
      return true;
    }
    return true;
  }

  function tuneFormatValue(scope, g, key) {
    if (g.pattern === "radial" && key === "radius" && !(g.radius != null && Number.isFinite(Number(g.radius)))) {
      return "авто ≈" + Math.round(radialAutoRadius(scope, g)) + " px";
    }
    const v = groupParamValue(g, key);
    const def = tuneParamDef(g.pattern, key);
    return (v == null ? "—" : Math.round(v)) + (def && def.unit === "°" ? "°" : " px");
  }

  function attachTuneGrabber(row, scope, g, def) {
    const grab = row.querySelector(".vp-tune-grab");
    if (!grab) return;
    grab.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      e.preventDefault();
      // Один параметр = одна операция: открываем коалесированный чекпойн.
      if (window.VPParamUndo) window.VPParamUndo.begin(String(g.id) + ":" + def.key);
      const startX = e.clientX;
      const radiusIsAuto = (g.pattern === "radial" && def.key === "radius" && !(g.radius != null && Number.isFinite(Number(g.radius))));
      const startVal = radiusIsAuto
        ? Math.round(radialAutoRadius(scope, g) / def.step) * def.step // сетка от авто-значения
        : groupParamValue(g, def.key);
      let applied = startVal;
      grab.classList.add("vp-tune-grab-active");
      const onMove = (ev) => {
        const w = (window.ws && window.ws()) || null;
        const scale = (w && w.graphTransform && w.graphTransform.scale) || 1;
        const dWorld = (ev.clientX - startX) / scale;
        // Дискретность: значение меняется только шагами def.step (20 px / 10°).
        let v = startVal + Math.round(dWorld / def.step) * def.step;
        v = clampGroupParam(scope, g, def.key, v);
        if (v !== applied) {
          applied = v;
          setGroupParam(scope, g, def.key, v);
          // Шаг подстройки — НЕ отдельная операция: unsaved-флаг без чекпойна.
          if (window.vpLayoutFlagUnsaved) window.vpLayoutFlagUnsaved(scope);
          if (window.renderGraph) window.renderGraph(); // → renderOverlay → панель обновится
        }
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        grab.classList.remove("vp-tune-grab-active");
        if (window.VPParamUndo) window.VPParamUndo.end();
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  function buildTunePanelContent(p, scope, g) {
    p.innerHTML = "";

    // --- Заголовок: тип привязки + кнопки «точки» / «закрыть» ---
    const head = document.createElement("div");
    head.className = "vp-tune-head";
    const title = document.createElement("span");
    title.className = "vp-tune-title";
    title.textContent = tuneGroupTitle(g);
    head.appendChild(title);

    const ptsBtn = document.createElement("button");
    ptsBtn.className = "vp-tune-head-btn" + (g2.pointsShown ? " active" : "");
    ptsBtn.textContent = "точки";
    ptsBtn.title = "Показать/скрыть точки смены модификатора";
    ptsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      g2.pointsShown = !g2.pointsShown;
      g2.points = g2.pointsShown ? computeGesture2Points() : [];
      ptsBtn.classList.toggle("active", g2.pointsShown);
      renderOverlay();
    });
    head.appendChild(ptsBtn);

    const closeBtn = document.createElement("button");
    closeBtn.className = "vp-tune-head-btn";
    closeBtn.textContent = "✕";
    closeBtn.title = "Закрыть панель";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTunePanel(true);
      renderOverlay();
    });
    head.appendChild(closeBtn);
    p.appendChild(head);

    const hint = document.createElement("div");
    hint.className = "vp-tune-hint";
    hint.textContent = "Тяните хваталку ← → с шагом " + TUNE_STEP_PX + " px" +
      (g.pattern === "radial" ? " (углы — " + TUNE_STEP_DEG + "°)" : "") +
      ". Остальные блоки подстроятся автоматически.";
    p.appendChild(hint);

    // --- Модификаторы: клик переносит выделенные блоки в новую группу ---
    const modsWrap = document.createElement("div");
    modsWrap.className = "vp-tune-mods";
    const mods = g.pattern === "stack" ? STACK_MODS
      : g.pattern === "row" ? ROW_MODS
      : ["circle", "arc"];
    mods.forEach((mod) => {
      const chip = document.createElement("button");
      chip.className = "vp-tune-mod-chip" + (mod === g.modifier ? " active" : "");
      chip.textContent = tuneModShortLabel(g.pattern, mod);
      chip.title = "Сменить тип привязки: " + (STACK_MOD_LABELS[mod] || ROW_MOD_LABELS[mod] || mod);
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        if (mod === g.modifier) return;
        closeTunePanel(true); // смена модификатора — отдельная операция
        applyGesture2Modifier(mod);
      });
      modsWrap.appendChild(chip);
    });
    p.appendChild(modsWrap);

    // --- Строки параметров с «хваталками» ---
    const rows = document.createElement("div");
    rows.className = "vp-tune-rows";
    (TUNE_PARAM_DEFS[g.pattern] || []).forEach((def) => {
      const row = document.createElement("div");
      row.className = "vp-tune-row";
      row.setAttribute("data-key", def.key);
      const label = document.createElement("span");
      label.className = "vp-tune-label";
      label.textContent = def.label;
      const val = document.createElement("span");
      val.className = "vp-tune-val";
      const grab = document.createElement("span");
      grab.className = "vp-tune-grab";
      grab.textContent = "↔";
      grab.title = "Потяните влево/вправо — изменение с шагом " +
        def.step + (def.unit === "°" ? "°" : " px");
      row.appendChild(label);
      row.appendChild(val);
      row.appendChild(grab);
      attachTuneGrabber(row, scope, g, def);
      rows.appendChild(row);
    });
    p.appendChild(rows);

    // --- Сброс к стандартным значениям ---
    const reset = document.createElement("button");
    reset.className = "vp-tune-reset";
    reset.textContent = "Сбросить к стандартным";
    reset.title = "Вернуть параметры этой группы к значениям по умолчанию";
    reset.addEventListener("click", (e) => {
      e.stopPropagation();
      // Сброс — отдельная операция: коммитим возможную подстройку и
      // фиксируем собственный чекпойн «до сброса».
      if (window.VPParamUndo) window.VPParamUndo.begin(String(g.id) + ":reset");
      if (g.pattern === "radial") {
        g.radius = null;
        g.arcFrom = null;
        g.arcTo = null;
      } else {
        delete g.params;
      }
      relayoutTunedGroup(scope, g);
      if (window.vpLayoutFlagUnsaved) window.vpLayoutFlagUnsaved(scope);
      if (window.VPParamUndo) window.VPParamUndo.flush();
      if (window.showToast) window.showToast("Параметры группы сброшены к стандартным");
      if (window.renderGraph) window.renderGraph();
    });
    p.appendChild(reset);
  }

  function refreshTunePanelValues(p, scope, g) {
    p.querySelectorAll(".vp-tune-row").forEach((row) => {
      const key = row.getAttribute("data-key");
      if (!key) return;
      row.style.display = tuneRowVisible(g, key) ? "flex" : "none";
      const valEl = row.querySelector(".vp-tune-val");
      if (valEl) valEl.textContent = tuneFormatValue(scope, g, key);
    });
    const title = p.querySelector(".vp-tune-title");
    if (title) title.textContent = tuneGroupTitle(g);
  }

  function positionTunePanel(p, g) {
    const parent = g.parent ? scopeNodeById(tune.scope, g.parent) : null;
    if (!parent) return;
    const pb = nodeBox(parent);
    // Якорь — значок типа привязки под материнским блоком (та же точка,
    // что в renderOverlay: 18 px под нижней гранью).
    const a = toAbsolute(tune.scope, pb.cx, pb.y + pb.h + 18);
    const s = worldToScreen(a.x, a.y);
    p.style.visibility = "hidden";
    p.style.display = "block";
    const pw = p.offsetWidth || 250;
    const ph = p.offsetHeight || 220;
    let left = s.x + 28;
    if (left + pw > window.innerWidth - 8) left = s.x - 28 - pw;
    left = clamp(left, 8, Math.max(8, window.innerWidth - pw - 8));
    const top = clamp(s.y - 14, 8, Math.max(8, window.innerHeight - ph - 8));
    p.style.left = Math.round(left) + "px";
    p.style.top = Math.round(top) + "px";
    p.style.visibility = "visible";
  }

  function ensureTunePanel() {
    const p = tuneEl();
    if (!tune.active) { p.style.display = "none"; return; }
    const groups = scopeGroups(tune.scope);
    const g = groups.find((x) => String(x.id) === tune.groupId) || null;
    if (!g || !g.parent || !scopeNodeById(tune.scope, g.parent)) {
      // Группа исчезла (undo, удаление, роспуск) — закрываем панель;
      // flush коммитит подстройку, если другая операция ещё не сделала это.
      closeTunePanel(true);
      p.style.display = "none";
      return;
    }
    tune.group = g;
    if (tune.builtFor !== g) {
      buildTunePanelContent(p, tune.scope, g);
      tune.builtFor = g;
    }
    refreshTunePanelValues(p, tune.scope, g);
    positionTunePanel(p, g);
    p.style.display = "block";
  }

  // --- Отладочная визуализация ---

  const debugShow = { slots: false };

  function renderDebugSlots(layer) {
    const scope = { frame: null, data: window.ws() };
    scopeGroups(scope).forEach((g) => {
      groupSlots(scope, g).forEach((s) => {
        const a = toAbsolute(scope, s.x, s.y);
        layer.appendChild(el("circle", { cx: a.x, cy: a.y, r: 5, "class": "vp-lay-debug-slot" }));
        const t = el("text", { x: a.x + 7, y: a.y - 7, "class": "vp-lay-debug-text" });
        t.textContent = g.id + (g.parent ? "" : " (свободная)");
        layer.appendChild(t);
      });
      // линия родителя к первому члену
      if (g.parent) {
        const p = scopeNodeById(scope, g.parent);
        const first = scopeNodeById(scope, g.members[0] && g.members[0].id);
        if (p && first) {
          const pa = toAbsolute(scope, nodeBox(p).cx, nodeBox(p).cy);
          const fa = toAbsolute(scope, nodeBox(first).cx, nodeBox(first).cy);
          layer.appendChild(el("line", { x1: pa.x, y1: pa.y, x2: fa.x, y2: fa.y, "class": "vp-lay-debug-line" }));
        }
      }
    });
  }

  // ==================== ИНТЕГРАЦИЯ С app.js ====================
  // Хуки вызываются точечными вставками в app.js (см. v0.5.13/v0.5.14-патчи).

  window.VPLayout = {
    TUNING: TUNING,
    tuning: TUNING,
    saveTuning: saveTuning,
    resetTuning: resetTuning,
    STACK_MODS: STACK_MODS,
    ROW_MODS: ROW_MODS,
    ROW_GESTURE_MODS: ROW_GESTURE_MODS,
    STACK_MOD_LABELS: STACK_MOD_LABELS,
    ROW_MOD_LABELS: ROW_MOD_LABELS,
    normalizeGroupsData: normalizeGroupsData,
    scopeGroups: scopeGroups,
    findGroupOf: findGroupOf,
    groupsAnchoredAt: groupsAnchoredAt,
    groupSlots: groupSlots,
    applySlotsToNodes: applySlotsToNodes,
    placeNodes: placeNodes,
    freeNodes: freeNodes,
    setModifier: setModifier,
    resolveCollisions: resolveCollisions,
    recomputeAll: recomputeAll,
    onNodeDeleted: onNodeDeleted,
    drag: drag,
    dragBind: g3,
    gesture: gesture,
    renderOverlay: renderOverlay,
    debugShow: debugShow,
    openDebugMenu: openDebugMenu,
    // v0.5.16: панель настроек расположения группы (индивидуальные параметры)
    tuneGroup: {
      toggle: toggleTunePanel,
      close: function () { closeTunePanel(true); },
      paramValue: groupParamValue,
      paramDefs: TUNE_PARAM_DEFS,
    },
  };

  // ==================== ОТЛАДОЧНОЕ МЕНЮ ====================
  // Коэффициенты, стандартные шаги и минимальные расстояния настраиваются
  // здесь — для подбора оптимальных значений по ощущениям.

  function openDebugMenu() {
    const old = document.getElementById("vp-layout-debug-modal");
    if (old) { old.remove(); return; }

    const overlay = document.createElement("div");
    overlay.id = "vp-layout-debug-modal";
    // Стили самодостаточные: приложение не имеет общего класса .modal —
    // у каждой модалки свои ID-стили (json-editor, raw-response и т.д.).
    overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:3000";

    const modal = document.createElement("div");
    modal.style.cssText = "width:560px;max-height:86vh;overflow-y:auto;background:var(--modal-bg);color:var(--text-primary);border:1px solid var(--border-color);border-radius:10px;padding:16px 18px;box-shadow:var(--shadow)";

    const h3 = document.createElement("h3");
    h3.textContent = "Раскладка: отладочные параметры";
    h3.style.cssText = "margin:0 0 8px;font-size:15px";
    modal.appendChild(h3);

    const hint = document.createElement("div");
    hint.style.cssText = "font-size:11px;color:var(--text-secondary);margin-bottom:6px;line-height:1.45";
    hint.textContent = "Веса оптимизатора балансируют между «не трогать существующие блоки» и «симметрично разложить новые». Отсечка ходов ограничивает перебор: варианты, требующие заметно больше сдвигов, чем лучший, отбрасываются без расчёта. v0.5.15: параметры радиусного расположения применяются к существующим группам кнопкой «Пересчитать группы».";
    modal.appendChild(hint);

    const groups = [
      { title: "Стандартные шаги и расстояния", keys: [
        ["stackDx", "Отступ стопки от родителя (X)"],
        ["stepY", "Шаг стопки по вертикали"],
        ["firstY", "Смещение первого члена направленной стопки"],
        ["rowStepX", "Шаг ряда по горизонтали"],
        ["rowDy", "Отступ ряда над/под родителем"],
        ["linearStepX", "Отступ линейной привязки (ряд right/left)"],
        ["minGap", "Минимальный зазор между блоками"],
      ]},
      { title: "Радиусное расположение", keys: [
        ["radialMinR", "Минимальный радиус"],
        ["radialGap", "Зазор по хорде между соседями"],
        ["radialMaxSearch", "Предел поиска свободного сектора"],
      ]},
      { title: "Оптимизатор (баланс деструктивности)", keys: [
        ["wMove", "Вес смещения (за px за блок)"],
        ["wMovedCount", "Вес каждого сдвинутого блока"],
        ["wAsym", "Вес асимметрии новой группы (за px)"],
        ["wFlip", "Штраф за смену стороны"],
        ["cutoffMult", "Отсечка ходов: множитель"],
        ["cutoffBase", "Отсечка ходов: база"],
        ["maxCascade", "Предел цепочки сдвигов"],
        ["maxShiftSteps", "Предел шагов свободного сдвига"],
      ]},
      { title: "Жесты и привязка", keys: [
        ["dwellMs", "Задержка на блоке до пиктограмм (мс)"],
        ["pictDwellMs", "Задержка на пиктограмме до точек (мс)"],
        ["dwellTickMs", "Период таймера удержания (мс, v0.5.14)"],
        ["tweakRadius", "Радиус окрестности точки привязки"],
        ["anchorGrabR", "Радиус захвата точки курсором"],
      ]},
      { title: "Раздвижение пересечений (v0.5.14)", keys: [
        ["resolvePasses", "Проходов раздвижения после авторасстановки"],
      ]},
    ];

    const inputs = {};
    groups.forEach((sec) => {
      const secTitle = document.createElement("div");
      secTitle.style.cssText = "font-weight:600;margin:12px 0 6px;font-size:12px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.4px";
      secTitle.textContent = sec.title;
      modal.appendChild(secTitle);
      sec.keys.forEach(([key, label]) => {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:8px;margin:4px 0";
        const lab = document.createElement("label");
        lab.style.cssText = "flex:1;font-size:12px";
        lab.textContent = label;
        const inp = document.createElement("input");
        inp.type = "number";
        inp.step = "any";
        inp.value = TUNING[key];
        inp.style.cssText = "width:90px;font-size:12px;padding:3px 6px";
        inp.addEventListener("input", () => {
          const v = Number(inp.value);
          if (Number.isFinite(v)) {
            TUNING[key] = v;
            saveTuning();
            if (key === "dwellMs" || key === "pictDwellMs") return;
            // живой пересчёт не делаем — значения применяются к новым операциям
          }
        });
        inputs[key] = inp;
        row.appendChild(lab);
        row.appendChild(inp);
        modal.appendChild(row);
      });
    });

    const btnRow = document.createElement("div");
    btnRow.style.cssText = "display:flex;gap:8px;margin-top:14px;flex-wrap:wrap";

    const mkBtn = (text, fn, primary) => {
      const b = document.createElement("button");
      b.textContent = text;
      b.style.cssText = "font-size:12px;padding:6px 10px;border-radius:6px;border:1px solid var(--border-color);cursor:pointer;background:" +
        (primary ? "var(--accent-bg);color:var(--text-primary)" : "var(--bg-tertiary);color:var(--text-primary)");
      b.addEventListener("click", fn);
      return b;
    };

    btnRow.appendChild(mkBtn("Пересчитать группы", () => {
      const w = window.ws();
      const n = recomputeAll({ frame: null, data: w });
      if (window.renderGraph) window.renderGraph();
      if (window.showToast) window.showToast("Пересчитано групп: " + n);
    }, true));
    btnRow.appendChild(mkBtn(debugShow.slots ? "Скрыть точки групп" : "Показать точки групп", function () {
      debugShow.slots = !debugShow.slots;
      this.textContent = debugShow.slots ? "Скрыть точки групп" : "Показать точки групп";
      if (window.renderGraph) window.renderGraph();
    }));
    btnRow.appendChild(mkBtn("Сбросить", () => {
      resetTuning();
      Object.keys(inputs).forEach((k) => { inputs[k].value = TUNING[k]; });
      if (window.showToast) window.showToast("Параметры раскладки сброшены");
    }));
    btnRow.appendChild(mkBtn("Закрыть", () => overlay.remove()));

    modal.appendChild(btnRow);

    // Список текущих групп (инспектор)
    const w = window.ws();
    const gs = w && w.layoutGroups ? w.layoutGroups : [];
    if (gs.length) {
      const secTitle = document.createElement("div");
      secTitle.style.cssText = "font-weight:600;margin:14px 0 6px;font-size:12px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.4px";
      secTitle.textContent = "Группы этой схемы";
      modal.appendChild(secTitle);
      const list = document.createElement("div");
      list.style.cssText = "max-height:160px;overflow-y:auto;font-size:12px;border:1px solid var(--border-color);border-radius:6px;padding:6px";
      gs.forEach((g) => {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;justify-content:space-between;gap:8px;padding:2px 0";
        const nm = g.parent ? (g.parent) : "без родителя";
        const label = document.createElement("span");
        label.textContent = g.id + " · " + g.pattern + " · " + g.modifier + " · " + g.members.length + " шт · родитель " + nm;
        const del = document.createElement("button");
        del.textContent = "✕";
        del.title = "Распустить группу (блоки остаются на местах)";
        del.style.cssText = "border:none;background:none;color:var(--text-secondary);cursor:pointer";
        del.addEventListener("click", () => {
          const arr = scopeGroups({ frame: null, data: window.ws() });
          const i = arr.indexOf(g);
          if (i >= 0) arr.splice(i, 1);
          overlay.remove();
          if (window.markUnsaved) window.markUnsaved();
          if (window.renderGraph) window.renderGraph();
        });
        row.appendChild(label);
        row.appendChild(del);
        list.appendChild(row);
      });
      modal.appendChild(list);
    }

    overlay.appendChild(modal);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);
  }

  // ==================== SMOKE-ПРОВЕРКА ФОРМУЛ ====================
  // Вызывается вручную из консоли: VPLayout._selfTest()
  function selfTest() {
    const pb = { x: -60, y: -25, w: 120, h: 50, cx: 0, cy: 0 };
    const boxes = [];
    for (let i = 0; i < 3; i++) boxes.push({ w: 120, h: 50 });
    const res = {};
    res.stackRC = computeSlots("stack", "right-center", pb, boxes, null);
    res.rowAbove = computeSlots("row", "above", pb, boxes, null);
    res.linearRight = computeSlots("row", "right", pb, boxes, null);
    // v0.5.16: индивидуальные параметры группы переопределяют TUNING
    res.stackParams = computeSlots("stack", "right-down", pb, boxes, { params: { dx: 260, firstY: 140, stepY: 120 } });
    res.rowParams = computeSlots("row", "below", pb, boxes, { params: { dy: 160, stepX: 240 } });
    // Радиус для 8 блоков должен выйти ~190 (как в примере пользователя).
    const b8 = [];
    for (let i = 0; i < 8; i++) b8.push({ w: 120, h: 50 });
    let R = Math.max(TUNING.radialMinR, halfDiag(pb) + halfDiag(b8[0]) + TUNING.radialGap);
    const dth = minAngleDeg(b8[0], b8[1], R);
    while (2 * R * Math.sin((dth * Math.PI / 180) / 2) < Math.max(120, 50) + TUNING.radialGap) {
      R += 10;
    }
    res.radial8 = R;
    return res;
  }
  window.VPLayout._selfTest = selfTest;
})();
