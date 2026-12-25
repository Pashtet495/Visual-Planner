// ============================================================
// v0.6.5: i18n — локализация интерфейса Visual Planner.
//
// КАК ЭТО РАБОТАЕТ
// ----------------
// Русский — базовый язык: сама русская строка является КЛЮЧОМ
// перевода. Словарь хранит только переводы (сейчас — только en).
// В коде:  VPI18N.t("Сохранить")            — в JS
//          <button data-i18n="Создать">     — текст (textContent)
//          <button data-i18n-title="Создать"> — всплывающая подсказка
//          <input data-i18n-placeholder="Поиск..."> — placeholder
//
// КАК ДОБАВИТЬ НОВЫЙ ЯЗЫК
// -----------------------
// 1. В DICT добавить секцию: de: { "Создать": "Erstellen", ... }.
// 2. В LANGS добавить { code: "de", name: "Deutsch" }.
// 3. В index.html (#app-settings-modal > #as-lang) добавить
//    <option value="de">Deutsch</option>.
// Перевод отсутствующих строк откатывается на русский оригинал.
//
// Язык по умолчанию: настройка "auto" (по navigator.language /
// системному языку Electron); если язык не поддерживается — en.
// ============================================================
(function () {
  "use strict";

  // Переводы. Ключ — русская строка интерфейса.
  var DICT = {
    en: {
      // ---------- header / toolbar ----------
      "Создать": "Create",
      "Создать сборку (*.gmemas)": "Create assembly (*.gmemas)",
      "Сохранить (Ctrl+S)": "Save (Ctrl+S)",
      "Сохранить как... (Ctrl+Shift+S)": "Save as... (Ctrl+Shift+S)",
      "Открыть": "Open",
      "Экспорт (граф, Гант, канбан — PNG/SVG)": "Export (graph, Gantt, kanban — PNG/SVG)",
      "🖼️ Граф (SVG)": "🖼️ Graph (SVG)",
      "📷 Граф (PNG)": "📷 Graph (PNG)",
      "📊 Гант (PNG)": "📊 Gantt (PNG)",
      "📊 Гант (SVG)": "📊 Gantt (SVG)",
      "📋 Канбан (SVG)": "📋 Kanban (SVG)",
      "📋 Канбан (PNG)": "📋 Kanban (PNG)",
      "📄 Таблица (CSV)": "📄 Table (CSV)",
      "Отменить (Ctrl+Z)": "Undo (Ctrl+Z)",
      "Повторить (Ctrl+Y)": "Redo (Ctrl+Y)",
      "JSON редактор": "JSON editor",
      "Обновить: пересчитать группы раскладки. Ctrl+клик — отладочные параметры раскладки":
        "Refresh: recalculate layout groups. Ctrl+click — layout debug parameters",
      "Обновить: нет групп раскладки для пересчёта. Ctrl+клик — отладочные параметры раскладки":
        "Refresh: no layout groups to recalculate. Ctrl+click — layout debug parameters",
      "Поиск блоков...": "Search blocks...",
      "Поиск по названию, примечанию и задачам": "Search by name, note and todos",
      "Очистить поиск": "Clear search",
      "Найти и заменить": "Find and replace",
      "Фильтр блоков": "Block filter",
      "Заменить на...": "Replace with...",
      "Заменить": "Replace",
      "Все": "All",
      "Блоки в схеме": "Blocks in the scheme",
      "Скрывать/показывать блоки по условиям. Отключите, если фильтр должен только отображать значения аргументов":
        "Hide/show blocks by rules. Turn off if the filter should only display argument values",
      "Показывать": "Show",
      "На схеме остаются только блоки, подпадающие под условия (совпадения)":
        "Only matching blocks remain visible on the scheme",
      "Переключить режим фильтра": "Switch filter mode",
      "Скрывать": "Hide",
      "Блоки, подпадающие под условия (совпадения), скрываются (призраки)":
        "Matching blocks are hidden as ghosts",
      "Показывать значение выбранного аргумента текстом над каждым блоком":
        "Show the selected argument value as text above each block",
      "Отображать значения аргумента в схеме": "Display argument values on the scheme",
      "Аргумент:": "Argument:",
      "Верно оба условия": "Both rules match",
      "Верно хотя бы одно из двух": "At least one rule matches",
      "Выключить фильтр и вернуть все блоки": "Disable filtering and restore all blocks",
      "Сбросить фильтрацию": "Reset filtering",
      "Граф": "Graph",
      "Канбан": "Kanban",
      "Настройки": "Settings",
      // ---------- left top toolbar (blocks panel) ----------
      "Вставить файл схемы (*.gmem) или сборки (*.gmemas) в сборку":
        "Insert a scheme (*.gmem) or assembly (*.gmemas) file into the assembly",
      "＋ Добавить схему (*.gmem, *.gmemas) в сборку":
        "＋ Add scheme (*.gmem, *.gmemas) to assembly",
      "Свернуть панель инструментов": "Collapse toolbar",
      "Развернуть панель инструментов": "Expand toolbar",
      "Диаграмма Ганта: какие формы блоков включать в диаграмму Ганта по умолчанию (используется при создании блока)":
        "Gantt chart: which block shapes to include in the Gantt chart by default (used when creating a block)",
      "Гант по умолчанию: Прямоугольник": "Gantt default: Rectangle",
      "Гант по умолчанию: Скруглённый": "Gantt default: Rounded",
      "Гант по умолчанию: Ромб": "Gantt default: Diamond",
      "Гант по умолчанию: Круг": "Gantt default: Circle",
      "Гант по умолчанию: Стадиум": "Gantt default: Stadium",
      "Гант по умолчанию: Шестиугольник": "Gantt default: Hexagon",
      "Гант по умолчанию: Параллелограмм": "Gantt default: Parallelogram",
      "Прямоугольник": "Rectangle",
      "Скруглённый": "Rounded",
      "Ромб": "Diamond",
      "Круг": "Circle",
      "Стадиум": "Stadium",
      "Шестиугольник": "Hexagon",
      "Параллелограмм": "Parallelogram",
      "Заметка": "Note",
      "Прямоугольник — нажмите и потяните на рабочую область":
        "Rectangle — press and drag onto the workspace",
      "Скруглённый — нажмите и потяните на рабочую область":
        "Rounded — press and drag onto the workspace",
      "Ромб — нажмите и потяните на рабочую область":
        "Diamond — press and drag onto the workspace",
      "Круг — нажмите и потяните на рабочую область":
        "Circle — press and drag onto the workspace",
      "Стадиум — нажмите и потяните на рабочую область":
        "Stadium — press and drag onto the workspace",
      "Шестиугольник — нажмите и потяните на рабочую область":
        "Hexagon — press and drag onto the workspace",
      "Параллелограмм — нажмите и потяните на рабочую область":
        "Parallelogram — press and drag onto the workspace",
      "Заметка — нажмите и потяните на рабочую область":
        "Note — press and drag onto the workspace",
      "Вставить схему из файла в текущую схему как сабграф":
        "Insert a scheme from a file into the current scheme as a subgraph",
      "Объединить выделенные блоки в сабграф (нужно выделить два и более блоков)":
        "Merge selected blocks into a subgraph (select two or more blocks)",
      "Автоматически добавлять блоки в сабграф при перетаскивании":
        "Automatically add dragged blocks to the subgraph",
      "авто": "auto",
      "Выберите форму блока и потяните его на рабочую область":
        "Pick a block shape and drag it onto the workspace",
      "Новый блок — форма последнего созданного блока":
        "New block — shape of the last created block",
      "Новая заметка": "New note",
      "Дерево вложенных схем и сборок": "Tree of nested schemes and assemblies",
      // ---------- zoom / help ----------
      "Увеличить": "Zoom in",
      "Уменьшить": "Zoom out",
      "Сброс": "Reset",
      "Привязка к сетке": "Snap to grid",
      "Магнитное выравнивание": "Magnetic alignment",
      "Справка": "Help",
      // ---------- side panels ----------
      "Свернуть/развернуть панель": "Collapse/expand panel",
      "Развернуть панель": "Expand panel",
      "AI Ассистент": "AI Assistant",
      "Очистить чат": "Clear chat",
      "Настройки подключения к нейросети": "Neural network connection settings",
      "Введите сообщение...": "Type a message...",
      "Отправить": "Send",
      // ---------- right panel ----------
      "Свойства": "Properties",
      "Выберите элемент для редактирования": "Select an element to edit",
      "Свойства блока": "Block properties",
      "Свойства связи": "Edge properties",
      "Свойства сабграфа": "Subgraph properties",
      "Настройки рабочего пространства": "Workspace settings",
      "Управление выделениями": "Highlight management",
      "📋 Невыполненные задачи": "📋 Open todos",
      "Название": "Name",
      "Диплинк на блок": "Block deeplink",
      "Скопировать vplanner:// ссылку на этот блок. По ссылке откроется схема с ярким выделением блока.":
        "Copy a vplanner:// link to this block. Opening the link shows the scheme with the block highlighted.",
      "🔗 Копировать ссылку на блок": "🔗 Copy block link",
      "Форма": "Shape",
      "Линия Ганта": "Gantt bar",
      "Отображать в диаграмме Ганта": "Show in the Gantt chart",
      "Выделение цветом": "Color highlight",
      "Просроченность": "Overdue tracking",
      "Примечание": "Note",
      "Задачи (To-Do)": "Todos (To-Do)",
      "+ Добавить задачу": "+ Add todo",
      "Аргументы": "Arguments",
      "Аргументы схемы/сборки и их значения у этого блока. Используются фильтром показа блоков (воронка у поиска)":
        "Scheme/assembly arguments and their values for this block. Used by the block filter (funnel next to search)",
      "Аргументы, доступные всем блокам схемы/сборки. Значения выбираются в свойствах блока, фильтр (воронка у поиска) скрывает/показывает блоки по условиям":
        "Arguments available to all blocks of the scheme/assembly. Values are set in block properties; the filter (funnel next to search) hides/shows blocks by rules",
      "Аргументы, доступные всем блокам сборки. Значения выбираются в свойствах блока, фильтр (воронка у поиска) скрывает/показывает блоки по условиям":
        "Arguments available to all blocks of the assembly. Values are set in block properties; the filter (funnel next to search) hides/shows blocks by rules",
      "Вложения": "Attachments",
      "Добавить ссылку на локальный файл": "Add a link to a local file",
      "📎 Добавить вложение": "📎 Add attachment",
      "Примечание связи (двойной клик на связи)": "Edge label (double-click the edge)",
      "Стрелка (начало)": "Arrow (start)",
      "Стрелка (конец)": "Arrow (end)",
      "Нет": "None",
      "Стрелка": "Arrow",
      "Заморозка (Гант)": "Freeze (Gantt)",
      "❄ Не заморожена": "❄ Not frozen",
      "❄ Заморожена": "❄ Frozen",
      "Название сабграфа": "Subgraph name",
      "Линия Ганта (перекрывает)": "Gantt bar (overlays)",
      "Ноды в сабграфе": "Nodes in subgraph",
      // ---------- gantt panel ----------
      "▼ Диаграммы Ганта ▼": "▼ Gantt charts ▼",
      "Даты": "Dates",
      "у.е.": "u.",
      "Переключение оси времени: календарные даты или условные единицы времени (у.е.) — для алгоритмов, где важна только последовательность и условные длительности":
        "Switch the time axis: calendar dates or conditional time units — for algorithms where only the sequence and conditional durations matter",
      "Начало:": "Start:",
      "Конец:": "End:",
      "По ширине": "Fit width",
      "Добавить закладку (веху)": "Add a bookmark (milestone)",
      "Закладка": "Bookmark",
      "📅 Даты": "📅 Dates",
      "Режим оси времени: условные единицы (у.е.)": "Time axis mode: conditional units",
      "Режим оси времени: календарные даты": "Time axis mode: calendar dates",
      // ---------- app settings modal ----------
      "Общие": "General",
      "Язык интерфейса": "Interface language",
      "По системному языку": "Follow system language",
      "Тема": "Theme",
      "Светлая": "Light",
      "Тёмная": "Dark",
      "Настройки подключения к нейросети...": "Neural network connection settings...",
      "Текущая схема": "Current scheme",
      "Ось времени": "Time axis",
      "Календарные даты": "Calendar dates",
      "Условные единицы времени (у.е.)": "Conditional time units",
      "Начальное время Ганта (дата начала оси)": "Gantt start time (axis start date)",
      "Учитывать выходные дни": "Take weekends into account",
      "Пн": "Mo",
      "Вт": "Tu",
      "Ср": "We",
      "Чт": "Th",
      "Пт": "Fr",
      "Сб": "Sa",
      "Вс": "Su",
      "Понедельник": "Monday",
      "Воскресенье": "Sunday",
      "Начало недели": "Week start",
      "Выходные дни": "Weekend days",
      "Режим условных единиц (у.е.): настройки календаря недоступны":
        "Conditional units mode: calendar settings are unavailable",
      "Применить": "Apply",
      "Открыть папку с файлом схемы": "Open the folder with the scheme file",
      "Сборка (*.gmemas)": "Assembly (*.gmemas)",
      "Имя вкладки = имя файла схемы (переименование — через «Сохранить как»":
        "Tab name = scheme file name (rename via «Save as»",
      "Двойной клик для переименования": "Double-click to rename",
      "Название вкладки совпадает с именем файла схемы. Переименуйте файл через «Сохранить как…»":
        "The tab name matches the scheme file name. Rename the file via «Save as...»",
      "Настройки схемы сохраняются в файле схемы (*.gmem / *.gmemas)":
        "Scheme settings are stored in the scheme file (*.gmem / *.gmemas)",
      "Закрыть": "Close",
      "Сохранить": "Save",
      // ---------- AI settings dialog ----------
      "Адрес сервера (API Base URL)": "Server address (API Base URL)",
      "API Ключ (опционально)": "API key (optional)",
      "Загрузить список моделей": "Load model list",
      "Основная модель (чат)": "Main model (chat)",
      "-- выберите модель --": "-- choose a model --",
      "Embedding модель (векторный поиск по блокам, вектора в файле сохранения)":
        "Embedding model (vector search over blocks, vectors stored in the save file)",
      // ---------- assembly panel ----------
      "Сборка": "Assembly",
      "Сборка в сборке": "Assembly inside assembly",
      "Схема в сборке": "Scheme inside assembly",
      "файл не указан": "no file specified",
      "Схем внутри": "Schemes inside",
      "Блоков": "Blocks",
      "только чтение": "read only",
      "файл не найден": "file not found",
      "есть несохранённые изменения": "has unsaved changes",
      "Открыть схему": "Open scheme",
      "Обновить из файла": "Refresh from file",
      "Сохранить в файл": "Save to file",
      "Сохранить как...": "Save as...",
      "Развернуть": "Expand",
      "Свернуть в один блок": "Collapse into one block",
      "Убрать из сборки": "Remove from assembly",
      "Выбрано схем": "Schemes selected",
      "Сгруппировать": "Group",
      "Сборка (*.gmemas). Выберите схему, блок или корневой блок. Двойной клик по рамке — открыть схему, ⊟ — свернуть в блок.":
        "Assembly (*.gmemas). Select a scheme, block or root block. Double-click a frame to open the scheme, ⊟ — collapse into one block.",
      // ---------- assembly tree ----------
      "Показать дерево сборки": "Show assembly tree",
      "Свернуть панель дерева": "Collapse tree panel",
      "Текущая сборка": "Current assembly",
      "Файл только для чтения": "Read-only file",
      // ---------- layout groups / recalc ----------
      "Пересчитано групп": "Groups recalculated",
      "Групп раскладки нет — пересчитывать нечего": "No layout groups — nothing to recalculate",
      "Движок раскладки недоступен": "Layout engine is unavailable",
      // ---------- todos ----------
      "Нет невыполненных задач": "No open todos",
      "Нажмите, чтобы выделить блок на схеме": "Click to highlight the block on the scheme",
      // ---------- misc dialogs ----------
      "JSON Редактор": "JSON Editor",
      "Восстановить версию": "Restore version",
      "Отмена": "Cancel",
      "Применить": "Apply",
      "📂 Импорт файла схемы / сборки": "📂 Import scheme / assembly file",
      "Открыть как новое рабочее пространство": "Open as new workspace",
      "Добавить как сабграф": "Add as subgraph",
      "Вставить в текущую сборку": "Insert into current assembly",
      "Вставить в новую сборку": "Insert into new assembly",
      "Визуальный Планировщик — открытие схемы": "Visual Planner — open scheme",
      "Выберите файл из списка недавних (клик — выделить, кнопка «Открыть» внизу или двойной клик — открыть), откройте другой файл с диска или создайте новую схему / сборку.":
        "Pick a file from the recent list (click — select, the «Open» button below or double-click — open), open another file from disk, or create a new scheme / assembly.",
      "Путь": "Path",
      "Создан": "Created",
      "Изменён": "Modified",
      "Список недавних файлов пуст": "No recent files",
      "Обзор...": "Browse...",
      "Создать схему": "Create scheme",
      "Создать сборку": "Create assembly",
      "Несохранённые изменения": "Unsaved changes",
      "Выйти без сохранения": "Quit without saving",
      "✎ Редактировать": "✎ Edit",
      "+ Задача": "+ Todo",
      "Сырой вывод нейросети": "Raw neural network output",
      "⧉ Копировать": "⧉ Copy",
    },
  };

  var LANGS = [
    { code: "ru", name: "Русский" },
    { code: "en", name: "English" },
  ];

  var currentLang = "ru";
  var langChangeHandlers = [];

  function detectSystemLang() {
    try {
      var l = String(navigator.language || "en").toLowerCase();
      return l.indexOf("ru") === 0 ? "ru" : "en";
    } catch (e) {
      return "en";
    }
  }

  // t("Ключ", "fallback") — перевод ключа на текущий язык. Если перевода
  // нет — русский оригинал (или явно переданный fallback). Ключи
  // нормализуются по пробелам: data-i18n-атрибуты в HTML могут содержать
  // переносы строк и отступы.
  function t(key, fallback) {
    var ru = fallback !== undefined ? fallback : key;
    var d = DICT[currentLang];
    if (!d) return ru;
    if (Object.prototype.hasOwnProperty.call(d, key)) return d[key];
    var norm = String(key).replace(/\s+/g, " ");
    if (Object.prototype.hasOwnProperty.call(d, norm)) return d[norm];
    for (var k in d) {
      if (k.replace(/\s+/g, " ") === norm) return d[k];
    }
    return ru;
  }

  // Локаль для дат/сортировки (используется dateLocale() в app.js)
  function locale() {
    return currentLang === "en" ? "en-GB" : "ru-RU";
  }

  // Применяет переводы к элементам: data-i18n (textContent),
  // data-i18n-title (title), data-i18n-placeholder (placeholder).
  function apply(root) {
    root = root || document;
    var els = root.querySelectorAll("[data-i18n]");
    for (var i = 0; i < els.length; i++) {
      var key = els[i].getAttribute("data-i18n");
      if (key) els[i].textContent = t(key);
    }
    var titles = root.querySelectorAll("[data-i18n-title]");
    for (var j = 0; j < titles.length; j++) {
      var tkey = titles[j].getAttribute("data-i18n-title");
      if (tkey) titles[j].title = t(tkey);
    }
    var phs = root.querySelectorAll("[data-i18n-placeholder]");
    for (var k = 0; k < phs.length; k++) {
      var pkey = phs[k].getAttribute("data-i18n-placeholder");
      if (pkey) phs[k].placeholder = t(pkey);
    }
  }

  function onLangChange(fn) {
    if (typeof fn === "function") langChangeHandlers.push(fn);
  }

  // setLang("auto" | "ru" | "en")
  function setLang(lang) {
    var next = lang === "auto" || !lang ? detectSystemLang() : lang;
    if (!DICT[next] && next !== "ru") next = "en";
    var changed = next !== currentLang;
    currentLang = next;
    if (changed) {
      langChangeHandlers.forEach(function (fn) {
        try { fn(currentLang); } catch (err) {}
      });
    }
    return currentLang;
  }

  function getLang() {
    return currentLang;
  }

  // Глобальная локаль дат (используется в app.js и electron-integration.js;
  // определена здесь — гарантированно доступна всем скриптам)
  window.dateLocale = function () {
    try {
      if (window.VPI18N && typeof window.VPI18N.locale === "function") {
        return window.VPI18N.locale();
      }
    } catch (err) {}
    return "ru-RU";
  };

  window.VPI18N = {
    t: t,
    apply: apply,
    setLang: setLang,
    getLang: getLang,
    locale: locale,
    detectSystemLang: detectSystemLang,
    onLangChange: onLangChange,
    list: LANGS,
    dict: DICT,
  };
})();
