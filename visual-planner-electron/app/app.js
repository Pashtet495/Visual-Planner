      // ==================== STATE ====================
      // v0.5.2: storage shim - prefer the on-disk Electron storage
      // (window.vpStorage from preload.js), fall back to a
      // localStorage-based shim when the native bridge is absent.
      if (typeof window !== "undefined" && !window.vpStorage) {
        window.vpStorage = {
          get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
          set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
          remove: (k) => { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
        };
      }
      // Named color map: English name -> hex value
      // v0.5.7: five new colors appended AT THE END so that the index-based
      // CSS classes highlight-0..4 keep pointing at the same colors for
      // older saves (highlight-N is derived from this order).
      const COLOR_MAP = {
        "red": "#ff6b6b",
        "yellow": "#ffd93d",
        "green": "#6bcb77",
        "blue": "#4d96ff",
        "pink": "#ff6bd6",
        "orange": "#ff9f43",
        "purple": "#a55eea",
        "teal": "#1abc9c",
        "brown": "#b0714f",
        "gray": "#9aa0a6",
      };
      const COLOR_NAMES = Object.keys(COLOR_MAP);
      const HIGHLIGHT_COLORS = Object.values(COLOR_MAP);
      // Backward compatibility: hex -> name
      const HEX_TO_NAME = {};
      for (const [name, hex] of Object.entries(COLOR_MAP)) {
        HEX_TO_NAME[hex] = name;
      }
      // Backward compatibility: old Russian names -> English names
      const COLOR_ALIASES = {
        "красный": "red",
        "жёлтый": "yellow",
        "зелёный": "green",
        "синий": "blue",
        "розовый": "pink",
        // v0.5.7: new colors
        "оранжевый": "orange",
        "фиолетовый": "purple",
        "бирюзовый": "teal",
        "коричневый": "brown",
        "серый": "gray",
      };

      // Resolve a color value from save (could be English name, Russian name, hex, or null) to a known English name or null
      function resolveColorName(val) {
        if (!val || val === "var(--node-fill)") return null;
        if (COLOR_MAP[val]) return val; // already an English name
        if (COLOR_ALIASES[val]) return COLOR_ALIASES[val]; // Russian name -> English
        if (HEX_TO_NAME[val]) return HEX_TO_NAME[val]; // hex -> name
        return null; // unknown color -> default
      }
      // Resolve a color name to hex for rendering
      function colorToHex(name) {
        if (!name) return null;
        return COLOR_MAP[name] || null;
      }

      // Shape name aliases: old/full names -> abbreviated names
      const SHAPE_ALIASES = {
        "rect": "rect",
        "rnd": "rnd",
        "round": "rnd",
        "dia": "dia",
        "diamond": "dia",
        "cir": "cir",
        "circle": "cir",
        "sta": "sta",
        "stadium": "sta",
        "hex": "hex",
        "hexagon": "hex",
        "par": "par",
        "parallelogram": "par",
        "note": "note",
      };
      function resolveShapeName(val) {
        if (!val) return "rect";
        return SHAPE_ALIASES[val] || (val === "note" ? "note" : "rect");
      }

      // Compute next available ID from existing nodes/edges/subgraphs
      function computeNextId(w) {
        let maxId = 0;
        const parseId = (id) => {
          const m = String(id).match(/^[a-z]+(\d+)$/);
          return m ? parseInt(m[1]) : 0;
        };
        w.nodes.forEach(n => { maxId = Math.max(maxId, parseId(n.id)); });
        w.edges.forEach(e => { maxId = Math.max(maxId, parseId(e.id)); });
        w.subgraphs.forEach(s => { maxId = Math.max(maxId, parseId(s.id)); });
        w.nextId = maxId + 1;
      }

      // Connection string helpers: serialize/deserialize edges as compact strings
      // Format: "n1->n2", "n1<-n2", "n1-n2", "n1<->n2", optional ":label"
      function edgeToConnectionString(e) {
        let conn = e.from;
        if (e.arrowStart === "arrow" && e.arrowEnd === "arrow") {
          conn += "<->";
        } else if (e.arrowStart === "arrow") {
          conn += "<-";
        } else if (e.arrowEnd === "arrow") {
          conn += "->";
        } else {
          conn += "-";
        }
        conn += e.to;
        if (e.label) conn += ":" + e.label;
        return conn;
      }

      function connectionStringToEdge(str, idx) {
        let arrowStart = "none";
        let arrowEnd = "arrow"; // default: arrow at end
        let from = "", to = "", label = "";

        // Split off label first
        const colonIdx = str.indexOf(":");
        let connPart = str.trim();
        if (colonIdx >= 0) {
          connPart = str.substring(0, colonIdx).trim();
          label = str.substring(colonIdx + 1).trim();
        }

        // Parse arrow notation
        if (connPart.includes("<->")) {
          const parts = connPart.split("<->");
          from = parts[0].trim();
          to = parts[1].trim();
          arrowStart = "arrow";
          arrowEnd = "arrow";
        } else if (connPart.includes("<-")) {
          const parts = connPart.split("<-");
          from = parts[0].trim();
          to = parts[1].trim();
          arrowStart = "arrow";
          arrowEnd = "none";
        } else if (connPart.includes("->")) {
          const parts = connPart.split("->");
          from = parts[0].trim();
          to = parts[1].trim();
          arrowEnd = "arrow";
        } else if (connPart.includes("-")) {
          // Explicit no-arrow: "1-2"
          const parts = connPart.split("-");
          from = parts[0].trim();
          to = parts[1].trim();
          arrowEnd = "none";
        } else {
          // Space-separated: "1 2" = default arrow (from -> to)
          const parts = connPart.split(/\s+/);
          from = parts[0].trim();
          to = parts[1].trim();
          // arrowEnd stays "arrow" (default)
        }

        return {
          id: "e" + (idx + 1),
          from: from,
          to: to,
          label: label,
          arrowStart: arrowStart,
          arrowEnd: arrowEnd,
        };
      }

      // Deterministic block size
      const NODE_W = 120;
      const NODE_H = 50;
      // Collapsed note spine size
      const NOTE_SPINE_W = 150;
      const NOTE_SPINE_H = 24;

      // Create a default node with all defaults
      function createDefaultNode(shape, x, y, inGantt) {
        const isNote = shape === "note";
        return {
          id: "",
          name: isNote ? "Заметка" : "Новый блок",
          shape: shape || "rect",
          x: x || 0,
          y: y || 0,
          w: isNote ? 160 : undefined,
          h: isNote ? 100 : undefined,
          fill: null,
          note: "",
          todos: [],
          attachments: [], // Electron: links to local files { id, name, path, comment, addedAt }
          subgraphId: null,
          ganttStart: 0,
          ganttDuration: 3,
          ganttExpanded: false,
          inGantt: isNote ? false : (inGantt !== false),
          // v0.5.7: single color for block AND its Gantt bar (fill).
          // The old separate ganttColor / colorSync fields are gone.
          trackOverdue: false,
          noteCollapsed: false,
        };
      }

      // v0.5.7: deep-enough clone of a block for copy/duplicate operations.
      // Fixes the shared-reference bug: copied blocks must not share
      // `attachments` (or any other nested object) with the original,
      // otherwise adding/removing an attachment in one block silently
      // changes all blocks cloned from it.
      function cloneBlockForCopy(n) {
        const c = { ...n };
        c.todos = (n.todos || []).map((t) => ({ ...t }));
        c.attachments = (n.attachments || []).map((a) => ({ ...a }));
        return c;
      }

      // Normalize a node loaded from JSON (apply defaults for missing fields)
      function normalizeNode(n) {
        const resolvedShape = resolveShapeName(n.shape);
        const def = createDefaultNode(resolvedShape, n.x, n.y, n.inGantt);
        n.id = n.id || def.id;
        n.name = n.name !== undefined ? n.name : def.name;
        n.shape = resolvedShape;
        n.x = n.x || 0;
        n.y = n.y || 0;
        // w and h are used for note blocks
        if (n.shape === "note") {
          if (n.w === undefined) n.w = 160;
          if (n.h === undefined) n.h = 100;
        } else {
          delete n.w;
          delete n.h;
        }
        // fill: resolve from name/hex/var(--node-fill)/null
        // v0.5.7: unified color — the old separate ganttColor is merged into
        // the block color (fill wins when both were set) and removed.
        const legacyGanttColor =
          n.ganttColor !== undefined ? resolveColorName(n.ganttColor) : null;
        if (n.fill !== undefined) {
          n.fill = resolveColorName(n.fill);
        } else if (n.highlightColors && n.highlightColors.length > 0) {
          // Migrate from highlightColors to fill
          n.fill = resolveColorName(n.highlightColors[0]);
        } else {
          n.fill = null;
        }
        if (legacyGanttColor && !n.fill) {
          n.fill = legacyGanttColor;
        }
        // Remove deprecated fields
        delete n.textColor;
        delete n.highlightColors;
        delete n.ganttColor;
        delete n.colorSync;
        // ganttExpanded is runtime state, set default if missing
        if (n.ganttExpanded === undefined) n.ganttExpanded = false;
        if (!n.note) n.note = "";
        if (!n.todos) n.todos = [];
        // Electron attachments: normalize list of local file links
        if (!Array.isArray(n.attachments)) n.attachments = [];
        n.attachments = n.attachments
          .filter(a => a && typeof a === "object" && a.path)
          .map(a => {
            let fileName = a.name;
            if (!fileName) {
              const parts = String(a.path).split(/[\\/]/);
              fileName = parts[parts.length - 1] || a.path;
            }
            return {
              id: a.id || ("att_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)),
              name: String(fileName),
              path: String(a.path),
              comment: a.comment ? String(a.comment) : "",
              addedAt: a.addedAt || new Date().toISOString(),
            };
          });
        // Normalize todo items: add todoStart, todoDuration, todoTimed if missing
        if (n.todos) {
          n.todos.forEach(t => {
            if (t.todoTimed === undefined) t.todoTimed = false;
            if (t.todoStart === undefined) t.todoStart = 0;
            if (t.todoDuration === undefined) t.todoDuration = 0;
            if (t.priority === undefined) t.priority = false;
          });
        }
        if (n.subgraphId === undefined) n.subgraphId = null;
        if (n.ganttStart === undefined) n.ganttStart = 0;
        if (n.ganttDuration === undefined) n.ganttDuration = 3;
        if (n.inGantt === undefined) n.inGantt = true;
        if (n.kanbanColumn === undefined) n.kanbanColumn = null;
        if (n.kanbanExpanded === undefined) n.kanbanExpanded = false;
        // Optional overdue tracking (red text / "!" marks). Not required in JSON.
        if (n.trackOverdue === undefined) n.trackOverdue = false;
        // Notes: collapsed state (folded to a spine). Not required in JSON.
        if (n.noteCollapsed === undefined) n.noteCollapsed = false;
        // v0.5.11: values of workspace arguments on this block
        if (!n.args || typeof n.args !== "object" || Array.isArray(n.args)) {
          n.args = {};
        }
        // v0.6.0b: спец-фильтр согласования действий нейросети (3 состояния:
        // "pending" — NULL, ждёт ответа пользователя; "approved" — 1; "rejected" — 0)
        if (n.coordination !== "pending" && n.coordination !== "approved" && n.coordination !== "rejected") {
          delete n.coordination;
        }
        return n;
      }

      // v0.4.2: notes are anchored at their TOP-LEFT corner (node.x/node.y is
      // the corner, not the center). Older saves stored the note CENTER —
      // convert coordinates once, then mark the workspace with noteAnchor.
      function migrateNoteAnchors(nodes) {
        (nodes || []).forEach((n) => {
          if (n.shape !== "note") return;
          if (n.noteCollapsed) {
            n.x -= NOTE_SPINE_W / 2;
            n.y -= NOTE_SPINE_H / 2;
          } else {
            n.x -= (n.w || 160) / 2;
            n.y -= (n.h || 100) / 2;
          }
        });
      }

      // Normalize an edge loaded from JSON
      function normalizeEdge(e) {
        e.id = e.id || "";
        e.from = e.from || "";
        e.to = e.to || "";
        e.label = e.label || "";
        if (e.arrowStart === undefined) e.arrowStart = "none";
        if (e.arrowEnd === undefined) e.arrowEnd = "arrow";
        // Optional freeze flag: the dependent ("to") task is frozen to the source.
        // Not required in JSON — parser treats missing flag as false.
        e.freeze = e.freeze === true;
        // v0.5.7: optional note position on the edge (pencil label).
        // t   — proportion of the note anchor along the line from p1 (0..1);
        // dx/dy — offset (world units) of a detached note from its anchor.
        // Missing/invalid notePos = the note is drawn at the line center.
        if (
          e.notePos &&
          typeof e.notePos === "object" &&
          Number.isFinite(Number(e.notePos.t)) &&
          Number.isFinite(Number(e.notePos.dx)) &&
          Number.isFinite(Number(e.notePos.dy))
        ) {
          const t = Math.min(1, Math.max(0, Number(e.notePos.t)));
          const dx = Number(e.notePos.dx);
          const dy = Number(e.notePos.dy);
          if (Math.abs(t - 0.5) < 1e-6 && dx === 0 && dy === 0) {
            delete e.notePos; // default position — nothing to store
          } else {
            e.notePos = { t, dx, dy };
          }
        } else {
          delete e.notePos;
        }
        // Remove deprecated color fields from edges
        delete e.color;
        delete e.highlightColors;
        return e;
      }

      // v0.5.7: anchor point of the edge note (pencil label) and its
      // final position. anchor = p1 + (p2 - p1) * t (t defaults to 0.5 —
      // the line center); a detached note is shifted by (dx, dy) from the
      // anchor and connected to the line with a thin "leash".
      function getEdgeNoteLayout(p1, p2, edge) {
        const np = edge && edge.notePos;
        const t = np && Number.isFinite(np.t) ? Math.min(1, Math.max(0, np.t)) : 0.5;
        const dx = np && Number.isFinite(np.dx) ? np.dx : 0;
        const dy = np && Number.isFinite(np.dy) ? np.dy : 0;
        const ax = p1.x + (p2.x - p1.x) * t;
        const ay = p1.y + (p2.y - p1.y) * t;
        return {
          t, dx, dy,
          ax, ay,
          x: ax + dx,
          y: ay + dy,
          detached: dx !== 0 || dy !== 0,
        };
      }

      // v0.5.7: normalize the per-document color notes (Управление
      // выделениями) loaded from a scheme/assembly file — { colorName: text }
      function normalizeHighlightNotes(raw) {
        const out = {};
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
        Object.keys(raw).forEach((k) => {
          const v = raw[k];
          if (typeof v === "string" && v.trim()) {
            out[k] = v;
          }
        });
        return out;
      }

      // Normalize a subgraph loaded from JSON
      function normalizeSubgraph(s) {
        s.name = s.name || "Сабграф";
        if (!s.nodeIds) s.nodeIds = [];
        if (s.collapsed === undefined) s.collapsed = false;
        // Migrate highlightColors to fill
        if (s.highlightColors && s.highlightColors.length > 0) {
          s.fill = resolveColorName(s.highlightColors[0]);
        }
        delete s.highlightColors;
        if (s.ganttColor !== undefined) {
          s.ganttColor = resolveColorName(s.ganttColor);
        } else {
          s.ganttColor = null;
        }
        if (s.fill === undefined) s.fill = null;
        return s;
      }

      // v0.5.2: normalize deeplink protocol rules loaded from a scheme file.
      // Shape: { "<scheme>": { handler: "system" | "executable" | null, exe, args, updatedAt } }
      function normalizeDeeplinkProtocols(raw) {
        const out = {};
        if (!raw || typeof raw !== "object") return out;        Object.keys(raw).forEach((scheme) => {
          const s = String(scheme || "").trim().toLowerCase();
          if (!s || !/^[a-z][a-z0-9+.-]*$/.test(s)) return;
          const r = raw[scheme];
          if (!r || typeof r !== "object") return;
          const rule = {
            handler: r.handler === "executable" && r.exe ? "executable" : (r.handler === "system" ? "system" : null),
            exe: r.handler === "executable" && r.exe ? String(r.exe) : "",
            args: typeof r.args === "string" && r.args.trim() ? r.args : "{url}",
            updatedAt: r.updatedAt || null,
          };
          out[s] = rule;
        });
        return out;
      }

      // ==================== SHARED HELPERS (v0.4.1) ====================
      // Time mode: "dates" (real calendar) or "units" (conditional time units)
      function isUnitsMode() {
        const w = ws();
        return !!(w && w.ganttConfig && w.ganttConfig.timeMode === "units");
      }

      // Gantt-eligible nodes (same filter used by rendering and hit-testing)
      function getGanttNodes(w) {
        return (w || ws()).nodes.filter((n) => n.inGantt !== false && n.shape !== "note");
      }

      // Is the task overdue? Only when tracking is enabled for the node.
      // Overdue tracking is disabled in conditional units mode.
      function isNodeOverdue(node) {
        if (!node || node.trackOverdue !== true) return false;
        if (isUnitsMode()) return false;
        const w = ws();
        if (!w || !w.ganttConfig) return false;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const startDate = new Date(w.ganttConfig.startDate);
        startDate.setHours(0, 0, 0, 0);
        const endDay = new Date(startDate);
        endDay.setDate(endDay.getDate() + (node.ganttStart || 0) + (node.ganttDuration || 3) - 1);
        return endDay < today;
      }

      // Formatted deadline range for a node: "07.01 — 09.01" or "0 — 3 у.е."
      function formatNodeDeadline(node) {
        const start = node.ganttStart || 0;
        const dur = node.ganttDuration || 3;
        if (isUnitsMode()) {
          return { text: (start) + " — " + (start + dur) + " у.е.", dur: dur + " у.е.", overdue: false };
        }
        const w = ws();
        const startDate = new Date(w.ganttConfig.startDate);
        startDate.setHours(0, 0, 0, 0);
        const s = new Date(startDate);
        s.setDate(s.getDate() + start);
        const e = new Date(startDate);
        e.setDate(e.getDate() + start + dur - 1);
        const fmt = (d) => d.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" });
        return {
          text: fmt(s) + " — " + fmt(e),
          dur: dur + " " + (dur === 1 ? "день" : (dur < 5 ? "дня" : "дней")),
          overdue: isNodeOverdue(node),
        };
      }

      // Formatted range for a timed sub-task (todo): relative to parent start
      function formatTodoDeadline(node, todo) {
        if (!todo.todoTimed) return null;
        const start = (node.ganttStart || 0) + (todo.todoStart || 0);
        const dur = todo.todoDuration || 1;
        if (isUnitsMode()) {
          return { text: start + " — " + (start + dur) + " у.е.", overdue: false };
        }
        const w = ws();
        const startDate = new Date(w.ganttConfig.startDate);
        startDate.setHours(0, 0, 0, 0);
        const s = new Date(startDate);
        s.setDate(s.getDate() + start);
        const e = new Date(startDate);
        e.setDate(e.getDate() + start + dur - 1);
        const fmt = (d) => d.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" });
        // Overdue sub-task: end before today and not done
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const overdue = !todo.done && node.trackOverdue === true && e < today;
        return { text: fmt(s) + " — " + fmt(e), overdue };
      }

      // Collect tasks frozen (transitively) to the given source node.
      // Freeze relation: edge { from: source, to: dependent, freeze: true }.
      function getFrozenDependents(sourceId, excludeSet) {
        const w = ws();
        const result = [];
        const visited = new Set([sourceId]);
        if (excludeSet) excludeSet.forEach(id => visited.add(id));
        let frontier = [sourceId];
        while (frontier.length > 0) {
          const next = [];
          w.edges.forEach((e) => {
            if (e.freeze && visited.has(e.from) && !visited.has(e.to)) {
              const n = getNodeById(e.to);
              if (n && n.inGantt !== false && n.shape !== "note") {
                visited.add(e.to);
                result.push(n);
                next.push(e.to);
              }
            }
          });
          frontier = next;
        }
        return result;
      }

      // Does the node have at least one incoming freeze edge (i.e. it is frozen)?
      // v0.5.7: scope-aware — frame blocks freeze via their own scheme edges
      function isNodeFrozen(nodeId) {
        const scope = findSchemeScopeOfId(nodeId);
        const edges = scope ? scope.data.edges || [] : ws().edges;
        return edges.some((e) => e.freeze && e.to === nodeId);
      }

      // Capture the original ganttStart of all frozen dependents (transitively)
      // of a node — NOT the node itself. Used by drag AND resize so frozen
      // tasks shift idempotently across mousemove events. (The source node's
      // own start is captured separately by the drag/resize code.)
      function captureFrozenOrigStarts(sourceId) {
        const captured = {};
        getFrozenDependents(sourceId).forEach((n) => {
          captured[n.id] = n.ganttStart || 0;
        });
        return captured;
      }

      // v0.5.6: note popup support for blocks inside assembly frames.
      // notePopupFrameRef is the frame owning the block the popup is
      // attached to; the frame-relative -> absolute offset is derived
      // from it dynamically, so the popup follows frame drags, and any
      // edit made in the popup flags the frame unsaved (red star).
      let notePopupFrameRef = null;

      let state = {
        workspaces: [],
        activeWsIndex: 0,
        theme: "light",
        // v0.6.5: язык интерфейса ("auto" — по системному, иначе "ru"/"en")
        language: "auto",
        showInstructions: true,
        autoSubgraph: false,
        interfaceMode: "graph",
      };

      let selectedNodes = []; // multi-selection with Shift
      let selectedEdge = null;
      let selectedSubgraph = null;
      // v0.5.7: object references kept in parallel with the id state. Root
      // blocks and blocks of schemes inside assembly frames can share ids
      // (both sides use "n1", "e1", ...), so the shared selection state must
      // be resolved by OBJECT IDENTITY, not by id alone.
      let selectedNodeRefs = [];      // node objects parallel to selectedNodes
      let selectedEdgeRef = null;     // edge object
      let selectedSubgraphRef = null; // subgraph object
      let connectSourceNode = null;   // source node object of a connection drag
      let draggingNode = null;
      // v0.5.5: true only when a mousedown+mousemove actually moved the
      // node/subgraph. A plain click sets draggingNode on mousedown but must
      // NOT mark the workspace unsaved (the "red star on click" bug).
      let dragMoved = false;
      let dragMovedFlagArmed = false;
      let dragOffset = { x: 0, y: 0 };
      // v0.5.7: position of the dragged node before the drag started
      // (needed by the assembly alienation flow to revert on cancel)
      let dragOrigPos = null;
      let connectingNode = null;
      let tempEdgeEnd = null;
      let connectSourcePort = null;
      let notePopupTarget = null;
      // v0.5.10: active note-body editor (textarea) of the popup and the
      // last caret position — used to insert block links at the cursor
      let _npBodyEditor = null;
      let _npBodyLastCaret = null;
      let highlightVisibility = {};
      let gridSnap = true;
      let magneticSnap = true;
      let selectionRect = null; // { startX, startY } in graph coords
      let ctrlDragSource = null; // original node when ctrl-dragging
      // v0.5.7: while/after a Ctrl-drag copy the properties panel keeps
      // working with the block the copy was made from ({ source, copyId, wsId })
      let ctrlDragPanelNode = null;
      let ctrlDragCopy = null;   // potential copy node
      let ctrlDragActivated = false; // whether copy has been activated (moved far enough)
      let ctrlDragOrigPos = null; // original position of source node
      const CTRL_DRAG_THRESHOLD = 30; // pixels in graph space to activate copy

      // Ctrl+C / Ctrl+V copy-paste state
      let clipboardData = null; // { nodes: [...], edges: [...] } — serialized copy of selected nodes
      let ghostBlocks = null;   // same as clipboardData, used while cursor-following ghosts are shown
      let ghostCursorPos = null; // { x, y } in graph coords — current cursor position for ghost rendering
      let ghostActive = false;   // whether ghost blocks are being shown (following cursor)

      // Snap guide lines state
      let snapGuideLines = []; // Array of { axis: 'x'|'y', value: number }

      // Search state
      let searchQuery = "";

      // File System Access API
      const fsAccessSupported = ('showSaveFilePicker' in window && 'showOpenFilePicker' in window);
      const workspaceFileHandles = {}; // wsId -> FileSystemFileHandle

      function toggleGridSnap() {
        gridSnap = !gridSnap;
        const btn = document.getElementById("btn-grid-snap");
        btn.style.borderColor = gridSnap
          ? "var(--accent)"
          : "var(--border-color)";
        btn.style.color = gridSnap ? "var(--accent)" : "var(--text-secondary)";
      }

      function toggleMagneticAlign() {
        magneticSnap = !magneticSnap;
        const btn = document.getElementById("btn-magnetic");
        btn.style.borderColor = magneticSnap
          ? "var(--accent)"
          : "var(--border-color)";
        btn.style.color = magneticSnap
          ? "var(--accent)"
          : "var(--text-secondary)";
      }

      // ==================== v0.5.11: PANEL DRAG-TO-CREATE ====================
      // «Нажми и потяни в область отрисовки»: mousedown по кнопке формы
      // запускает перетаскивание; за рамкой панели за курсором летит
      // мини-предпросмотр формы; на отпускание над полотном открывается то
      // же окно настроек, что при создании блока от порта связи (с заранее
      // выбранной формой и без поля «Примечание связи» — у блока ещё нет
      // связи). Если блок «не выведен» из панели (отпускание над ней или
      // короткий клик) — блок не ставится: клик выезжает плашка-подсказка.
      let panelDrag = null;
      let _anpHintTimer = null;

      function showAddNodeHintPlate() {
        const plate = document.getElementById("anp-hint-plate");
        if (!plate) return;
        // v0.6.4: в свёрнутом тулбаре плашки нет — короткий клик молчит
        if (isAddNodePanelCollapsed()) return;
        plate.classList.add("visible");
        if (_anpHintTimer) clearTimeout(_anpHintTimer);
        _anpHintTimer = setTimeout(hideAddNodeHintPlate, 4000);
      }

      function hideAddNodeHintPlate() {
        const plate = document.getElementById("anp-hint-plate");
        if (plate) plate.classList.remove("visible");
        if (_anpHintTimer) {
          clearTimeout(_anpHintTimer);
          _anpHintTimer = null;
        }
      }

      function isPointOverGraphArea(cx, cy) {
        const ga = document.getElementById("graph-area");
        if (!ga) return false;
        const r = ga.getBoundingClientRect();
        return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
      }

      function isPointOverPanelFrame(cx, cy) {
        // v0.6.4: учитывается и свёрнутый тулбар (мини-ряд + кнопка
        // сворачивания), чтобы блок не ставился под кнопками.
        // v0.6.5: + обёртка мини-ряда (hover-кнопка раскрытия)
        const candidates = ["anp-frame", "anp-mini-wrap", "anp-collapse-btn"];
        const m = 6;
        for (let ci = 0; ci < candidates.length; ci++) {
          const el = document.getElementById(candidates[ci]);
          if (!el || el.offsetWidth === 0) continue; // скрытый элемент пропускаем
          const r = el.getBoundingClientRect();
          if (
            cx >= r.left - m &&
            cx <= r.right + m &&
            cy >= r.top - m &&
            cy <= r.bottom + m
          ) {
            return true;
          }
        }
        return false;
      }

      // ==================== v0.6.4: СВОРАЧИВАНИЕ ТУЛБАРА ====================
      const VALID_TOOLBAR_SHAPES = ["rect", "rnd", "dia", "cir", "sta", "hex", "par", "note"];

      function isAddNodePanelCollapsed() {
        const area = document.getElementById("add-node-area");
        return !!(area && area.classList.contains("collapsed"));
      }

      function setAddNodePanelCollapsed(collapsed) {
        const area = document.getElementById("add-node-area");
        const btn = document.getElementById("anp-collapse-btn");
        if (!area || !btn) return;
        area.classList.toggle("collapsed", collapsed);
        btn.textContent = collapsed ? "❯" : "❮";
        const T = window.VPI18N ? window.VPI18N.t : (s) => s;
        btn.title = collapsed
          ? T("Развернуть панель инструментов")
          : T("Свернуть панель инструментов");
        try { window.vpStorage.set("vp_anp_collapsed", collapsed ? "1" : "0"); } catch (err) {}
        hideAddNodeHintPlate();
      }

      function toggleAddNodePanel() {
        setAddNodePanelCollapsed(!isAddNodePanelCollapsed());
      }

      // Форма для кнопки «Новый блок» свёрнутого тулбара — последняя
      // использованная (как при создании блока из порта другого блока)
      function lastToolbarShape() {
        try {
          const s = window.vpStorage.get("vp_last_block_shape");
          if (VALID_TOOLBAR_SHAPES.indexOf(s) >= 0) return s;
        } catch (err) {}
        return "rect";
      }

      // Значок кнопки «Новый блок» подстраивается под последнюю форму
      function updateMiniShapeButton() {
        const btn = document.getElementById("anp-mini-block");
        if (!btn) return;
        const shape = lastToolbarShape();
        const T = window.VPI18N ? window.VPI18N.t : (s) => s;
        const labels = {
          rect: T("Прямоугольник"), rnd: T("Скруглённый"), dia: T("Ромб"), cir: T("Круг"),
          sta: T("Стадиум"), hex: T("Шестиугольник"), par: T("Параллелограмм"), note: T("Заметка"),
        };
        const srcSvg = document.querySelector(
          '#anp-shapes-row .shape-btn[data-shape="' + shape + '"] svg',
        );
        btn.innerHTML = "";
        if (srcSvg) btn.appendChild(srcSvg.cloneNode(true));
        else btn.textContent = "＋";
        btn.title = T("Новый блок — форма последнего созданного блока") + " (" + (labels[shape] || shape) + ")";
      }
      window.toggleAddNodePanel = toggleAddNodePanel;
      window.lastToolbarShape = lastToolbarShape;
      window.updateMiniShapeButton = updateMiniShapeButton;

      function buildPanelDragPreview(shape) {
        const el = document.createElement("div");
        el.className = "panel-drag-preview";
        const srcSvg = document.querySelector(
          '#anp-shapes-row .shape-btn[data-shape="' + shape + '"] svg',
        );
        if (srcSvg) el.appendChild(srcSvg.cloneNode(true));
        return el;
      }

      function panelDragMove(e) {
        if (!panelDrag) return;
        const dx = e.clientX - panelDrag.startX;
        const dy = e.clientY - panelDrag.startY;
        if (!panelDrag.active) {
          if (Math.sqrt(dx * dx + dy * dy) < 10) return;
          panelDrag.active = true;
          panelDrag.preview = buildPanelDragPreview(panelDrag.shape);
          document.body.appendChild(panelDrag.preview);
        }
        if (panelDrag.preview) {
          panelDrag.preview.style.left = e.clientX + 14 + "px";
          panelDrag.preview.style.top = e.clientY + 14 + "px";
          panelDrag.preview.classList.toggle(
            "ok",
            isPointOverGraphArea(e.clientX, e.clientY) &&
              !isPointOverPanelFrame(e.clientX, e.clientY),
          );
        }
      }

      function panelDragEnd(e) {
        window.removeEventListener("mousemove", panelDragMove, true);
        window.removeEventListener("mouseup", panelDragEnd, true);
        const st = panelDrag;
        panelDrag = null;
        if (st && st.preview) st.preview.remove();
        if (!st) return;
        if (!st.active) {
          // простой клик без вытягивания — плашка-подсказка под панелью
          showAddNodeHintPlate();
          return;
        }
        // отпускание над самой панелью (или вне полотна) — блок не ставится
        if (isPointOverPanelFrame(e.clientX, e.clientY)) return;
        if (!isPointOverGraphArea(e.clientX, e.clientY)) return;
        const pos = getGraphPos(e);
        showNewNodeModal(pos.x, pos.y, {
          presetShape: st.shape,
          noConnection: true,
        });
      }

      function startDragNewNode(e, shape) {
        e.preventDefault();
        e.stopPropagation();
        hideAddNodeHintPlate();
        closeNotePopup();
        panelDrag = {
          shape: shape,
          startX: e.clientX,
          startY: e.clientY,
          active: false,
          preview: null,
        };
        window.addEventListener("mousemove", panelDragMove, true);
        window.addEventListener("mouseup", panelDragEnd, true);
      }
      COLOR_NAMES.forEach((colorName) => {
        highlightVisibility[colorName] = true;
      });

      function generateWsId() {
        return 'ws_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);
      }

      function newWorkspace(name, kind) {
        return {
          wsId: generateWsId(),
          name: name || "Пространство " + (state.workspaces.length + 1),
          // v0.5.4: "detail" (деталь, *.gmem) or "assembly" (сборка, *.gmemas)
          kind: kind === "assembly" ? "assembly" : "detail",
          nodes: [],
          edges: [],
          subgraphs: [],
          // v0.5.4: assembly-only data (frames = inserted *.gmem schemes)
          frames: [],
          links: [],
          groups: [],
          // v0.5.11: custom arguments of the scheme/assembly (for the block
          // display filter) — definitions; per-block values live in node.args
          arguments: [],
          // v0.5.13: паттерновые группы раскладки (стопки/ряды/радиусы) —
          // метаданные привязки; позиции блоков остаются в node.x/y
          layoutGroups: [],
          nextId: 1,
          unsaved: false,
          // v0.5.2: deeplink protocol rules { scheme: { handler, exe, args, updatedAt } }
          deeplinkProtocols: {},
          graphTransform: { x: 0, y: 0, scale: 1 },
          ganttConfig: {
            startDate: new Date().toISOString().split("T")[0],
            endDate: new Date(Date.now() + 30 * 86400000)
              .toISOString()
              .split("T")[0],
            zoom: 1,
            scrollY: 0,
            weekStart: 1, // 0 for Sunday, 1 for Monday
            weekendDays: [0, 6], // default Saturday, Sunday
            weekendsEnabled: true, // v0.6.5: выходные можно выключить целиком
            timeMode: "dates" // "dates" | "units" (conditional time units)
          },
          kanbanConfig: {
            columns: [
              { id: "col_1", name: "Не выполнено", color: "red", autoCompleteTodos: false },
              { id: "col_2", name: "В работе", color: "yellow", autoCompleteTodos: false },
              { id: "col_3", name: "Выполнено", color: "green", autoCompleteTodos: true }
            ]
          },
          highlightNotes: {},
          undoBuffer: [],
          undoIndex: -1,
        };
      }

      function ws() {
        return state.workspaces[state.activeWsIndex];
      }

      // v0.5.5: create a new assembly workspace and switch to it.
      // Used by the toolbar button and the startup dialog.
      window.vpCreateAssembly = function () {
        if (typeof saveChatHistory === 'function') saveChatHistory();
        const asm = newWorkspace(
          "Сборка " + (state.workspaces.filter((x) => x.kind === "assembly").length + 1),
          "assembly",
        );
        asm.unsaved = true;
        state.workspaces.push(asm);
        state.activeWsIndex = state.workspaces.length - 1;
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedSubgraph = null;
        if (typeof asmClearSelection === "function") asmClearSelection();
        renderTabs();
        renderGraph();
        renderGantt();
        updatePanel();
        saveState();
        if (typeof loadChatHistory === 'function') loadChatHistory();
        return asm;
      };
      function getGraphPos(e) {
        const svg = document.getElementById("graph-svg");
        const rect = svg.getBoundingClientRect();
        const gt = ws().graphTransform;
        return {
          x: (e.clientX - rect.left - gt.x) / gt.scale,
          y: (e.clientY - rect.top - gt.y) / gt.scale,
        };
      }
      let undoThrottleTimer = null;
      let undoThrottlePending = false;

      function markUnsaved() {
        ws().unsaved = true;
        // v0.5.6: an edit made via the note popup on a block inside an
        // assembly frame also flags that frame (red star on its header)
        if (notePopupFrameRef) notePopupFrameRef.unsaved = true;
        // v0.5.7: edits made through the shared machinery on elements of a
        // scheme inside an assembly flag the OWNING frame (red star on the
        // frame header) and refresh its auto-fitted geometry.
        // Resolved by object identity — root blocks and frame blocks can
        // share ids.
        if (ws().kind === "assembly") {
          const flagObj = (obj) => {
            const scope = findSchemeScopeOfObj(obj);
            if (scope && scope.frame) {
              scope.frame.unsaved = true;
              normalizeFrameGeometry(scope.frame);
            }
          };
          const flagId = (id) => {
            const scope = findSchemeScopeOfId(id);
            if (scope && scope.frame) {
              scope.frame.unsaved = true;
              normalizeFrameGeometry(scope.frame);
            }
          };
          selectedNodes.forEach((id, i) => {
            const ref = selectedNodeRefs[i];
            if (ref) flagObj(ref);
            else flagId(id);
          });
          if (draggingNode && !draggingNode.isSubgraph) flagObj(draggingNode);
          if (selectedEdgeRef) {
            flagObj(selectedEdgeRef);
          } else if (selectedEdge) {
            const ed = getEdgeById(selectedEdge);
            if (ed) { flagObj(ed); }
          }
          if (selectedSubgraphRef) flagObj(selectedSubgraphRef);
          else if (selectedSubgraph) flagId(selectedSubgraph);
        }
        renderTabs();
        // Throttle undo pushes: save at most once per 500ms
        if (!undoThrottlePending) {
          undoThrottlePending = true;
          // Push immediately for the first call, then throttle
          pushUndo();
          undoThrottleTimer = setTimeout(() => {
            undoThrottlePending = false;
          }, 500);
        }
      }

      // ==================== UNDO/REDO ====================
      function getWorkspaceSnapshot(w) {
        // v0.5.5: assemblies snapshot their own data AND root blocks
        // v0.5.13: snapshot включает layoutGroups — отмена/повтор должна
        // откатывать и паттерновые привязки, а не только позиции
        if (w.kind === "assembly") {
          return JSON.stringify({
            nodes: w.nodes, edges: w.edges, subgraphs: w.subgraphs,
            frames: w.frames, links: w.links, groups: w.groups,
            layoutGroups: w.layoutGroups || [],
          });
        }
        return JSON.stringify({
          nodes: w.nodes, edges: w.edges, subgraphs: w.subgraphs,
          layoutGroups: w.layoutGroups || [],
        });
      }

      function pushUndo(meta) {
        const w = ws();
        if (!w) return;
        if (!w.undoBuffer) { w.undoBuffer = []; w.undoIndex = -1; }
        const snapshotData = getWorkspaceSnapshot(w);
        // Don't push if identical to current top
        if (w.undoBuffer.length > 0 && w.undoIndex >= 0) {
          const current = w.undoBuffer[w.undoIndex];
          if (current && current.data === snapshotData) return;
        }
        const snapshot = { data: snapshotData, timestamp: new Date().toISOString(), ...(meta || {}) };
        // If undoIndex is not at the end, truncate future entries
        if (w.undoIndex < w.undoBuffer.length - 1) {
          w.undoBuffer = w.undoBuffer.slice(0, w.undoIndex + 1);
        }
        w.undoBuffer.push(snapshot);
        // Max 10 entries
        if (w.undoBuffer.length > 10) {
          w.undoBuffer.shift();
        }
        w.undoIndex = w.undoBuffer.length - 1;
        updateUndoRedoButtons();
      }

      function restoreFromSnapshot(jsonStr) {
        const w = ws();
        if (!w) return;
        const data = JSON.parse(jsonStr);
        // v0.5.4: assembly snapshots (v0.5.5: with root blocks too)
        if (w.kind === "assembly" && data.frames) {
          w.nodes = data.nodes || [];
          w.edges = data.edges || [];
          w.subgraphs = data.subgraphs || [];
          w.nodes.forEach(n => normalizeNode(n));
          w.edges.forEach(e => normalizeEdge(e));
          w.subgraphs.forEach(s => normalizeSubgraph(s));
          computeNextId(w);
          // v0.5.13: паттерновые группы восстанавливаются из снапшота
          w.layoutGroups = data.layoutGroups || [];
          if (window.VPLayout) window.VPLayout.normalizeGroupsData(w);
          w.frames = data.frames || [];
          w.links = data.links || [];
          w.groups = data.groups || [];
          asmClearSelection();
          renderGraph();
          renderTabs();
          updatePanel();
          return;
        }
        w.nodes = data.nodes || [];
        w.edges = data.edges || [];
        w.subgraphs = data.subgraphs || [];
        w.nodes.forEach(n => normalizeNode(n));
        w.edges.forEach(e => normalizeEdge(e));
        w.subgraphs.forEach(s => normalizeSubgraph(s));
        computeNextId(w);
        // v0.5.13: паттерновые группы восстанавливаются из снапшота
        w.layoutGroups = data.layoutGroups || [];
        if (window.VPLayout) window.VPLayout.normalizeGroupsData(w);
        renderGraph();
        renderGantt();
        updatePanel();
        renderGlobalTodos();
        renderTabs();
      }

      function undo() {
        const w = ws();
        if (!w || !w.undoBuffer) return;
        if (w.undoIndex > 0) {
          w.undoIndex--;
          restoreFromSnapshot(w.undoBuffer[w.undoIndex].data);
          updateUndoRedoButtons();
        }
      }

      function redo() {
        const w = ws();
        if (!w || !w.undoBuffer) return;
        if (w.undoIndex < w.undoBuffer.length - 1) {
          w.undoIndex++;
          restoreFromSnapshot(w.undoBuffer[w.undoIndex].data);
          updateUndoRedoButtons();
        }
      }

      function updateUndoRedoButtons() {
        const w = ws();
        const undoBtn = document.getElementById("btn-undo");
        const redoBtn = document.getElementById("btn-redo");
        if (!undoBtn || !redoBtn) return;
        undoBtn.disabled = !w || !w.undoBuffer || w.undoIndex <= 0;
        redoBtn.disabled = !w || !w.undoBuffer || w.undoIndex >= w.undoBuffer.length - 1;
      }

      // ==================== INIT ====================
      function init() {
        loadState();
        applyTheme();
        // v0.6.5: локализация — язык из настроек (или системный), затем
        // перевод статических элементов [data-i18n]
        if (window.VPI18N) {
          window.VPI18N.setLang(state.language || "auto");
          window.VPI18N.apply(document);
          window.VPI18N.onLangChange(() => {
            window.VPI18N.apply(document);
            if (typeof updateGanttModeButton === "function") updateGanttModeButton();
            if (typeof updateMiniShapeButton === "function") updateMiniShapeButton();
            if (typeof renderAsmTree === "function") renderAsmTree();
            if (typeof updatePanel === "function") updatePanel();
          });
        }
        // v0.6.4: восстановить свёрнутое состояние тулбара и значок
        // «Новый блок» (форма последнего созданного блока)
        try {
          if (window.vpStorage.get("vp_anp_collapsed") === "1") {
            setAddNodePanelCollapsed(true);
          }
        } catch (err) {}
        updateMiniShapeButton();
        // v0.5.7: dynamic CSS for the (extended) highlight palette —
        // highlight-N border/shadow rules for every color in COLOR_MAP
        ensureHighlightStyles();

        const panel = document.getElementById("instructions-panel");
        const btn = document.getElementById("btn-instruction-toggle");
        if (state.showInstructions) {
          panel.classList.remove("instruction-collapsed");
          btn.innerText = "";
        } else {
          panel.classList.add("instruction-collapsed");
          btn.innerText = "i";
        }

        if (state.workspaces.length === 0) {
          state.workspaces.push(newWorkspace());
        }
        if (state.activeWsIndex >= state.workspaces.length)
          state.activeWsIndex = 0;
        // Ensure undo buffer for all workspaces
        state.workspaces.forEach(w => {
          if (!w.undoBuffer) { w.undoBuffer = []; w.undoIndex = -1; }
        });
        renderTabs();
        renderGraph();
        renderGantt();
        // Restore interface mode (graph or kanban)
        if (state.interfaceMode && state.interfaceMode !== "graph") {
          switchInterface(state.interfaceMode);
        }
        setupHighlightManager();
        setupRightPanelResize();
        initAiChat();
        // v0.6.5: сворачиваемые разделы правого меню — обработчики и
        // восстановление сохранённых состояний (треугольники ▼/▶)
        setupRightPanelCollapsers();
        renderGlobalTodos();
        setupSearch();
        // v0.5.11: фильтр блоков (воронка у поиска)
        setupFilter();
        setupEventListeners();
        setupGanttResize();
        setupGanttToggle();
        setupGanttInteractions();
        setupGanttReorder();
        updateUndoRedoButtons();
        // Initialize auto-subgraph checkbox from saved state
        const autoSgCb = document.getElementById("auto-subgraph-cb");
        if (autoSgCb) {
          autoSgCb.checked = state.autoSubgraph || false;
          autoSgCb.addEventListener("change", () => {
            state.autoSubgraph = autoSgCb.checked;
            saveState();
          });
        }
        setTimeout(() => renderGantt(), 100);
      }

      // ==================== THEME ====================
      function applyTheme() {
        document.documentElement.setAttribute("data-theme", state.theme);
        // v0.6.5: кнопка темы заменена общим меню настроек (#app-settings-btn)
      }

      function toggleTheme() {
        state.theme = state.theme === "dark" ? "light" : "dark";
        applyTheme();
        saveState();
        renderGraph();
        renderGantt();
      }

      function toggleInstructions() {
        const panel = document.getElementById("instructions-panel");
        if (panel.classList.contains("instruction-collapsed")) {
          panel.classList.remove("instruction-collapsed");
          document.getElementById("btn-instruction-toggle").innerText = ""; // CSS :before adds 'x'
          state.showInstructions = true;
        } else {
          panel.classList.add("instruction-collapsed");
          document.getElementById("btn-instruction-toggle").innerText = "i";
          state.showInstructions = false;
        }
        saveState();
      }

      // ==================== v0.6.5: ОБЩЕЕ МЕНЮ НАСТРОЕК ПРИЛОЖЕНИЯ ========
      // Одно меню вместо разбросанных настроек: тема, язык, подключение к
      // нейросети + настройки ТЕКУЩЕЙ СХЕМЫ (ось времени даты/у.е., начальное
      // время Ганта, выходные, начальный день недели). Настройки схемы живут
      // в w.ganttConfig и сохраняются в файл схемы.
      const APP_SETTINGS_OVERLAY_ID = "app-settings-overlay";

      // Нормализация ganttConfig из файла/внешних данных — дополняет
      // переданный объект недостающими полями и чистит типы
      function normalizeGanttConfig(gc) {
        const today = new Date().toISOString().split("T")[0];
        const in30 = new Date(Date.now() + 30 * 86400000).toISOString().split("T")[0];
        const src = gc && typeof gc === "object" ? gc : {};
        const out = {
          startDate: typeof src.startDate === "string" ? src.startDate : today,
          endDate: typeof src.endDate === "string" ? src.endDate : in30,
          zoom: typeof src.zoom === "number" ? src.zoom : 1,
          scrollY: typeof src.scrollY === "number" ? src.scrollY : 0,
          weekStart: Number(src.weekStart) === 0 ? 0 : 1,
          weekendDays: Array.isArray(src.weekendDays)
            ? src.weekendDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
            : [0, 6],
          // v0.6.5: включение/выключение выходных дней
          weekendsEnabled: src.weekendsEnabled !== false,
          timeMode: src.timeMode === "units" ? "units" : "dates",
        };
        if (out.weekendDays.length === 0 && out.weekendsEnabled) {
          out.weekendDays = [0, 6];
        }
        return out;
      }

      // ganttConfig для сохранения в файл: настройки времени схемы (раньше
      // писался только { timeMode: "units" } — начальное время и выходные
      // терялись при переоткрытии)
      function exportGanttConfig(w) {
        const gc = w && w.ganttConfig;
        if (!gc) return undefined;
        const norm = normalizeGanttConfig(gc);
        return {
          timeMode: norm.timeMode,
          startDate: norm.startDate,
          endDate: norm.endDate,
          weekStart: norm.weekStart,
          weekendDays: norm.weekendDays,
          weekendsEnabled: norm.weekendsEnabled,
        };
      }

      // Локаль для дат/сортировки — по выбранному языку интерфейса
      function dateLocale() {
        try {
          if (window.VPI18N && typeof window.VPI18N.locale === "function") {
            return window.VPI18N.locale();
          }
        } catch (err) {}
        return "ru-RU";
      }
      // v0.6.5: глобальная — dateLocale используется и в electron-integration.js
      window.dateLocale = dateLocale;

      function openAppSettings() {
        const overlay = document.getElementById(APP_SETTINGS_OVERLAY_ID);
        if (!overlay) return;
        fillAppSettingsForm();
        overlay.classList.add("active");
      }

      function closeAppSettings() {
        const overlay = document.getElementById(APP_SETTINGS_OVERLAY_ID);
        if (overlay) overlay.classList.remove("active");
      }

      function fillAppSettingsForm() {
        const w = ws();
        const gc = w && w.ganttConfig ? w.ganttConfig : {};
        const langSel = document.getElementById("as-lang");
        const themeSel = document.getElementById("as-theme");
        const timeSel = document.getElementById("as-time-mode");
        const startInput = document.getElementById("as-gantt-start");
        const weekendsOn = document.getElementById("as-weekends-on");
        const weekStartSel = document.getElementById("as-week-start");
        if (langSel) langSel.value = state.language || "auto";
        if (themeSel) themeSel.value = state.theme || "light";
        if (timeSel) timeSel.value = gc.timeMode === "units" ? "units" : "dates";
        if (startInput) startInput.value = gc.startDate || "";
        if (weekendsOn) weekendsOn.checked = gc.weekendsEnabled !== false;
        if (weekStartSel) weekStartSel.value = String(gc.weekStart === 0 ? 0 : 1);
        const dayBoxes = document.querySelectorAll(".as-wd-cb");
        const weekendDays = Array.isArray(gc.weekendDays) ? gc.weekendDays : [0, 6];
        dayBoxes.forEach((cb) => {
          cb.checked = weekendDays.indexOf(parseInt(cb.value, 10)) >= 0;
        });
        updateAppSettingsSchemeVisibility();
      }

      // В режиме у.е. дата начала оси не используется — скрываем поле
      function updateAppSettingsSchemeVisibility() {
        const timeSel = document.getElementById("as-time-mode");
        const startField = document.getElementById("as-gantt-start-field");
        if (timeSel && startField) {
          startField.style.display = timeSel.value === "units" ? "none" : "";
        }
        const weekendsOn = document.getElementById("as-weekends-on");
        const dayBox = document.getElementById("as-weekend-days");
        if (weekendsOn && dayBox) {
          dayBox.classList.toggle("disabled", !weekendsOn.checked);
        }
      }

      function setupAppSettingsControls() {
        const overlay = document.getElementById(APP_SETTINGS_OVERLAY_ID);
        if (!overlay) return;
        // Клик по затемнению — закрыть
        overlay.addEventListener("mousedown", (e) => {
          if (e.target === overlay) closeAppSettings();
        });
        const closeBtn = document.getElementById("as-close");
        if (closeBtn) closeBtn.onclick = () => closeAppSettings();
        // Настройки подключения к нейросети — прежний диалог, теперь из меню
        const aiBtn = document.getElementById("as-open-ai-settings");
        if (aiBtn) {
          aiBtn.onclick = () => {
            closeAppSettings();
            if (typeof openAiSettings === "function") openAiSettings();
          };
        }
        const langSel = document.getElementById("as-lang");
        if (langSel) {
          langSel.addEventListener("change", () => {
            state.language = langSel.value;
            saveState();
            if (window.VPI18N) window.VPI18N.setLang(state.language);
          });
        }
        const themeSel = document.getElementById("as-theme");
        if (themeSel) {
          themeSel.addEventListener("change", () => {
            state.theme = themeSel.value === "dark" ? "dark" : "light";
            applyTheme();
            saveState();
            renderGraph();
            renderGantt();
          });
        }
        const timeSel = document.getElementById("as-time-mode");
        if (timeSel) {
          timeSel.addEventListener("change", () => {
            const w = ws();
            if (!w) return;
            w.ganttConfig.timeMode = timeSel.value === "units" ? "units" : "dates";
            markUnsaved();
            saveState();
            updateGanttModeButton();
            renderGraph();
            renderGantt();
            updatePanel();
            if (state.interfaceMode === "kanban") renderKanban();
            updateAppSettingsSchemeVisibility();
          });
        }
        const startInput = document.getElementById("as-gantt-start");
        if (startInput) {
          startInput.addEventListener("change", () => {
            const w = ws();
            if (!w || !startInput.value) return;
            w.ganttConfig.startDate = startInput.value;
            markUnsaved();
            renderGantt();
            saveState();
          });
        }
        const weekendsOn = document.getElementById("as-weekends-on");
        if (weekendsOn) {
          weekendsOn.addEventListener("change", () => {
            const w = ws();
            if (!w) return;
            w.ganttConfig.weekendsEnabled = weekendsOn.checked;
            updateAppSettingsSchemeVisibility();
            markUnsaved();
            saveState();
            renderGantt();
            if (state.interfaceMode === "kanban") renderKanban();
          });
        }
        document.querySelectorAll(".as-wd-cb").forEach((cb) => {
          cb.addEventListener("change", () => {
            const w = ws();
            if (!w) return;
            const days = [];
            document.querySelectorAll(".as-wd-cb").forEach((c) => {
              if (c.checked) days.push(parseInt(c.value, 10));
            });
            w.ganttConfig.weekendDays = days;
            markUnsaved();
            saveState();
            renderGantt();
            if (state.interfaceMode === "kanban") renderKanban();
          });
        });
        const weekStartSel = document.getElementById("as-week-start");
        if (weekStartSel) {
          weekStartSel.addEventListener("change", () => {
            const w = ws();
            if (!w) return;
            w.ganttConfig.weekStart = parseInt(weekStartSel.value, 10) === 0 ? 0 : 1;
            markUnsaved();
            saveState();
            renderGantt();
            if (state.interfaceMode === "kanban") renderKanban();
          });
        }
      }

      // ==================== PERSISTENCE ====================
      // v0.5.1 (enterprise data mode): workspaces are no longer persisted.
      // Scheme data lives only in files on disk, opened/saved
      // explicitly by the user. v0.5.2: lightweight preferences (theme,
      // instructions, auto-subgraph, interface mode, highlights) are kept
      // in the on-disk storage (vpStorage -> userData JSON file),
      // NOT in the browser localStorage.
      function saveState() {
        try {
          const stateCopy = JSON.parse(JSON.stringify(state));
          delete stateCopy.workspaces;
          delete stateCopy.activeWsIndex;
          window.vpStorage.set("planner_state", JSON.stringify(stateCopy));
        } catch (e) {
          console.warn("Save failed", e);
        }
      }

      function showToast(message, duration) {
        duration = duration || 2500;
        const container = document.getElementById("toast-container");
        if (!container) return;
        const el = document.createElement("div");
        el.className = "toast-msg";
        el.textContent = message;
        container.appendChild(el);
        requestAnimationFrame(() => { el.classList.add("show"); });
        setTimeout(() => {
          el.classList.remove("show");
          setTimeout(() => el.remove(), 300);
        }, duration);
      }

      function loadState() {
        try {
          let d;
          try {
            d = window.vpStorage.get("planner_state");
          } catch (storageErr) {
            console.warn("Storage access failed, clearing corrupted data:", storageErr);
            try { window.vpStorage.remove("planner_state"); } catch(e) {}
            return;
          }
          if (d) {
            let parsed;
            try {
              parsed = JSON.parse(d);
            } catch (parseErr) {
              console.warn("Failed to parse planner_state, clearing corrupted data:", parseErr);
              try { window.vpStorage.remove("planner_state"); } catch(e) {}
              return;
            }
            // v0.5.1: only preferences are restored from the storage.
            // Workspaces are deliberately NOT restored - they are opened
            // from files on disk via the startup dialog. Old saves with
            // embedded workspaces are ignored.
            state.theme = parsed.theme || "light";
            // v0.6.5: язык интерфейса
            state.language = parsed.language || "auto";
            state.showInstructions = parsed.showInstructions !== false;
            state.autoSubgraph = parsed.autoSubgraph === true;
            state.interfaceMode = parsed.interfaceMode || "graph";
            highlightVisibility = parsed.highlightVisibility || {};
            // Migrate old Russian color name keys and hex keys to English name keys
            Object.keys(COLOR_ALIASES).forEach((ruName) => {
              const enName = COLOR_ALIASES[ruName];
              if (highlightVisibility[ruName] !== undefined && highlightVisibility[enName] === undefined) {
                highlightVisibility[enName] = highlightVisibility[ruName];
                delete highlightVisibility[ruName];
              }
            });
            COLOR_NAMES.forEach((colorName) => {
              if (highlightVisibility[colorName] === undefined)
                highlightVisibility[colorName] = true;
              // Clean up old hex keys
              const hex = COLOR_MAP[colorName];
              if (highlightVisibility[hex] !== undefined) {
                delete highlightVisibility[hex];
              }
            });
          }
        } catch (e) {
          console.warn("Load failed", e);
        }
      }

      // ==================== TABS ====================
      let tabDragSourceIndex = null;
      function renderTabs() {
        const c = document.getElementById("tabs-container");
        c.innerHTML = "";
        state.workspaces.forEach((w, i) => {
          const t = document.createElement("div");
          t.className = "tab" + (i === state.activeWsIndex ? " active" : "");
          t.draggable = true;
          t.dataset.tabIndex = i;
          let fileIcon = "";
          const wsFileHandle = workspaceFileHandles[w.wsId];
          const TT = window.VPI18N ? window.VPI18N.t : (s) => s;
          if (wsFileHandle && wsFileHandle.name) {
            // v0.6.4: значок папки — клик открывает папку файла схемы в проводнике
            fileIcon = `<span class="tab-file-icon" data-ws-idx="${i}" title="${TT("Открыть папку с файлом схемы")}">📁</span>`;
          }
          // v0.5.4: assemblies get a distinct tab icon
          const asmIcon = w.kind === "assembly" ? `<span class="tab-asm-icon" title="${TT("Сборка (*.gmemas)")}">▣</span>` : "";
          // v0.6.4: имя вкладки = имя файла схемы (раньше вкладка жила своей
          // жизнью — наследие браузерных сохранений в localStorage). Для схемы,
          // привязанной к файлу, вкладка всегда показывает имя файла.
          const wsFilePath = (window.vpWorkspacePaths || {})[w.wsId] || (wsFileHandle && wsFileHandle.path) || "";
          const wsFileBase = wsFilePath
            ? String(wsFilePath).split(/[\\/]/).pop().replace(/\.(gmem|gmemas|json)$/i, "")
            : (wsFileHandle && wsFileHandle.name ? String(wsFileHandle.name).replace(/\.(gmem|gmemas|json)$/i, "") : "");
          const tabTitle = wsFileBase
            ? TT("Имя вкладки = имя файла схемы (переименование — через «Сохранить как»")
            : TT("Двойной клик для переименования");
          const tabName = wsFileBase || w.name;
          t.innerHTML = `${asmIcon}${fileIcon}<span class="tab-name" title="${tabTitle}">${tabName}</span>${w.unsaved ? '<span class="unsaved">*</span>' : ""}<span class="close-tab" data-idx="${i}">✕</span>`;
          // v0.5.9: click/dblclick are bound to the WHOLE tab. The previous
          // selector-based binding grabbed the first span matching
          // "span:not(.close-tab):not(.unsaved):not(.tab-file-icon)" — for
          // assembly tabs that was the ▣ icon span (it has none of those
          // classes), so clicking the tab NAME did nothing and it was
          // impossible to switch back to an assembly tab.
          t.addEventListener("click", (e) => {
            if (e.target.closest && e.target.closest(".close-tab")) return;
            switchWorkspace(i);
          });
          t.addEventListener("dblclick", (e) => {
            if (e.target.closest && e.target.closest(".close-tab")) return;
            e.stopPropagation();
            // v0.6.4: у схемы, привязанной к файлу, имя вкладки = имя файла —
            // переименование вкладки отключено (имя меняется «Сохранить как»)
            const boundPath = (window.vpWorkspacePaths || {})[w.wsId] ||
              (workspaceFileHandles[w.wsId] && workspaceFileHandles[w.wsId].path);
            if (boundPath) {
              showToast("Название вкладки совпадает с именем файла схемы. Переименуйте файл через «Сохранить как…»", 4500);
              return;
            }
            const nameSpan = t.querySelector(".tab-name");
            const input = document.createElement("input");
            input.value = w.name;
            input.style.cssText =
              "background:var(--bg-input);color:var(--text-primary);border:1px solid var(--accent);font-size:12px;padding:2px;border-radius:2px;outline:none;line-height:1;width:100px;";
            const finishRename = () => {
              const newName = input.value.trim();
              if (newName && newName !== w.name) {
                w.name = newName;
                markUnsaved();
              }
              renderTabs();
            };
            input.onblur = finishRename;
            input.onkeydown = (ev) => {
              if (ev.key === "Enter") finishRename();
              else if (ev.key === "Escape") renderTabs();
            };
            if (nameSpan) nameSpan.replaceWith(input);
            input.focus();
          });
          t.querySelector(".close-tab").onclick = (e) => {
            e.stopPropagation();
            closeWorkspace(i);
          };
          // v0.5.4: tab context menu - insert *.gmem into an assembly
          t.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            showTabContextMenu(e.clientX, e.clientY, i);
          });
          // v0.6.4: значок папки — клик открывает папку файла схемы в
          // проводнике (shell.showItemInFolder через main-процесс)
          const fileIconEl = t.querySelector(".tab-file-icon");
          if (fileIconEl) {
            fileIconEl.addEventListener("click", async (e) => {
              e.stopPropagation();
              const p = (window.vpWorkspacePaths || {})[w.wsId] ||
                (workspaceFileHandles[w.wsId] && workspaceFileHandles[w.wsId].path);
              if (!p) {
                showToast("Схема ещё не сохранена в файл");
                return;
              }
              const nat = window.vpNative;
              if (!nat || typeof nat.revealInFolder !== "function") {
                showToast("Открытие папки доступно в настольной версии");
                return;
              }
              try {
                await nat.revealInFolder(p);
              } catch (err) {
                showToast("Не удалось открыть папку: " + (err && err.message ? err.message : err));
              }
            });
            // Tooltip on long hover — путь к файлу схемы
            let tooltipTimer = null;
            let tooltipEl = null;
            fileIconEl.addEventListener("mouseenter", () => {
              tooltipTimer = setTimeout(() => {
                const fh = workspaceFileHandles[w.wsId];
                const p = (window.vpWorkspacePaths || {})[w.wsId] || (fh && fh.path);
                if (fh && (fh.name || p)) {
                  tooltipEl = document.createElement("div");
                  tooltipEl.className = "tab-file-tooltip";
                  tooltipEl.innerHTML = `<span style="color:var(--accent); font-weight:bold;">Файл схемы:</span> <span style="font-family:monospace; margin-left:4px;">${p || fh.name}</span>`;
                  document.body.appendChild(tooltipEl);
                  
                  const rect = fileIconEl.getBoundingClientRect();
                  tooltipEl.style.left = (rect.left + rect.width / 2 - tooltipEl.offsetWidth / 2) + "px";
                  tooltipEl.style.top = (rect.bottom + 6) + "px";
                }
              }, 150);
            });
            fileIconEl.addEventListener("mouseleave", () => {
              clearTimeout(tooltipTimer);
              if (tooltipEl) { tooltipEl.remove(); tooltipEl = null; }
            });
          }
          // Drag to reorder tabs
          t.addEventListener("dragstart", (e) => {
            tabDragSourceIndex = i;
            t.classList.add("dragging");
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", String(i));
          });
          t.addEventListener("dragend", () => {
            t.classList.remove("dragging");
            tabDragSourceIndex = null;
            // Remove all drag-over classes
            c.querySelectorAll(".tab").forEach(tab => {
              tab.classList.remove("drag-over-left", "drag-over-right");
            });
          });
          t.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (tabDragSourceIndex === null || tabDragSourceIndex === i) return;
            const rect = t.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            t.classList.remove("drag-over-left", "drag-over-right");
            if (e.clientX < midX) {
              t.classList.add("drag-over-left");
            } else {
              t.classList.add("drag-over-right");
            }
          });
          t.addEventListener("dragleave", () => {
            t.classList.remove("drag-over-left", "drag-over-right");
          });
          t.addEventListener("drop", (e) => {
            e.preventDefault();
            t.classList.remove("drag-over-left", "drag-over-right");
            if (tabDragSourceIndex === null || tabDragSourceIndex === i) return;
            const rect = t.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            let targetIndex = i;
            if (e.clientX >= midX && tabDragSourceIndex < i) targetIndex = i;
            else if (e.clientX < midX && tabDragSourceIndex > i) targetIndex = i;
            else if (e.clientX >= midX) targetIndex = i;
            else targetIndex = i;
            // Perform the reorder
            const movedWs = state.workspaces.splice(tabDragSourceIndex, 1)[0];
            // Adjust target index after removal
            if (tabDragSourceIndex < targetIndex) targetIndex--;
            const insertIdx = e.clientX < midX ? targetIndex : targetIndex + 1;
            state.workspaces.splice(insertIdx, 0, movedWs);
            // Update activeWsIndex
            if (state.activeWsIndex === tabDragSourceIndex) {
              state.activeWsIndex = insertIdx;
            } else if (tabDragSourceIndex < state.activeWsIndex && insertIdx >= state.activeWsIndex) {
              state.activeWsIndex--;
            } else if (tabDragSourceIndex > state.activeWsIndex && insertIdx <= state.activeWsIndex) {
              state.activeWsIndex++;
            }
            tabDragSourceIndex = null;
            renderTabs();
            saveState();
          });
          c.appendChild(t);
        });
      }

      function switchWorkspace(idx) {
        if (idx === state.activeWsIndex) return;
        // Save chat history of current workspace before switching
        if (typeof saveChatHistory === 'function') saveChatHistory();
        state.activeWsIndex = idx;
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedSubgraph = null;
        // v0.5.4: reset assembly selection too
        if (typeof asmClearSelection === "function") asmClearSelection();
        // v0.5.9: a scheme tab whose file was re-saved from an assembly is
        // rebuilt on switch (if the tab itself carries no unsaved edits)
        const targetWs = state.workspaces[idx];
        if (targetWs && targetWs.staleFromDisk) {
          if (!targetWs.unsaved) {
            rebuildWorkspaceTabFromDisk(
              targetWs,
              "Схема «" + targetWs.name + "» перестроена из файла (изменена в сборке)",
            );
          } else {
            showToast(
              "Схема «" + targetWs.name + "» изменена в сборке; во вкладке есть несохранённые изменения",
              5000,
            );
          }
        }
        renderTabs();
        renderGraph();
        renderGantt();
        // v0.5.4: refresh assembly frames from disk (details may have been edited)
        if (ws() && ws().kind === "assembly" && typeof refreshAssemblyFrames === "function") {
          refreshAssemblyFrames();
        }
        updatePanel();
        updateUndoRedoButtons();
        saveState();
        // Load chat history of the new workspace
        if (typeof loadChatHistory === 'function') loadChatHistory();
      }

      function closeWorkspace(idx) {
        if (state.workspaces.length <= 1) return;
        const w = state.workspaces[idx];
        const performClose = () => {
          // Remove chat history for this workspace
          if (w.wsId) {
            try { window.vpStorage.remove("planner_ai_chat_" + w.wsId); } catch(e) {}
            delete workspaceFileHandles[w.wsId];
          }
          state.workspaces.splice(idx, 1);
          if (state.activeWsIndex >= state.workspaces.length)
            state.activeWsIndex = state.workspaces.length - 1;
          if (state.activeWsIndex > idx) state.activeWsIndex--;
          selectedNodes = [];
          selectedNodeRefs = [];
          selectedEdge = null;
          selectedSubgraph = null;
          renderTabs();
          renderGraph();
          renderGantt();
          updatePanel();
          saveState();
          // Load chat history of the now-active workspace
          if (typeof loadChatHistory === 'function') loadChatHistory();
        };
        if (!w.unsaved) {
          performClose();
          return;
        }
        // v0.5.3: in-app modal instead of the native confirm() dialog
        // (which steals keyboard focus and does not return it)
        const msg = `"${w.name}" имеет несохранённые изменения. Закрыть?`;
        if (typeof window.vpCloseWarning === "function") {
          window
            .vpCloseWarning({
              text: msg,
              confirmText: "Закрыть без сохранения",
            })
            .then((ok) => {
              if (ok) performClose();
            });
        } else if (confirm(msg)) {
          performClose();
        }
      }

      // ==================== NODES ====================
      function addNode(shape) {
        const w = ws();
        const gt = w.graphTransform;
        const ga = document.getElementById("graph-area");
        const rect = ga.getBoundingClientRect();
        const cx = (rect.width / 2 - gt.x) / gt.scale;
        const cy = (rect.height / 2 - gt.y) / gt.scale;
        const cb = document.getElementById("gantt-def-" + shape);
        const inGantt = cb ? cb.checked : true;
        const node = createDefaultNode(shape, cx + (Math.random() - 0.5) * 100, cy + (Math.random() - 0.5) * 100, inGantt);
        node.id = "n" + w.nextId++;
        node.name = "Задача " + w.nextId;
        const lastNode =
          w.nodes.length > 0 ? w.nodes[w.nodes.length - 1] : null;
        if (lastNode) {
          node.ganttStart = lastNode.ganttStart + lastNode.ganttDuration;
        }
        w.nodes.push(node);
        markUnsaved();
        renderGraph();
        renderGantt();
        selectSingleNode(node.id);
      }

      // ==================== v0.5.7: SCHEME SCOPE ====================
      // Blocks inside assembly (*.gmemas) frames live in their own scheme
      // (frame.data). Instead of a second, simplified renderer, ALL shared
      // scheme machinery (selection, dragging, linking, search, editors,
      // properties panel) resolves elements through these scope helpers,
      // so a block inside a frame behaves exactly like a block of a normal
      // *.gmem scheme — coordinates are simply relative to the frame.
      // A scope = { frame: fr|null, data: {nodes,edges,subgraphs,...} }
      // frame === null means the scheme is the workspace root itself.
      function findSchemeScopeOfId(id) {
        const w = ws();
        if (!w || id == null) return null;
        if (
          (w.nodes || []).some((n) => n.id === id) ||
          (w.edges || []).some((e) => e.id === id) ||
          (w.subgraphs || []).some((s) => s.id === id) ||
          // v0.5.8: cross-scheme links of the assembly root are scheme
          // elements too (selectable/editable like normal edges)
          (w.links || []).some((l) => l.id === id)
        ) {
          return { frame: null, data: w };
        }
        const visit = (frames) => {
          for (const fr of frames) {
            const d = fr.data;
            if (!d) continue;
            if (
              (d.nodes || []).some((n) => n.id === id) ||
              (d.edges || []).some((e) => e.id === id) ||
              (d.subgraphs || []).some((s) => s.id === id)
            ) {
              return { frame: fr, data: d };
            }
            if (d.frames && d.frames.length) {
              const r = visit(d.frames);
              if (r) return r;
            }
          }
          return null;
        };
        return visit(w.frames || []);
      }

      function schemeScopeOfNodeObj(node) {
        // v0.5.7: identity first (robust against duplicated ids between
        // root and frame schemes); id lookup as a fallback
        const byObj = findSchemeScopeOfObj(node);
        if (byObj) return byObj;
        return node && node.id != null ? findSchemeScopeOfId(node.id) : null;
      }

      // Event point in the coordinate space of the scheme that owns `node`
      // (frame-relative for frame blocks, absolute graph coords otherwise)
      function schemePosForNodeObj(node, e) {
        const pos = getGraphPos(e);
        const scope = schemeScopeOfNodeObj(node);
        if (scope && scope.frame) return asmContentPoint(scope.frame, pos.x, pos.y);
        return pos;
      }

      // Scheme coordinates -> absolute graph coordinates (assembly canvas)
      function schemeAbsPointForScope(scope, x, y) {
        if (scope && scope.frame) return asmAbsolutePoint(scope.frame, x, y);
        return { x, y };
      }

      // Free id inside a frame's scheme data (frame files carry no nextId)
      function nextScopedSchemeId(data, prefix) {
        let max = 0;
        (data.nodes || []).concat(data.edges || []).forEach((x) => {
          const m = new RegExp("^" + prefix + "(\\d+)$").exec(String(x.id || ""));
          if (m) max = Math.max(max, parseInt(m[1], 10));
        });
        return prefix + (max + 1);
      }

      // DOM group of a node — root OR inside a frame (scope-matched)
      function findNodeGroupForNode(node) {
        const svg = document.getElementById("graph-svg");
        if (!svg || !node || node.id == null) return null;
        const list = svg.querySelectorAll(
          '.node-group[data-node-id="' + node.id + '"]',
        );
        const scope = schemeScopeOfNodeObj(node);
        for (let i = 0; i < list.length; i++) {
          const frEl = list[i].closest("[data-frame-id]");
          if (scope && scope.frame) {
            if (frEl && frEl.getAttribute("data-frame-id") === scope.frame.id) {
              return list[i];
            }
          } else if (!frEl) {
            return list[i];
          }
        }
        return null;
      }

      function getNodeById(id) {
        const scope = findSchemeScopeOfId(id);
        return scope ? scope.data.nodes.find((n) => n.id === id) || null : null;
      }
      function getEdgeById(id) {
        const scope = findSchemeScopeOfId(id);
        return scope ? scope.data.edges.find((e) => e.id === id) || null : null;
      }
      function getSubgraphById(id) {
        const scope = findSchemeScopeOfId(id);
        return scope ? scope.data.subgraphs.find((s) => s.id === id) || null : null;
      }

      // v0.5.7: findRootNodeGroupById removed — findNodeGroupForNode (scope
      // matched, works for root blocks AND frame blocks) replaced it.

      function getNodeShapePath(shape) {
        if (shape === "note") return ""; // Note blocks render differently
        const w = NODE_W, h = NODE_H;
        const hw = w / 2,
          hh = h / 2;
        switch (shape) {
          case "rect":
            return `M${-hw},${-hh} L${hw},${-hh} L${hw},${hh} L${-hw},${hh} Z`;
          case "rnd": {
            const r = Math.min(hw, hh) * 0.3;
            return `M${-hw + r},${-hh} L${hw - r},${-hh} Q${hw},${-hh} ${hw},${-hh + r} L${hw},${hh - r} Q${hw},${hh} ${hw - r},${hh} L${-hw + r},${hh} Q${-hw},${hh} ${-hw},${hh - r} L${-hw},${-hh + r} Q${-hw},${-hh} ${-hw + r},${-hh} Z`;
          }
          case "dia":
            return `M0,${-hh} L${hw},0 L0,${hh} L${-hw},0 Z`;
          case "cir": {
            const r = Math.max(hw, hh);
            return `M${-r},0 A${r},${r} 0 1,0 ${r},0 A${r},${r} 0 1,0 ${-r},0`;
          }
          case "sta": {
            const r = hh;
            return `M${-hw + r},${-hh} L${hw - r},${-hh} A${r},${r} 0 0,1 ${hw - r},${hh} L${-hw + r},${hh} A${r},${r} 0 0,1 ${-hw + r},${-hh} Z`;
          }
          case "hex": {
            const q = hw * 0.5;
            return `M${-hw + q},${-hh} L${hw - q},${-hh} L${hw},0 L${hw - q},${hh} L${-hw + q},${hh} L${-hw},0 Z`;
          }
          case "par": {
            const s = hw * 0.25;
            return `M${-hw + s},${-hh} L${hw + s},${-hh} L${hw - s},${hh} L${-hw - s},${hh} Z`;
          }
          default:
            return `M${-hw},${-hh} L${hw},${-hh} L${hw},${hh} L${-hw},${hh} Z`;
        }
      }

      function getNodeBounds(node) {
        // v0.5.8: virtual rectangles of cross-scheme link endpoints — a link
        // dropped on a frame (not on a block) connects to the frame body.
        // The virtual node carries an explicit absolute rect.
        if (node && node._vpVirtualRect) {
          const r = node._vpVirtualRect;
          return {
            x: r.x,
            y: r.y,
            w: r.w,
            h: r.h,
            cx: r.x + r.w / 2,
            cy: r.y + r.h / 2,
          };
        }
        // Notes are anchored at their TOP-LEFT corner: node.x/node.y is the
        // corner, the body extends right/down (spine shares the same corner)
        if (node.shape === "note" && node.noteCollapsed) {
          return {
            x: node.x,
            y: node.y,
            w: NOTE_SPINE_W,
            h: NOTE_SPINE_H,
            cx: node.x + NOTE_SPINE_W / 2,
            cy: node.y + NOTE_SPINE_H / 2,
          };
        }
        if (node.shape === "note" && node.w && node.h) {
          return {
            x: node.x,
            y: node.y,
            w: node.w,
            h: node.h,
            cx: node.x + node.w / 2,
            cy: node.y + node.h / 2,
          };
        }
        let hw = NODE_W / 2,
          hh = NODE_H / 2;
        if (node.shape === "cir") {
          hw = hh = Math.max(NODE_W, NODE_H) / 2;
        }
        return {
          x: node.x - hw,
          y: node.y - hh,
          w: hw * 2,
          h: hh * 2,
          cx: node.x,
          cy: node.y,
        };
      }

      // Get port connection size for a node.
      // Notes: ALL incoming/outgoing connections are drawn to the note's
      // top-left corner (its anchor point) — a deliberate "crutch" so links
      // survive collapsing the note into a spine.
      function getNodePortBounds(node) {
        // v0.5.8: virtual frame rectangles connect on their border
        if (node && node._vpVirtualRect) return getNodeBounds(node);
        if (node.shape === "note") {
          return { x: node.x, y: node.y, w: 0, h: 0, cx: node.x, cy: node.y };
        }
        return getNodeBounds(node);
      }

      function getNodePort(node, targetX, targetY) {
        const b = getNodePortBounds(node);
        const cx = b.cx,
          cy = b.cy;
        const dx = targetX - cx,
          dy = targetY - cy;
        let hw = b.w / 2,
          hh = b.h / 2;
        if (dx === 0 && dy === 0) return { x: cx + hw, y: cy };

        const absDx = Math.abs(dx),
          absDy = Math.abs(dy);
        let t = Math.min(hw / absDx, hh / absDy); // default rect bounding

        if (node.shape === "cir") {
          const r = Math.max(hw, hh);
          const dist = Math.sqrt(dx * dx + dy * dy);
          t = r / dist;
        } else if (node.shape === "dia") {
          t = 1 / (absDx / (hw + 10) + absDy / hh); // +10 to match svg visual roughly
        } else if (node.shape === "hex") {
          // Math approximation for hexagon
          const hexW = hw - 10;
          if (absDx * hh + absDy * hw <= hw * hh) {
            // inside inner diamond, use bounding
          } else {
            t = Math.min(hw / absDx, hh / absDy);
          }
        }

        return { x: cx + dx * t, y: cy + dy * t };
      }

      // ==================== SELECTION ====================
      // v0.5.7: selection keeps object references in parallel with ids so
      // blocks of assembly frames with ids colliding with root ids ("n1",
      // "e1", ...) stay unambiguous.
      function selectSingleNode(id, ref) {
        ctrlDragPanelNode = null;
        selectedNodes = [id];
        selectedNodeRefs = [ref || getNodeById(id) || null];
        selectedEdge = null;
        selectedEdgeRef = null;
        selectedSubgraph = null;
        selectedSubgraphRef = null;
        renderGraph();
        renderGantt();
        updatePanel();
        updateSelectionInfo();
      }

      function toggleNodeSelection(id, shiftKey, ref) {
        ctrlDragPanelNode = null;
        if (shiftKey) {
          const idx = selectedNodes.indexOf(id);
          if (idx >= 0) {
            selectedNodes.splice(idx, 1);
            selectedNodeRefs.splice(idx, 1);
          } else {
            selectedNodes.push(id);
            selectedNodeRefs.push(ref || getNodeById(id) || null);
          }
        } else {
          selectedNodes = [id];
          selectedNodeRefs = [ref || getNodeById(id) || null];
        }
        selectedEdge = null;
        selectedEdgeRef = null;
        selectedSubgraph = null;
        selectedSubgraphRef = null;
        renderGraph();
        renderGantt();
        updatePanel();
        updateSelectionInfo();
        updateSubgraphButton();
      }

      function selectEdge(id, ref) {
        ctrlDragPanelNode = null;
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = id;
        selectedEdgeRef = ref || getEdgeById(id) || null;
        selectedSubgraph = null;
        selectedSubgraphRef = null;
        renderGraph();
        renderGantt();
        updatePanel();
        updateSelectionInfo();
      }

      function selectSubgraph(id, ref) {
        ctrlDragPanelNode = null;
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedEdgeRef = null;
        selectedSubgraph = id;
        selectedSubgraphRef = ref || getSubgraphById(id) || null;
        renderGraph();
        renderGantt();
        updatePanel();
        updateSelectionInfo();
      }

      function clearSelection() {
        ctrlDragPanelNode = null;
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedEdgeRef = null;
        selectedSubgraph = null;
        selectedSubgraphRef = null;
        // v0.5.8: the frame selection belongs to the same selection model —
        // clicking the empty canvas clears it as well
        if (ws() && ws().kind === "assembly") asmClearSelection();
        renderGraph();
        renderGantt();
        updatePanel();
        updateSelectionInfo();
        updateSubgraphButton();
      }

      // v0.5.7: identity-based resolvers for the shared selection state.
      // A ref that no longer belongs to the current workspace (tab switch,
      // undo/redo restore) is treated as stale and the id fallback runs.
      function getSelectedNode() {
        if (selectedNodeRefs.length > 0 && selectedNodeRefs[0]) {
          if (findSchemeScopeOfObj(selectedNodeRefs[0])) return selectedNodeRefs[0];
        }
        return selectedNodes.length > 0 ? getNodeById(selectedNodes[0]) : null;
      }
      function getSelectedEdge() {
        if (selectedEdgeRef && findSchemeScopeOfObj(selectedEdgeRef)) {
          return selectedEdgeRef;
        }
        return selectedEdge ? getEdgeById(selectedEdge) : null;
      }
      function getSelectedSubgraph() {
        if (selectedSubgraphRef && findSchemeScopeOfObj(selectedSubgraphRef)) {
          return selectedSubgraphRef;
        }
        return selectedSubgraph ? getSubgraphById(selectedSubgraph) : null;
      }
      // Scope of an element resolved by OBJECT IDENTITY (robust against
      // duplicated ids between the assembly root and frame schemes)
      function findSchemeScopeOfObj(obj) {
        const w = ws();
        if (!w || !obj || typeof obj !== "object") return null;
        if (
          (w.nodes || []).includes(obj) ||
          (w.edges || []).includes(obj) ||
          (w.subgraphs || []).includes(obj) ||
          // v0.5.8: a selected cross-scheme link resolves like any other
          // scheme element of the assembly root
          (w.links || []).includes(obj)
        ) {
          return { frame: null, data: w };
        }
        const visit = (frames) => {
          for (const fr of frames) {
            const d = fr.data;
            if (!d) continue;
            if (
              (d.nodes || []).includes(obj) ||
              (d.edges || []).includes(obj) ||
              (d.subgraphs || []).includes(obj)
            ) {
              return { frame: fr, data: d };
            }
            if (d.frames && d.frames.length) {
              const r = visit(d.frames);
              if (r) return r;
            }
          }
          return null;
        };
        return visit(w.frames || []);
      }

      function updateSelectionInfo() {
        const el = document.getElementById("selection-info");
        if (selectedNodes.length > 1) {
          el.style.display = "block";
          el.textContent = `Выделено нод: ${selectedNodes.length}`;
        } else {
          el.style.display = "none";
        }
      }

      function updateSubgraphButton() {
        // v0.6.4: синхронно обновляется и кнопка в свёрнутом тулбаре
        const btn = document.getElementById("btn-add-subgraph");
        const miniBtn = document.getElementById("anp-mini-subgraph");
        // v0.5.11: кнопка неактивна, пока не выделено два и более блоков
        const ok = selectedNodes.length >= 2;
        if (btn) {
          btn.disabled = !ok;
          if (ok) {
            btn.classList.add("subgraph-bright");
          } else {
            btn.classList.remove("subgraph-bright");
          }
        }
        if (miniBtn) {
          miniBtn.disabled = !ok;
          if (ok) {
            miniBtn.classList.add("subgraph-bright");
          } else {
            miniBtn.classList.remove("subgraph-bright");
          }
        }
      }

      // ==================== SUBGRAPHS ====================
      function addSubgraph() {
        const w = ws();
        const sg = {
          id: "sg" + w.nextId++,
          name: "Сабграф " + w.nextId,
          nodeIds: [],
          collapsed: false,
          fill: null,
        };

        // If multiple nodes selected, add them to subgraph
        if (selectedNodes.length > 1) {
          selectedNodes.forEach((nid) => {
            const node = getNodeById(nid);
            if (node) {
              if (node.subgraphId) {
                const oldSg = getSubgraphById(node.subgraphId);
                if (oldSg)
                  oldSg.nodeIds = oldSg.nodeIds.filter((id) => id !== nid);
              }
              node.subgraphId = sg.id;
              sg.nodeIds.push(nid);
            }
          });
        }

        w.subgraphs.push(sg);
        markUnsaved();
        renderGraph();
        selectSubgraph(sg.id, sg);
      }

      function toggleSubgraph(sgId) {
        const sg = getSubgraphById(sgId);
        if (!sg) return;
        sg.collapsed = !sg.collapsed;
        markUnsaved();
        renderGraph();
        renderGantt();
      }

      // v0.5.7: nodeRef — the node object; the subgraph is resolved in the
      // node's OWN scheme (identity-based, collision-safe)
      function addNodeToSubgraph(nodeId, sgId, nodeRef) {
        const node = nodeRef || getNodeById(nodeId);
        if (!node) return;
        const scope = findSchemeScopeOfObj(node);
        const data = scope ? scope.data : ws();
        const sg = (data.subgraphs || []).find((s) => s.id === sgId) ||
          (scope ? null : getSubgraphById(sgId));
        if (!node || !sg) return;
        if (node.subgraphId) {
          const oldSg = (data.subgraphs || []).find((s) => s.id === node.subgraphId);
          if (oldSg)
            oldSg.nodeIds = oldSg.nodeIds.filter((id) => id !== nodeId);
        }
        node.subgraphId = sgId;
        if (!sg.nodeIds.includes(nodeId)) sg.nodeIds.push(nodeId);
        if (scope && scope.frame) {
          scope.frame.unsaved = true;
          normalizeFrameGeometry(scope.frame);
        }
        markUnsaved();
        renderGraph();
        updatePanel();
      }

      function removeNodeFromSubgraph(nodeId, nodeRef) {
        const node = nodeRef || getNodeById(nodeId);
        if (!node || !node.subgraphId) return;
        const scope = findSchemeScopeOfObj(node);
        const data = scope ? scope.data : ws();
        const sg = (data.subgraphs || []).find((s) => s.id === node.subgraphId);
        if (sg) sg.nodeIds = sg.nodeIds.filter((id) => id !== nodeId);
        node.subgraphId = null;
        if (scope && scope.frame) {
          scope.frame.unsaved = true;
          normalizeFrameGeometry(scope.frame);
        }
        markUnsaved();
        renderGraph();
        updatePanel();
      }

      // ==================== EDGES ====================
      // v0.5.7: scope-aware — an edge between blocks of a scheme inside an
      // assembly is created in THAT scheme (frame.data.edges).
      // fromRef/toRef = node objects (identity-based, collision-safe)
      function addEdge(fromId, toId, fromRef, toRef) {
        const srcScope = fromRef
          ? findSchemeScopeOfObj(fromRef) || findSchemeScopeOfId(fromId)
          : findSchemeScopeOfId(fromId);
        const data = srcScope ? srcScope.data : ws();
        const existing = (data.edges || []).find(
          (e) =>
            (e.from === fromId && e.to === toId) ||
            (e.from === toId && e.to === fromId),
        );
        if (existing) return existing;
        const edge = {
          id: srcScope && srcScope.frame
            ? nextScopedSchemeId(data, "e")
            : "e" + ws().nextId++,
          from: fromId,
          to: toId,
          label: "",
          arrowStart: "none",
          arrowEnd: "arrow",
        };
        data.edges.push(edge);
        if (srcScope && srcScope.frame) {
          srcScope.frame.unsaved = true;
          normalizeFrameGeometry(srcScope.frame);
        }
        markUnsaved();
        renderGraph();
        selectEdge(edge.id, edge);
        return edge;
      }

      function deleteEdge(id, ref) {
        // v0.5.8: cross-scheme links of assemblies delete as links (with the
        // mirrored deeplink cleanup) — they are not members of any edges list
        const w0 = ws();
        if (w0 && w0.kind === "assembly" && (w0.links || []).some((l) => l.id === id)) {
          asmDeleteLink(id);
          if (selectedEdge === id) {
            selectedEdge = null;
            selectedEdgeRef = null;
          }
          updatePanel();
          return;
        }
        const scope = ref
          ? findSchemeScopeOfObj(ref) || findSchemeScopeOfId(id)
          : findSchemeScopeOfId(id);
        const data = scope ? scope.data : ws();
        data.edges = (data.edges || []).filter((e) => e.id !== id);
        if (selectedEdge === id) {
          selectedEdge = null;
          selectedEdgeRef = null;
        }
        if (scope && scope.frame) {
          scope.frame.unsaved = true;
          normalizeFrameGeometry(scope.frame);
        }
        markUnsaved();
        renderGraph();
        updatePanel();
      }

      // v0.5.7: scope-aware — deletes a block from the scheme that owns it
      // (ref = the node object, resolves the scheme by identity)
      function deleteNode(id, ref) {
        const scope = ref
          ? findSchemeScopeOfObj(ref) || findSchemeScopeOfId(id)
          : findSchemeScopeOfId(id);
        const data = scope ? scope.data : ws();
        data.edges = (data.edges || []).filter((e) => e.from !== id && e.to !== id);
        data.nodes = (data.nodes || []).filter((n) => n.id !== id);
        (data.subgraphs || []).forEach(
          (sg) => (sg.nodeIds = sg.nodeIds.filter((nid) => nid !== id)),
        );
        // v0.5.13: чистим паттерновые группы (членство и якорь на удалённом)
        if (window.VPLayout) window.VPLayout.onNodeDeleted(data, id);
        const idx = selectedNodes.indexOf(id);
        if (idx >= 0) {
          selectedNodes.splice(idx, 1);
          selectedNodeRefs.splice(idx, 1);
        }
        if (scope && scope.frame) {
          scope.frame.unsaved = true;
          normalizeFrameGeometry(scope.frame);
        }
        // v0.5.8: cross-scheme links that referenced the deleted block are
        // removed too (otherwise they would dangle in w.links)
        if (ws().kind === "assembly") {
          asmPurgeLinksForBlock(id, scope && scope.frame ? scope.frame.id : null);
        }
        markUnsaved();
        renderGraph();
        renderGantt();
        updateSelectionInfo();
        updateSubgraphButton();
        updatePanel();
        if (ws().kind === "assembly" && typeof renderAsmTree === "function") {
          renderAsmTree();
        }
      }

      // v0.5.7: scope-aware — each selected block is deleted from its own
      // scheme (root or frame)
      function deleteSelectedNodes() {
        const w = ws();
        selectedNodes.forEach((id, i) => {
          const ref = selectedNodeRefs[i];
          const scope = ref
            ? findSchemeScopeOfObj(ref) || findSchemeScopeOfId(id)
            : findSchemeScopeOfId(id);
          const data = scope ? scope.data : w;
          data.edges = (data.edges || []).filter((e) => e.from !== id && e.to !== id);
          data.nodes = (data.nodes || []).filter((n) => n.id !== id);
          (data.subgraphs || []).forEach(
            (sg) => (sg.nodeIds = sg.nodeIds.filter((nid) => nid !== id)),
          );
          // v0.5.13: чистим паттерновые группы (членство и якорь)
          if (window.VPLayout) window.VPLayout.onNodeDeleted(data, id);
          if (scope && scope.frame) {
            scope.frame.unsaved = true;
            normalizeFrameGeometry(scope.frame);
          }
          // v0.5.8: purge dangling cross-scheme links of the deleted block
          if (w.kind === "assembly") {
            asmPurgeLinksForBlock(id, scope && scope.frame ? scope.frame.id : null);
          }
        });
        selectedNodes = [];
        selectedNodeRefs = [];
        markUnsaved();
        renderGraph();
        renderGantt();
        updateSelectionInfo();
        updateSubgraphButton();
        updatePanel();
        if (w.kind === "assembly" && typeof renderAsmTree === "function") {
          renderAsmTree();
        }
      }

      // v0.5.7: scope-aware — subgraphs inside assembly frames (ref = sg object)
      function deleteSubgraph(id, ref) {
        const scope = ref
          ? findSchemeScopeOfObj(ref) || findSchemeScopeOfId(id)
          : findSchemeScopeOfId(id);
        const data = scope ? scope.data : ws();
        const sg = (data.subgraphs || []).find((s) => s.id === id);
        if (sg)
          sg.nodeIds.forEach((nid) => {
            const n = getNodeById(nid);
            if (n) n.subgraphId = null;
          });
        data.subgraphs = (data.subgraphs || []).filter((s) => s.id !== id);
        if (selectedSubgraph === id) {
          selectedSubgraph = null;
          selectedSubgraphRef = null;
        }
        if (scope && scope.frame) {
          scope.frame.unsaved = true;
          normalizeFrameGeometry(scope.frame);
        }
        markUnsaved();
        renderGraph();
        renderGantt();
        updatePanel();
      }

      function importSubgraphFile(event) {
        const file = event.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = function (e) {
          try {
            const data = JSON.parse(e.target.result);
            if (typeof importSubgraphFromData === 'function') {
              importSubgraphFromData(data);
            } else {
              throw new Error("importSubgraphFromData not available");
            }
          } catch (err) {
            alert("Ошибка добавления: " + err.message);
          }
        };
        reader.readAsText(file);
        event.target.value = "";
      }

      function getEdgePath(p1, p2, edge) {
        return `M${p1.x},${p1.y} L${p2.x},${p2.y}`;
      }

      // ==================== v0.5.6: SHARED SCHEME RENDERING ====================
      // One set of drawing primitives renders BOTH the root scheme canvas
      // (workspace tabs, assembly root) AND the contents of frames inside
      // *.gmemas assemblies. Previously the assembly canvas contained a
      // second, simplified copy of every drawing routine (asmDrawRootNode,
      // asmDrawRootEdge, asmDrawRootSubgraph, asmDrawFrameBlock,
      // asmDrawFrameEdges) — that duplication is gone: schemes inside
      // assemblies are now rendered by the very same code as normal
      // schemes, wrapped in a <g transform> so their internal coordinates
      // stay RELATIVE to the outer frame of the scheme.
      //
      // A render context ("ctx") tells the primitives where the scheme data
      // lives (the workspace or frame.data) and how interactions behave:
      //   data            — { nodes, edges, subgraphs } source of the scheme
      //   interactive     — attach interaction handlers?
      //   inlineEditId / inlineEditEdgeId — active inline edit (root only)
      //   getNode(id), getSubgraph(id)    — data lookups inside the scheme
      //   isNodeSelected(id), isEdgeSelected(id)
      //   isOverdue(node), isFrozen(nodeId), isLinked(nodeId, selId)
      //   linkedHalo      — draw the dashed halo on nodes linked to selection
      //   markDirty()     — flag the edited scheme (workspace or frame)
      //   rerender()      — redraw the canvas (renderGraph — one renderer for
      //                     normal schemes and assembly canvases)
      //   renderGantt()   — optional (root schemes only)
      //   deleteNodeById(id, ref), selectNode(id, shift, ref), selectEdgeById(id, ref),
      //   toggleSg(sg)
      //   nodeMouseDownPre(node, e)  — hook before the standard mousedown
      //   nodeMouseDown(node, e)     — FULL replacement of node mousedown
      //   nodeDblClick(node, e), nodeContextMenu(node, e) — overrides
      //   nodePorts(g, node, hw, hh) — replaces the standard connection port
      //   gearClick(node)            — replaces showNotePopup(node)
      //   edgeHitClick(edge, e), edgeHitContext(edge, e) — overrides
      //   edgeLabelClick(edge, e), edgeLabelDblClick(edge, e) — overrides
      //   sgMouseDown(sg, e)         — FULL replacement of subgraph mousedown
      //   sgMouseDownPre(sg, e)      — hook before the standard mousedown
      //   sgContext(sg, e)           — replaces the subgraph context menu
      //   screenPoint(x, y)          — graph coords -> viewport px (overlays)
      //   isFrame          — content lives inside an assembly frame
      function makeRootSchemeCtx() {
        const w = ws();
        return {
          data: w,
          interactive: true,
          inlineEditId:
            typeof activeInlineEdit !== "undefined" &&
            activeInlineEdit &&
            activeInlineEdit.type === "node"
              ? activeInlineEdit.id
              : null,
          inlineEditEdgeId:
            typeof activeInlineEdit !== "undefined" &&
            activeInlineEdit &&
            activeInlineEdit.type === "edge"
              ? activeInlineEdit.id
              : null,
          getNode: (id) => w.nodes.find((n) => n.id === id),
          getSubgraph: (id) => w.subgraphs.find((s) => s.id === id),
          // v0.5.7: identity-based selection checks (collision-safe with
          // assembly frame schemes)
          isNodeSelected: (id, nodeObj) =>
            nodeObj
              ? selectedNodeRefs.indexOf(nodeObj) !== -1
              : selectedNodes.includes(id),
          isEdgeSelected: (id, edgeObj) =>
            edgeObj ? selectedEdgeRef === edgeObj : selectedEdge === id,
          isOverdue: (node) => isNodeOverdue(node),
          isFrozen: (nodeId) => isNodeFrozen(nodeId),
          // v0.5.8: the linked halo is identity-based — a block also lights
          // up when an external cross-scheme link touches it
          isLinked: (node, selObj) => isNodeLinkedObj(node, selObj),
          linkedHalo: true,
          selectionSize: () => selectedNodes.length,
          selectedCount: () => selectedNodes.length,
          selectionIds: () => selectedNodes,
          selectionRefs: () =>
            selectedNodeRefs.length === selectedNodes.length
              ? selectedNodeRefs
              : selectedNodes.map((id) => getNodeById(id)).filter(Boolean),
          markDirty: () => markUnsaved(),
          rerender: () => renderGraph(),
          renderGantt: () => renderGantt(),
          deleteNodeById: (id, ref) => deleteNode(id, ref),
          selectNode: (id, shiftKey, ref) => toggleNodeSelection(id, shiftKey, ref),
          selectEdgeById: (id, ref) => selectEdge(id, ref),
          toggleSg: (sg) => toggleSubgraph(sg.id),
          nodeMouseDownPre: null,
          nodeMouseDown: null,
          nodeDblClick: null,
          nodeContextMenu: null,
          nodePorts: null,
          gearClick: (node) => {
            notePopupFrameRef = null;
            showNotePopup(node);
          },
          edgeHitClick: null,
          edgeHitContext: null,
          edgeLabelClick: null,
          edgeLabelDblClick: null,
          sgClick: null,
          sgMouseDown: null,
          sgMouseDownPre: null,
          sgContext: null,
          screenPoint: (x, y) => {
            const svgEl = document.getElementById("graph-svg");
            const rect = svgEl ? svgEl.getBoundingClientRect() : { left: 0, top: 0 };
            return {
              left: rect.left + x * w.graphTransform.scale + w.graphTransform.x,
              top: rect.top + y * w.graphTransform.scale + w.graphTransform.y,
            };
          },
          // v0.5.7: client point -> scheme coordinates of THIS scope
          // (root schemes use plain graph coordinates)
          clientToGraph: (ev) => getGraphPos(ev),
          isFrame: false,
        };
      }

      // ---------- subgraph (group) of a scheme ----------
      function drawSchemeSubgraph(ctx, sg, sgLayer) {
        const w = ctx.data;
        if (sg.collapsed) {
          const firstNode = ctx.getNode(sg.nodeIds[0]);
          if (!firstNode) return;
          const cx = firstNode.x,
            cy = firstNode.y;
          const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
          g.setAttribute("class", "node-group subgraph-collapsed");
          g.setAttribute("data-sg-id", sg.id);
          g.setAttribute("transform", `translate(${cx},${cy})`);

          const shape = document.createElementNS("http://www.w3.org/2000/svg", "rect");
          shape.setAttribute("x", -80);
          shape.setAttribute("y", -30);
          shape.setAttribute("width", 160);
          shape.setAttribute("height", 60);
          shape.setAttribute("rx", 8);
          shape.setAttribute("ry", 8);
          shape.setAttribute("fill", "var(--bg-tertiary)");
          shape.setAttribute("stroke", "var(--border-hover)");
          shape.setAttribute("stroke-width", "2");
          shape.setAttribute("stroke-dasharray", "6,3");
          g.appendChild(shape);

          const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          txt.setAttribute("class", "node-text");
          txt.setAttribute("text-anchor", "middle");
          txt.setAttribute("dy", "0.35em");
          txt.textContent = `⊞ ${sg.name} (${sg.nodeIds.length})`;
          g.appendChild(txt);

          // Apply highlight class based on fill color
          if (sg.fill) {
            const hex = colorToHex(sg.fill);
            if (hex) {
              const ci = HIGHLIGHT_COLORS.indexOf(hex);
              if (ci >= 0) g.classList.add("highlight-" + ci);
            }
          }

          // Expand button structure
          const collapseG = document.createElementNS("http://www.w3.org/2000/svg", "g");
          collapseG.setAttribute("class", "collapse-btn");
          collapseG.setAttribute("transform", `translate(60, -18)`);
          const cCircle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          cCircle.setAttribute("r", "8");
          cCircle.setAttribute("fill", "var(--collapse-bg)");
          cCircle.setAttribute("stroke", "var(--collapse-stroke)");
          cCircle.setAttribute("stroke-width", "1");
          collapseG.appendChild(cCircle);
          const cText = document.createElementNS("http://www.w3.org/2000/svg", "text");
          cText.setAttribute("text-anchor", "middle");
          cText.setAttribute("dy", "0.35em");
          cText.setAttribute("fill", "var(--accent)");
          cText.setAttribute("font-size", "12");
          cText.textContent = "+";
          collapseG.appendChild(cText);
          collapseG.addEventListener("click", (e) => {
            e.stopPropagation();
            ctx.toggleSg(sg);
          });
          g.appendChild(collapseG);

          // Dragging behavior for collapsed subgraph
          g.addEventListener("mousedown", (e) => {
            if (e.target.closest(".collapse-btn")) return;
            if (e.button !== 0) return;
            e.stopPropagation();
            if (ctx.sgMouseDown) {
              ctx.sgMouseDown(sg, e);
              return;
            }
            if (ctx.sgMouseDownPre) ctx.sgMouseDownPre(sg, e);
            selectSubgraph(sg.id, sg);
            draggingNode = { isSubgraph: true, id: sg.id };
            dragMoved = false;
            dragMovedFlagArmed = true;
            const pos = getGraphPos(e);
            dragOffset.x = pos.x;
            dragOffset.y = pos.y;
          });

          g.addEventListener("dblclick", () => ctx.toggleSg(sg));
          g.addEventListener("click", (e) => {
            if (e.target.closest(".collapse-btn")) return;
            e.stopPropagation();
            if (ctx.sgClick) {
              ctx.sgClick(sg);
              return;
            }
            if (ctx.interactive) selectSubgraph(sg.id, sg);
          });
          sgLayer.appendChild(g);
          return;
        }

        let minX = Infinity,
          minY = Infinity,
          maxX = -Infinity,
          maxY = -Infinity;
        sg.nodeIds.forEach((nid) => {
          const n = ctx.getNode(nid);
          if (!n) return;
          const b = getNodeBounds(n);
          minX = Math.min(minX, b.x);
          minY = Math.min(minY, b.y);
          maxX = Math.max(maxX, b.x + b.w);
          maxY = Math.max(maxY, b.y + b.h);
        });
        if (minX === Infinity) return;
        const pad = 30;
        const sgX = minX - pad,
          sgY = minY - pad - 25;
        const sgW = maxX - minX + pad * 2,
          sgH = maxY - minY + pad * 2 + 25;

        const sgGroup = document.createElementNS("http://www.w3.org/2000/svg", "g");
        sgGroup.setAttribute("data-sg-id", sg.id);

        const sgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        sgRect.setAttribute("x", sgX);
        sgRect.setAttribute("y", sgY);
        sgRect.setAttribute("width", sgW);
        sgRect.setAttribute("height", sgH);
        sgRect.setAttribute("class", "subgraph-rect");
        // v0.5.8 (assemblies): when the scheme lives inside an assembly frame,
        // cross-scheme links must stay visible above the subgraph background
        // fill but below the frame border (natural engine layering). The fill
        // is routed to the bottom background layer (ctx.sgBgLayer) while the
        // border/label stay in the frame content layer.
        if (ctx.sgBgLayer) {
          sgRect.style.fill = "none";
          const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
          bgRect.setAttribute("x", sgX);
          bgRect.setAttribute("y", sgY);
          bgRect.setAttribute("width", sgW);
          bgRect.setAttribute("height", sgH);
          bgRect.setAttribute("class", "subgraph-rect-bg");
          bgRect.setAttribute("fill", "var(--subgraph-fill)");
          bgRect.setAttribute("rx", "8");
          bgRect.setAttribute("ry", "8");
          ctx.sgBgLayer.appendChild(bgRect);
        }
        sgGroup.appendChild(sgRect);

        const sgLabelGroup = document.createElementNS("http://www.w3.org/2000/svg", "g");
        sgLabelGroup.setAttribute("class", "subgraph-label-group");

        const sgLabel = document.createElementNS("http://www.w3.org/2000/svg", "text");
        sgLabel.setAttribute("x", sgX + 12);
        sgLabel.setAttribute("y", sgY + 18);
        sgLabel.setAttribute("class", "subgraph-label");
        sgLabel.textContent = sg.name;
        sgLabelGroup.appendChild(sgLabel);

        // Pencil icon (appears on hover)
        const labelBBox = sg.name.length * 7.5 + 16;
        const pencilX = sgX + 12 + labelBBox;
        const sgPencil = document.createElementNS("http://www.w3.org/2000/svg", "text");
        sgPencil.setAttribute("x", pencilX);
        sgPencil.setAttribute("y", sgY + 18);
        sgPencil.setAttribute("class", "subgraph-pencil");
        sgPencil.setAttribute("font-size", "12");
        sgPencil.textContent = "✎";
        sgLabelGroup.appendChild(sgPencil);

        // Double-click to edit subgraph name using HTML overlay
        sgLabelGroup.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          e.preventDefault();
          if (!ctx.interactive) return;
          // Prevent text selection
          window.getSelection().removeAllRanges();

          const graphArea = document.getElementById("graph-area");
          const svgEl = document.getElementById("graph-svg");
          const rect = svgEl ? svgEl.getBoundingClientRect() : { left: 0, top: 0 };

          // Screen position of the label (ctx-aware: frame-relative
          // coordinates are resolved through ctx.screenPoint)
          const sp = ctx.screenPoint(sgX + 10, sgY + 3);

          // Create HTML input overlay
          const input = document.createElement("input");
          input.type = "text";
          input.value = sg.name;
          input.style.position = "absolute";
          input.style.left = (sp.left - rect.left + graphArea.offsetLeft) + "px";
          input.style.top = (sp.top - rect.top + graphArea.offsetTop) + "px";
          input.style.width = Math.max(200, sgW - 30) + "px";
          input.style.height = "24px";
          input.style.background = "var(--bg-input)";
          input.style.border = "2px solid var(--accent)";
          input.style.color = "var(--text-primary)";
          input.style.fontSize = "13px";
          input.style.fontWeight = "bold";
          input.style.padding = "0 4px";
          input.style.borderRadius = "3px";
          input.style.outline = "none";
          input.style.zIndex = "500";
          input.style.boxShadow = "0 2px 8px var(--shadow)";

          // Hide the label while editing
          sgLabelGroup.style.display = "none";
          graphArea.appendChild(input);
          input.focus();
          input.select();

          const finish = () => {
            const v = input.value.trim();
            if (v && v !== sg.name) {
              sg.name = v;
              ctx.markDirty();
              saveState();
              ctx.rerender();
              updatePanel();
            }
            input.remove();
            sgLabelGroup.style.display = "";
            sgLabel.textContent = sg.name;
            // Recalculate pencil position
            const newBBox = sg.name.length * 7.5 + 16;
            sgPencil.setAttribute("x", sgX + 12 + newBBox);
          };
          input.onblur = finish;
          input.onkeydown = (ev) => {
            if (ev.key === "Enter") input.blur();
            if (ev.key === "Escape") { input.value = sg.name; input.blur(); }
            ev.stopPropagation();
          };
          input.onmousedown = (ev) => ev.stopPropagation();
        });

        sgGroup.appendChild(sgLabelGroup);

        sgRect.addEventListener("mousedown", (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          if (ctx.sgMouseDown) {
            ctx.sgMouseDown(sg, e);
            return;
          }
          if (ctx.sgMouseDownPre) ctx.sgMouseDownPre(sg, e);
          selectSubgraph(sg.id, sg);
          draggingNode = { isSubgraph: true, id: sg.id };
          dragMoved = false;
          dragMovedFlagArmed = true;
          const pos = getGraphPos(e);
          dragOffset.x = pos.x;
          dragOffset.y = pos.y;
        });

        const collapseG = document.createElementNS("http://www.w3.org/2000/svg", "g");
        collapseG.setAttribute("class", "collapse-btn");
        collapseG.setAttribute(
          "transform",
          `translate(${sgX + sgW - 20},${sgY + 14})`,
        );
        const cCircle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        cCircle.setAttribute("r", "8");
        cCircle.setAttribute("fill", "var(--collapse-bg)");
        cCircle.setAttribute("stroke", "var(--collapse-stroke)");
        cCircle.setAttribute("stroke-width", "1");
        collapseG.appendChild(cCircle);
        const cText = document.createElementNS("http://www.w3.org/2000/svg", "text");
        cText.setAttribute("text-anchor", "middle");
        cText.setAttribute("dy", "0.35em");
        cText.setAttribute("fill", "var(--accent)");
        cText.setAttribute("font-size", "12");
        cText.textContent = "−";
        collapseG.appendChild(cText);
        collapseG.addEventListener("click", (e) => {
          e.stopPropagation();
          ctx.toggleSg(sg);
        });
        sgGroup.appendChild(collapseG);

        // Apply subgraph fill color
        if (sg.fill) {
          const hex = colorToHex(sg.fill);
          if (hex) sgRect.style.stroke = hex;
        }

        sgRect.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (ctx.sgContext) {
            ctx.sgContext(sg, e);
            return;
          }
          showContextMenu(e.clientX, e.clientY, [
            {
              label: "Добавить ноду в сабграф",
              action: () => {
                // v0.5.7: scope-aware — nodes of the scheme owning the subgraph
                const availNodes = (ctx.data.nodes || []).filter((n) => !n.subgraphId || !sg.nodeIds.includes(n.id));
                if (availNodes.length === 0) {
                  alert("Нет свободных нод");
                  return;
                }
                showSelectionModal("Добавить ноды в сабграф", availNodes.map(n => ({ id: n.id, label: n.id + ": " + n.name })), (ids) => {
                  ids.forEach(nid => addNodeToSubgraph(nid, sg.id, ctx.getNode(nid)));
                });
              },
            },
            {
              label: "Разобрать сабграф (оставить блоки)",
              action: () => {
                sg.nodeIds.forEach((nid) => {
                  const n = ctx.getNode(nid);
                  if (n) n.subgraphId = null;
                });
                deleteSubgraph(sg.id, sg);
              },
            },
            {
              label: "Удалить сабграф (без блоков)",
              action: () => deleteSubgraph(sg.id, sg),
            },
          ]);
        });

        sgLayer.appendChild(sgGroup);
      }

      // ---------- edge (connection) of a scheme ----------
      // v0.5.7: live update of the edge note position while dragging.
      // The anchor slides along the line (t = proportion from the start),
      // pulling the note more than ~22 screen px away from the line detaches
      // it (dx/dy offsets); bringing it back snaps it onto the line.
      function edgeNoteDragUpdate(edge, wp, p1, p2, scale) {
        const dxl = p2.x - p1.x;
        const dyl = p2.y - p1.y;
        const len2 = dxl * dxl + dyl * dyl;
        let t = len2 > 0 ? ((wp.x - p1.x) * dxl + (wp.y - p1.y) * dyl) / len2 : 0.5;
        t = Math.min(1, Math.max(0, t));
        const ax = p1.x + dxl * t;
        const ay = p1.y + dyl * t;
        const snap = 22 / (scale || 1);
        const dist = Math.sqrt((wp.x - ax) * (wp.x - ax) + (wp.y - ay) * (wp.y - ay));
        if (dist <= snap) {
          if (Math.abs(t - 0.5) < 1e-6) delete edge.notePos;
          else edge.notePos = { t, dx: 0, dy: 0 };
        } else {
          edge.notePos = { t, dx: wp.x - ax, dy: wp.y - ay };
        }
      }

      function drawSchemeEdge(ctx, edge, edgesLayer, controlsLayer) {
        const fromNode = ctx.getNode(edge.from);
        const toNode = ctx.getNode(edge.to);
        if (!fromNode || !toNode) return;

        let fromEffective = fromNode;
        let toEffective = toNode;
        if (fromNode.subgraphId) {
          const sg = ctx.getSubgraph(fromNode.subgraphId);
          if (sg && sg.collapsed) fromEffective = ctx.getNode(sg.nodeIds[0]);
        }
        if (toNode.subgraphId) {
          const sg = ctx.getSubgraph(toNode.subgraphId);
          if (sg && sg.collapsed) toEffective = ctx.getNode(sg.nodeIds[0]);
        }
        if (!fromEffective || !toEffective) return;
        if (fromEffective.id === toEffective.id) return; // Skip edges within the same collapsed subgraph!

        const p1 = getNodePort(fromEffective, toEffective.x, toEffective.y);
        const p2 = getNodePort(toEffective, fromEffective.x, fromEffective.y);

        const edgeGroup = document.createElementNS("http://www.w3.org/2000/svg", "g");
        edgeGroup.setAttribute("data-edge-id", edge.id);
        edgeGroup.setAttribute("class", "edge-group");

        const pathData = getEdgePath(p1, p2, edge);

        // Hit area
        const hitPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
        hitPath.setAttribute("d", pathData);
        hitPath.setAttribute("class", "edge-hitarea");
        hitPath.addEventListener("click", (e) => {
          e.stopPropagation();
          if (ctx.edgeHitClick) ctx.edgeHitClick(edge, e);
          else selectEdge(edge.id, edge);
        });
        if (ctx.edgeHitContext) {
          hitPath.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            ctx.edgeHitContext(edge, e);
          });
        }
        edgeGroup.appendChild(hitPath);

        // Visible path
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", pathData);
        path.setAttribute("class", "edge-path");

        let colorToUse = "var(--edge-color)";
        let colorHex = null;
        if (edge.freeze) {
          // Frozen dependency link: cyan
          colorHex = "#00b8d4";
          colorToUse = colorHex;
          path.classList.add("edge-frozen");
        }
        // Derive edge color from source node's fill color
        else if (fromNode.fill) {
          colorHex = colorToHex(fromNode.fill);
          if (colorHex) {
            colorToUse = colorHex;
            path.setAttribute("stroke-width", "3");
          }
        }
        path.setAttribute("stroke", colorToUse);

        // Create dynamic marker if needed
        if (colorHex) {
          const colorIdStr = colorHex
            .replace("#", "")
            .replace(/[^a-zA-Z0-9]/g, "");
          const defs = document.querySelector("#graph-svg defs");
          if (!document.getElementById("arrow-" + colorIdStr)) {
            defs.insertAdjacentHTML(
              "beforeend",
              `<marker id="arrow-${colorIdStr}" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="${colorHex}"/></marker>`,
            );
          }
          if (!document.getElementById("arrow-rev-" + colorIdStr)) {
            defs.insertAdjacentHTML(
              "beforeend",
              `<marker id="arrow-rev-${colorIdStr}" markerWidth="10" markerHeight="7" refX="1" refY="3.5" orient="auto"><polygon points="10 0, 0 3.5, 10 7" fill="${colorHex}"/></marker>`,
            );
          }
          if (edge.arrowEnd === "arrow") {
            path.setAttribute("marker-end", `url(#arrow-${colorIdStr})`);
          }
          if (edge.arrowStart === "arrow") {
            path.setAttribute("marker-start", `url(#arrow-rev-${colorIdStr})`);
          }
        } else {
          // Use default markers
          if (edge.arrowEnd === "arrow") {
            path.setAttribute("marker-end", "url(#arrow-default)");
          }
          if (edge.arrowStart === "arrow") {
            path.setAttribute("marker-start", "url(#arrow-rev-default)");
          }
        }

        if (ctx.isEdgeSelected(edge.id, edge)) {
          path.setAttribute("stroke-width", "4");
          path.setAttribute("stroke", "var(--accent)");
          if (edge.freeze) {
            path.classList.remove("edge-frozen");
            path.classList.add("edge-frozen-selected");
          }
        }

        edgeGroup.appendChild(path);
        edgesLayer.appendChild(edgeGroup);

        // v0.5.7: thin dashed "leash" from the anchor point on the line to
        // a detached note (drawn under the controls, above the edge line)
        const noteLay0 = getEdgeNoteLayout(p1, p2, edge);
        let leashLine = null;
        if (noteLay0.detached) {
          leashLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
          leashLine.setAttribute("class", "edge-note-leash");
          leashLine.setAttribute("x1", noteLay0.ax);
          leashLine.setAttribute("y1", noteLay0.ay);
          leashLine.setAttribute("x2", noteLay0.x);
          leashLine.setAttribute("y2", noteLay0.y);
          edgeGroup.appendChild(leashLine);
        }

        const controlsGroup = document.createElementNS("http://www.w3.org/2000/svg", "g");
        // v0.5.7: keep the pencil/snowflake visible while the edge is selected
        if (ctx.isEdgeSelected(edge.id, edge)) {
          controlsGroup.classList.add("edge-selected");
        }
        // v0.5.7: hovering the line (or the controls themselves) reveals
        // the pencil/snowflake buttons — see .edge-hover rules in styles.css
        // v0.5.10: a short grace period before hiding — the snowflake sits
        // 22 units above the line, and without the delay the pointer
        // crossed the gap faster than the pointerenter of the button could
        // fire, so the icon vanished before the user could reach it
        let edgeHoverCount = 0;
        let edgeHoverHideTimer = null;
        const edgeHoverUpdate = () => {
          if (edgeHoverCount > 0) {
            if (edgeHoverHideTimer) {
              clearTimeout(edgeHoverHideTimer);
              edgeHoverHideTimer = null;
            }
            controlsGroup.classList.add("edge-hover");
          } else if (!edgeHoverHideTimer) {
            edgeHoverHideTimer = setTimeout(() => {
              edgeHoverHideTimer = null;
              if (edgeHoverCount === 0) controlsGroup.classList.remove("edge-hover");
            }, 250);
          }
        };
        const edgeHoverEnter = () => { edgeHoverCount++; edgeHoverUpdate(); };
        const edgeHoverLeave = () => {
          edgeHoverCount = Math.max(0, edgeHoverCount - 1);
          edgeHoverUpdate();
        };
        hitPath.addEventListener("pointerenter", edgeHoverEnter);
        hitPath.addEventListener("pointerleave", edgeHoverLeave);
        controlsGroup.addEventListener("pointerenter", edgeHoverEnter);
        controlsGroup.addEventListener("pointerleave", edgeHoverLeave);

        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const len = Math.sqrt(dx * dx + dy * dy);
        let sX = p1.x,
          sY = p1.y;
        let eX = p2.x,
          eY = p2.y;
        if (len > 30) {
          sX = p1.x + (dx / len) * 15;
          sY = p1.y + (dy / len) * 15;
          eX = p2.x - (dx / len) * 15;
          eY = p2.y - (dy / len) * 15;
        }

        // Arrow toggle zones - start
        const arrowStartZone = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        arrowStartZone.setAttribute("cx", sX);
        arrowStartZone.setAttribute("cy", sY);
        arrowStartZone.setAttribute("r", "10");
        arrowStartZone.setAttribute(
          "class",
          "edge-arrow-zone" + (edge.arrowStart === "arrow" ? " active" : ""),
        );
        arrowStartZone.addEventListener("click", (e) => {
          e.stopPropagation();
          edge.arrowStart = edge.arrowStart === "arrow" ? "none" : "arrow";
          ctx.markDirty();
          ctx.rerender();
          updatePanel();
        });
        controlsGroup.appendChild(arrowStartZone);

        // Arrow toggle zones - end
        const arrowEndZone = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        arrowEndZone.setAttribute("cx", eX);
        arrowEndZone.setAttribute("cy", eY);
        arrowEndZone.setAttribute("r", "10");
        arrowEndZone.setAttribute(
          "class",
          "edge-arrow-zone" + (edge.arrowEnd === "arrow" ? " active" : ""),
        );
        arrowEndZone.addEventListener("click", (e) => {
          e.stopPropagation();
          edge.arrowEnd = edge.arrowEnd === "arrow" ? "none" : "arrow";
          ctx.markDirty();
          ctx.rerender();
          updatePanel();
        });
        controlsGroup.appendChild(arrowEndZone);

        // Midpoint of the edge (for freeze button and label)
        const mx = (p1.x + p2.x) / 2,
          my = (p1.y + p2.y) / 2;

        // v0.5.10: invisible "bridge" between the line and the snowflake
        // button. While the controls are hidden they are pointer-events:none,
        // so the hover chain broke in the gap above the line: the icon
        // disappeared before the cursor could reach it. The bridge always
        // accepts the pointer (see .edge-controls-bridge in styles.css) and
        // forwards clicks to the edge itself, keeping the chain
        // line -> bridge -> pencil/snowflake unbroken. Inserted as the FIRST
        // child so the arrow zones and the buttons keep event priority.
        const bridgeRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        bridgeRect.setAttribute("x", mx - 16);
        bridgeRect.setAttribute("y", my - 36);
        bridgeRect.setAttribute("width", 32);
        bridgeRect.setAttribute("height", 46);
        bridgeRect.setAttribute("fill", "transparent");
        bridgeRect.setAttribute("class", "edge-controls-bridge");
        bridgeRect.addEventListener("click", (e) => {
          e.stopPropagation();
          if (ctx.edgeHitClick) ctx.edgeHitClick(edge, e);
          else selectEdge(edge.id, edge);
        });
        if (ctx.edgeHitContext) {
          bridgeRect.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            ctx.edgeHitContext(edge, e);
          });
        }
        controlsGroup.insertBefore(bridgeRect, controlsGroup.firstChild);

        // Freeze toggle button (dependent task follows this task in Gantt)
        const freezeG = document.createElementNS("http://www.w3.org/2000/svg", "g");
        freezeG.setAttribute("class", "freeze-edge-btn" + (edge.freeze ? " is-frozen" : ""));
        freezeG.setAttribute("transform", `translate(${mx},${my - 22})`);
        const freezeTitle = document.createElementNS("http://www.w3.org/2000/svg", "title");
        freezeTitle.textContent = (edge.freeze ? "Снять заморозку: " : "Заморозить: ") +
          "«" + (toNode.name || edge.to) + "» двигается вместе с «" + (fromNode.name || edge.from) + "» (диаграмма Ганта)";
        freezeG.appendChild(freezeTitle);
        const freezeC = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        freezeC.setAttribute("r", "8");
        freezeC.setAttribute("fill", edge.freeze ? "#003c46" : "var(--info-btn-bg)");
        freezeC.setAttribute("stroke", edge.freeze ? "#00b8d4" : "var(--info-btn-stroke)");
        freezeC.setAttribute("stroke-width", "1");
        freezeG.appendChild(freezeC);
        const freezeT = document.createElementNS("http://www.w3.org/2000/svg", "text");
        freezeT.setAttribute("text-anchor", "middle");
        freezeT.setAttribute("dy", "0.35em");
        freezeT.setAttribute("fill", edge.freeze ? "#00b8d4" : "var(--text-muted)");
        freezeT.setAttribute("font-size", "9");
        freezeT.textContent = "❄";
        freezeG.appendChild(freezeT);
        freezeG.addEventListener("click", (e) => {
          e.stopPropagation();
          edge.freeze = !edge.freeze;
          ctx.markDirty();
          saveState();
          ctx.rerender();
          if (ctx.renderGantt) ctx.renderGantt();
          updatePanel();
        });
        controlsGroup.appendChild(freezeG);

        // Edge label (pencil / note). v0.5.7: the note is positionable —
        // it slides along the line (proportion t) and can be detached
        // from the line (dx/dy offset + leash). Default = line center.
        const noteLay = getEdgeNoteLayout(p1, p2, edge);
        const labelG = document.createElementNS("http://www.w3.org/2000/svg", "g");
        labelG.setAttribute(
          "class",
          "edge-label-group" + (edge.label ? " has-note" : ""),
        );
        labelG.setAttribute("transform", `translate(${noteLay.x},${noteLay.y})`);

        const labelText = edge.label || "✎";
        const labelTxt = document.createElementNS("http://www.w3.org/2000/svg", "text");
        labelTxt.setAttribute("class", "edge-label-text");
        labelTxt.setAttribute("text-anchor", "middle");
        labelTxt.setAttribute("dy", "0.35em");
        if (!(ctx.inlineEditEdgeId && ctx.inlineEditEdgeId === edge.id)) {
          labelTxt.textContent = labelText;
        }
        const approxW = labelText.length * 6 + 10;
        const labelBg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        labelBg.setAttribute("x", -approxW / 2);
        labelBg.setAttribute("y", -10);
        labelBg.setAttribute("width", approxW);
        labelBg.setAttribute("height", 20);
        labelBg.setAttribute("class", "edge-label-bg");
        if (!edge.label) labelBg.setAttribute("stroke-dasharray", "3,2");
        labelG.appendChild(labelBg);
        labelG.appendChild(labelTxt);
        // v0.5.7: drag the note along/off the connection line.
        // A simple click (no movement) still selects the edge via the
        // existing click handler; double click still opens inline edit.
        labelG.addEventListener("mousedown", (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          const startX = e.clientX;
          const startY = e.clientY;
          let dragging = false;
          const scale =
            (ws().graphTransform && ws().graphTransform.scale) || 1;
          const onMove = (ev) => {
            const ddx = ev.clientX - startX;
            const ddy = ev.clientY - startY;
            if (!dragging && Math.abs(ddx) + Math.abs(ddy) < 3) return;
            dragging = true;
            const wp = ctx.clientToGraph ? ctx.clientToGraph(ev) : getGraphPos(ev);
            edgeNoteDragUpdate(edge, wp, p1, p2, scale);
            // cheap live DOM update, full rerender on mouseup
            const lay = getEdgeNoteLayout(p1, p2, edge);
            labelG.setAttribute("transform", `translate(${lay.x},${lay.y})`);
            if (leashLine) {
              if (!lay.detached) {
                leashLine.setAttribute("display", "none");
              } else {
                leashLine.removeAttribute("display");
                leashLine.setAttribute("x1", lay.ax);
                leashLine.setAttribute("y1", lay.ay);
                leashLine.setAttribute("x2", lay.x);
                leashLine.setAttribute("y2", lay.y);
              }
            }
          };
          const onUp = () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
            if (dragging) {
              ctx.markDirty();
              ctx.rerender();
            }
          };
          window.addEventListener("mousemove", onMove);
          window.addEventListener("mouseup", onUp);
        });
        labelG.addEventListener("click", (e) => {
          e.stopPropagation();
          if (ctx.edgeLabelClick) {
            ctx.edgeLabelClick(edge, e);
            return;
          }
          selectEdge(edge.id, edge);
          const input = document.getElementById("edge-label-input");
          setTimeout(() => input.focus(), 50);
        });
        labelG.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          if (ctx.edgeLabelDblClick) {
            ctx.edgeLabelDblClick(edge, e);
            return;
          }
          startInlineEditEdge(edge.id, edge);
        });

        controlsGroup.appendChild(labelG);
        // v0.5.6: inside a frame, clicking edge controls must not start
        // dragging the whole frame
        if (ctx.isFrame) {
          controlsGroup.addEventListener("mousedown", (ev) => ev.stopPropagation());
        }
        controlsLayer.appendChild(controlsGroup);
      }

      // ==================== v0.5.10: NOTE BLOCK LINKS ====================
      // A note title/body may contain wiki-style references to blocks:
      //   [[n5]]  or  [[n5|Метка]]
      // On render every reference becomes a small clickable chip embedded
      // in the text flow; clicking it selects the target block, glides the
      // camera to it and flashes it (same highlight as a vplanner://
      // deeplink). The syntax is plain text stored in node.note / node.name,
      // so notes stay portable *.gmem data.
      //
      // This is the first element of the planned mini-MD note pipeline:
      //   source text -> parseNoteSegments (tokenizer)
      //                -> layoutNoteLines (line breaking with measured
      //                   atomic segments)
      //                -> per-segment renderers (text tspan / link chip;
      //                   future: LaTeX blocks, checkboxes, images...)
      // The note can be resized freely because re-wrapping happens on every
      // render against the current note width.
      const NOTE_LINK_RE = /\[\[([A-Za-z0-9_\-]+)(?:\|([^\]\n]*))?\]\]/g;

      // One source line -> segments:
      //   { type: "text", text }
      //   { type: "blocklink", id, label }   (label may be empty)
      function parseNoteSegments(line) {
        const segs = [];
        let last = 0;
        NOTE_LINK_RE.lastIndex = 0;
        let m;
        while ((m = NOTE_LINK_RE.exec(line)) !== null) {
          if (m.index > last) segs.push({ type: "text", text: line.slice(last, m.index) });
          segs.push({ type: "blocklink", id: m[1], label: (m[2] || "").trim() });
          last = m.index + m[0].length;
        }
        if (last < line.length) segs.push({ type: "text", text: line.slice(last) });
        return segs;
      }

      // Resolve a link id for a note: the note's OWN scheme first, then the
      // assembly root, then the other frames recursively (ids may repeat
      // between scopes, so the note's own scheme always wins).
      function resolveNoteLinkTarget(linkId, sourceNode) {
        const w = ws();
        if (!w || !linkId) return null;
        const scopes = [];
        const srcScope = sourceNode ? schemeScopeOfNodeObj(sourceNode) : null;
        if (srcScope) scopes.push(srcScope);
        if (!(srcScope && srcScope.frame == null)) scopes.push({ frame: null, data: w });
        const visit = (frames) => {
          (frames || []).forEach((fr) => {
            if (srcScope && srcScope.frame === fr) return;
            if (fr.data) {
              scopes.push({ frame: fr, data: fr.data });
              visit(fr.data.frames);
            }
          });
        };
        visit(w.frames || []);
        for (let i = 0; i < scopes.length; i++) {
          const n = (scopes[i].data.nodes || []).find((x) => x.id === linkId);
          if (n) return { node: n, frame: scopes[i].frame };
        }
        return null;
      }

      // Display label of a link: explicit label -> target name -> raw id
      function noteLinkLabel(linkId, label, sourceNode) {
        if (label) return label;
        const t = resolveNoteLinkTarget(linkId, sourceNode);
        if (t && t.node && t.node.name) return t.node.name;
        return linkId;
      }

      // Click on a link chip: select the target, glide the camera (600 ms)
      // and flash it like a deeplink.
      function focusNoteBlockLink(linkId, sourceNode) {
        const w = ws();
        if (!w) return;
        const target = resolveNoteLinkTarget(linkId, sourceNode);
        if (!target) {
          showToast("Блок «" + linkId + "» по ссылке не найден");
          return;
        }
        const t = target.node;
        selectedNodes = [t.id];
        selectedNodeRefs = [t];
        selectedEdge = null;
        selectedSubgraph = null;
        asmClearSelection();
        const b = getNodeBounds(t);
        const abs = target.frame ? asmAbsolutePoint(target.frame, b.cx, b.cy) : { x: b.cx, y: b.cy };
        const ga = document.getElementById("graph-area");
        if (ga) {
          const rect = ga.getBoundingClientRect();
          const gt = w.graphTransform;
          const scale = Math.max(gt.scale || 1, 1);
          gt.scale = scale;
          renderGraph();
          animateGraphCamera(w, rect.width / 2 - abs.x * scale, rect.height / 2 - abs.y * scale, scale, 600);
        } else {
          renderGraph();
        }
        deeplinkHighlight = { id: t.id };
        renderGraph();
        updatePanel();
        if (typeof renderAsmTree === "function") renderAsmTree();
        setTimeout(() => {
          if (deeplinkHighlight && deeplinkHighlight.id === t.id) {
            deeplinkHighlight = null;
            renderGraph();
          }
        }, 4000);
      }

      // Chip metrics — keep in sync with the wrap estimates below
      const NOTE_LINK_CHIP_PAD = 26; // icon + horizontal padding (px)
      const NOTE_LINK_CHAR_W = 5.8; // chip label width per char (px, 10px font)

      // v0.5.10: insert a [[id|label]] markup into a note's body — into the
      // open textarea at the caret, at the remembered caret position after
      // the editor was committed, or appended at the end as a fallback.
      function insertNoteBlockLink(node, markup) {
        const ta = _npBodyEditor;
        const flagScope = () => {
          const scope = schemeScopeOfNodeObj(node);
          if (scope && scope.frame) scope.frame.unsaved = true;
        };
        if (ta && ta.isConnected) {
          const st = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
          const en = ta.selectionEnd == null ? st : ta.selectionEnd;
          ta.value = ta.value.slice(0, st) + markup + ta.value.slice(en);
          const np = st + markup.length;
          node.note = ta.value;
          _npBodyLastCaret = np;
          ta.focus();
          try { ta.setSelectionRange(np, np); } catch (err) { /* detached */ }
          flagScope();
          markUnsaved(); saveState(); renderGraph(); updatePanel();
          return;
        }
        const base = node.note || "";
        const at = _npBodyLastCaret;
        if (at != null && at >= 0 && at <= base.length) {
          const sepL = at > 0 && base[at - 1] !== "\n" && base[at - 1] !== " " ? " " : "";
          const sepR = at < base.length && base[at] !== "\n" && base[at] !== " " ? " " : "";
          node.note = base.slice(0, at) + sepL + markup + sepR + base.slice(at);
        } else if (base.trim()) {
          node.note = base + (base.endsWith("\n") ? "" : "\n") + markup;
        } else {
          node.note = base + markup;
        }
        _npBodyLastCaret = null;
        flagScope();
        markUnsaved(); saveState(); renderGraph(); updatePanel();
        // rebuild the popup so the new link shows as a button
        if (notePopupTarget === node) showNotePopup(node);
      }

      function noteLinkChipWidth(label) {
        return Math.ceil(NOTE_LINK_CHIP_PAD + label.length * NOTE_LINK_CHAR_W);
      }

      // Build one clickable chip (rect + caption) at absolute note-local
      // coordinates; x is the left edge, baseY the text baseline of the line.
      // The click handler is wired only for interactive scopes (display-only
      // nested frames render the chip visually but stay inert).
      function makeNoteLinkChipEl(linkId, label, x, baseY, sourceNode, interactive) {
        const chipW = noteLinkChipWidth(label);
        const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
        g.setAttribute("class", "note-link-chip");
        const r = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        r.setAttribute("x", x);
        r.setAttribute("y", baseY - 11);
        r.setAttribute("width", chipW);
        r.setAttribute("height", 16);
        r.setAttribute("rx", 8);
        g.appendChild(r);
        const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
        t.setAttribute("x", x + chipW / 2);
        t.setAttribute("y", baseY - 11 + 12);
        t.setAttribute("text-anchor", "middle");
        t.setAttribute("font-size", "10");
        t.textContent = "🔗 " + label;
        g.appendChild(t);
        g.addEventListener("mousedown", (e) => e.stopPropagation());
        if (interactive) {
          g.addEventListener("click", (e) => {
            e.stopPropagation();
            e.preventDefault();
            focusNoteBlockLink(linkId, sourceNode);
          });
        }
        return g;
      }

      // Break one source line (already tokenized into segments) into visual
      // lines of atomic segments. Text segments wrap on spaces (same 6.2
      // px/char estimate as before); chips are atomic and move whole to the
      // next line when they do not fit.
      // Output line: { segs: [...], isTitle }
      function layoutNoteLine(segs, isTitle, maxCharsPerLine, out, sourceNode) {
        let cur = [];
        let curChars = 0;
        const flush = () => {
          if (cur.length) {
            out.push({ segs: cur, isTitle });
            cur = [];
            curChars = 0;
          }
        };
        segs.forEach((seg) => {
          if (seg.type === "blocklink") {
            const label = noteLinkLabel(seg.id, seg.label, sourceNode);
            const chipChars = Math.ceil(
              (NOTE_LINK_CHIP_PAD + label.length * NOTE_LINK_CHAR_W) / 6.2,
            );
            if (chipChars > maxCharsPerLine) {
              // wider than the note — chip alone on its (overhanging) line
              flush();
              out.push({ segs: [{ type: "blocklink", id: seg.id, label, isTitle }], isTitle, overhang: true });
              return;
            }
            if (curChars + chipChars > maxCharsPerLine) flush();
            cur.push({ type: "blocklink", id: seg.id, label, isTitle });
            curChars += chipChars;
            return;
          }
          let rem = seg.text;
          if (!rem) return;
          while (rem.length > 0) {
            const avail = maxCharsPerLine - curChars;
            if (rem.length <= avail) {
              cur.push({ type: "text", text: rem, isTitle });
              curChars += rem.length;
              rem = "";
            } else {
              let breakIdx = rem.lastIndexOf(" ", avail);
              if (breakIdx <= 0) breakIdx = avail;
              cur.push({ type: "text", text: rem.substring(0, breakIdx), isTitle });
              rem = rem.substring(breakIdx).trimStart();
              flush();
            }
          }
        });
        flush();
      }

      // ---------- node (block) of a scheme ----------
      function drawSchemeNode(ctx, node, nodesLayer) {
        // hidden inside a collapsed subgraph
        if (node.subgraphId) {
          const sg = ctx.getSubgraph(node.subgraphId);
          if (sg && sg.collapsed) return;
        }

        const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
        g.setAttribute("class", "node-group" + (node.shape === "note" ? " note-node" : ""));
        g.setAttribute("data-node-id", node.id);
        g.setAttribute("transform", `translate(${node.x},${node.y})`);
        // v0.5.6: assembly frames tag their blocks with data-block-id so
        // the external-link (asm link) hit-testing keeps working
        if (ctx.decorateNodeGroup) ctx.decorateNodeGroup(g, node);

        // Overdue: red text (optional tracking per node)
        if (node.shape !== "note" && ctx.isOverdue(node)) {
          g.classList.add("overdue-node");
        }
        // Frozen dependent task: cyan stroke
        if (node.shape !== "note" && ctx.isFrozen(node.id)) {
          g.classList.add("frozen-node");
        }

        if (ctx.isNodeSelected(node.id, node)) {
          g.classList.add(
            ctx.selectedCount && ctx.selectedCount() > 1 ? "multi-selected" : "selected",
          );
        }

        // Apply highlight class based on fill color name
        if (node.fill) {
          const hex = colorToHex(node.fill);
          if (hex) {
            const ci = HIGHLIGHT_COLORS.indexOf(hex);
            if (ci >= 0) g.classList.add("highlight-" + ci);
          }
        }

        // v0.5.1: related-blocks highlight in the graph.
        // Nodes linked by edges to the current selection get a dashed
        // halo. The halo is a separate element drawn BEHIND the shape,
        // so it never conflicts with fill color highlights, search
        // highlights or the selection stroke styles.
        if (ctx.linkedHalo && ctx.selectionSize && ctx.selectionSize() > 0 && !ctx.isNodeSelected(node.id)) {
          // v0.5.8: identity-based halo (refs) — cross-scheme links light it
          // too, and duplicated ids between root and frames stay unambiguous
          const refs = ctx.selectionRefs
            ? ctx.selectionRefs()
            : ctx.selectionIds().map((sid) => getNodeById(sid)).filter(Boolean);
          const isLinked = refs.some((sel) => ctx.isLinked(node, sel));
          if (isLinked) {
            g.classList.add("linked-node");
            const b = getNodeBounds(node);
            const pad = 7;
            if (node.shape === "cir") {
              const halo = document.createElementNS("http://www.w3.org/2000/svg", "circle");
              halo.setAttribute("cx", b.cx - node.x);
              halo.setAttribute("cy", b.cy - node.y);
              halo.setAttribute("r", Math.max(b.w, b.h) / 2 + pad);
              halo.setAttribute("class", "linked-halo");
              g.insertBefore(halo, g.firstChild);
            } else {
              const halo = document.createElementNS("http://www.w3.org/2000/svg", "rect");
              halo.setAttribute("x", b.x - node.x - pad);
              halo.setAttribute("y", b.y - node.y - pad);
              halo.setAttribute("width", b.w + pad * 2);
              halo.setAttribute("height", b.h + pad * 2);
              halo.setAttribute("rx", "10");
              halo.setAttribute("class", "linked-halo");
              g.insertBefore(halo, g.firstChild);
            }
          }
        }

        // Shape
        let hw = NODE_W / 2, hh = NODE_H / 2;
        if (node.shape === "cir") {
          hw = hh = Math.max(NODE_W, NODE_H) / 2;
        }

        // NOTE BLOCK RENDERING
        if (node.shape === "note") {
          // Notes are TOP-LEFT corner anchored: the group transform places
          // node.x/node.y at the note's top-left corner (not the center).
          // Collapsing to a spine keeps that same corner fixed.
          const nw = node.noteCollapsed ? NOTE_SPINE_W : (node.w || 160);
          const nh = node.noteCollapsed ? NOTE_SPINE_H : (node.h || 100);
          const foldSize = Math.min(20, nw * 0.12, nh * 0.12);

          // Main rectangle (sticky note body)
          const noteRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
          noteRect.setAttribute("x", 0);
          noteRect.setAttribute("y", 0);
          noteRect.setAttribute("width", nw);
          noteRect.setAttribute("height", nh);
          noteRect.setAttribute("class", "node-shape");
          const fillColor = node.fill ? colorToHex(node.fill) : null;
          noteRect.setAttribute("fill", fillColor || "var(--note-fill)");
          g.appendChild(noteRect);

          // COLLAPSED NOTE: spine with only the title
          if (node.noteCollapsed) {
            g.classList.add("note-spine");

            // Title only
            const spineTxt = document.createElementNS("http://www.w3.org/2000/svg", "text");
            spineTxt.setAttribute("class", "node-text");
            spineTxt.setAttribute("text-anchor", "start");
            spineTxt.setAttribute("fill", "var(--text-primary)");
            spineTxt.setAttribute("font-size", "12px");
            spineTxt.setAttribute("font-weight", "bold");
            if (!(ctx.inlineEditId && ctx.inlineEditId === node.id)) {
              const maxChars = Math.max(4, Math.floor((nw - 36) / 6.6));
              let spineTitle = node.name || "Заметка";
              if (spineTitle.length > maxChars) spineTitle = spineTitle.substring(0, maxChars - 1) + "…";
              const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
              tspan.setAttribute("x", "22px");
              // Baseline offset from the spine's TOP edge (corner anchor):
              // nh/2 + 4 keeps the title vertically centered like before
              tspan.setAttribute("dy", (nh / 2 + 4) + "px");
              tspan.textContent = spineTitle;
              spineTxt.appendChild(tspan);
            }
            g.appendChild(spineTxt);

            // Expand toggle (left edge of the spine)
            const togG = document.createElementNS("http://www.w3.org/2000/svg", "g");
            togG.setAttribute("class", "note-fold-toggle");
            togG.setAttribute("transform", `translate(10,${nh / 2})`);
            const togC = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            togC.setAttribute("r", "7");
            togC.setAttribute("fill", "var(--collapse-bg)");
            togC.setAttribute("stroke", "var(--collapse-stroke)");
            togC.setAttribute("stroke-width", "1");
            togG.appendChild(togC);
            const togT = document.createElementNS("http://www.w3.org/2000/svg", "text");
            togT.setAttribute("text-anchor", "middle");
            togT.setAttribute("dy", "0.35em");
            togT.setAttribute("fill", "var(--text-secondary)");
            togT.setAttribute("font-size", "9");
            togT.textContent = "▶";
            togG.appendChild(togT);
            if (ctx.interactive) {
              togG.addEventListener("mousedown", (e) => { e.stopPropagation(); e.preventDefault(); });
              togG.addEventListener("click", (e) => {
                e.stopPropagation(); e.preventDefault();
                node.noteCollapsed = false;
                ctx.markDirty(); saveState(); ctx.rerender(); updatePanel();
              });
            }
            g.appendChild(togG);

            if (ctx.interactive) {
              // Click on the spine expands the note too
              g.addEventListener("click", (e) => {
                if (e.target.closest(".note-fold-toggle") || e.target.closest(".note-delete-btn")) return;
                node.noteCollapsed = false;
                ctx.markDirty(); saveState(); ctx.rerender(); updatePanel();
              });

              // Trash button (bottom-right, visible on hover)
              const trashG = document.createElementNS("http://www.w3.org/2000/svg", "g");
              trashG.setAttribute("class", "note-delete-btn");
              trashG.setAttribute("transform", `translate(${nw - 4},${nh - 4})`);
              const trashBody = document.createElementNS("http://www.w3.org/2000/svg", "path");
              trashBody.setAttribute("d", "M-6,-5 L-5,6 C-5,7.5 5,7.5 5,6 L6,-5 Z");
              trashBody.setAttribute("fill", "var(--text-muted)");
              trashBody.setAttribute("opacity", "0.7");
              trashG.appendChild(trashBody);
              const trashLid = document.createElementNS("http://www.w3.org/2000/svg", "path");
              trashLid.setAttribute("d", "M-7,-5 L7,-5 M-3,-5 L-3,-7 C-3,-8 3,-8 3,-7 L3,-5");
              trashLid.setAttribute("fill", "none");
              trashLid.setAttribute("stroke", "var(--text-muted)");
              trashLid.setAttribute("stroke-width", "1.2");
              trashLid.setAttribute("opacity", "0.7");
              trashG.appendChild(trashLid);
              const trashHit = document.createElementNS("http://www.w3.org/2000/svg", "rect");
              trashHit.setAttribute("x", "-9");
              trashHit.setAttribute("y", "-9");
              trashHit.setAttribute("width", "18");
              trashHit.setAttribute("height", "18");
              trashHit.setAttribute("fill", "transparent");
              trashG.appendChild(trashHit);
              trashG.addEventListener("click", (e) => {
                e.stopPropagation();
                e.preventDefault();
                ctx.deleteNodeById(node.id, node);
              });
              g.appendChild(trashG);
            }
          } else {

          // Folded corner triangle
          const fold = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
          const fx = nw, fy = 0;
          fold.setAttribute("points",
            `${fx},${fy} ${fx - foldSize},${fy} ${fx},${fy + foldSize}`);
          fold.setAttribute("class", "note-fold-triangle");
          g.appendChild(fold);

          // Text wrapping for note - top-left aligned
          const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          txt.setAttribute("class", "node-text");
          txt.setAttribute("text-anchor", "start");
          txt.setAttribute("fill", "var(--text-primary)");
          txt.setAttribute("font-size", "12px");

          if (!(ctx.inlineEditId && ctx.inlineEditId === node.id)) {
            const padX = 6;
            const padY = 6;
            const textX = padX;
            const maxCharsPerLine = Math.max(5, Math.floor((nw - padX * 2) / 6.2));
            // Title (name) - bold, shown at top
            const titleText = node.name || "";
            // Body (note field) - normal weight, shown below title
            const bodyText = node.note || "";

            // v0.5.10: segment-aware layout. The source text is tokenized
            // (parseNoteSegments), broken into visual lines with atomic
            // segments (layoutNoteLine) and rendered per segment: plain
            // text as tspans, block references [[id|label]] as clickable
            // chips embedded in the text flow.
            const allLines = [];
            const pushSourceLine = (sourceLine, isTitle, si) => {
              const segs = parseNoteSegments(sourceLine);
              if (segs.length === 0) {
                // old behaviour: a blank line mid-text is a spacer line,
                // a leading blank line is skipped
                if (si > 0) allLines.push({ segs: [], isTitle });
                return;
              }
              layoutNoteLine(segs, isTitle, maxCharsPerLine, allLines, node);
            };
            if (titleText) {
              titleText.split('\n').forEach((seg, si) => {
                pushSourceLine(seg, true, si);
              });
            }
            if (bodyText) {
              bodyText.split('\n').forEach((seg, si) => {
                pushSourceLine(seg, false, si);
              });
            }
            // Fallback if both are empty
            if (allLines.length === 0) {
              allLines.push({ segs: [{ type: "text", text: "Заметка", isTitle: false }], isTitle: false });
            }

            const lineH = 15;
            const maxLines = Math.floor((nh - padY - 4) / lineH);
            const visibleLines = allLines.slice(0, Math.max(1, maxLines));
            const startTextY = padY + lineH * 0.8;

            visibleLines.forEach((line, li) => {
              const baseY = startTextY + li * lineH;
              let xCursor = textX;
              const textEl = document.createElementNS("http://www.w3.org/2000/svg", "text");
              textEl.setAttribute("class", "node-text");
              textEl.setAttribute("text-anchor", "start");
              textEl.setAttribute("fill", "var(--text-primary)");
              textEl.setAttribute("font-size", "12px");
              let hasText = false;
              line.segs.forEach((seg) => {
                if (seg.type === "text") {
                  const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
                  tspan.setAttribute("x", xCursor + "px");
                  tspan.setAttribute("y", baseY + "px");
                  if (seg.isTitle) {
                    tspan.setAttribute("font-weight", "bold");
                    tspan.setAttribute("font-size", "12px");
                  } else {
                    tspan.setAttribute("font-size", "11px");
                  }
                  tspan.textContent = seg.text;
                  textEl.appendChild(tspan);
                  xCursor += seg.text.length * (seg.isTitle ? 7.2 : 6.2);
                  hasText = true;
                } else {
                  // v0.5.10: clickable block-link chip in the text flow
                  const chipW = noteLinkChipWidth(seg.label);
                  g.appendChild(
                    makeNoteLinkChipEl(seg.id, seg.label, xCursor, baseY, node, ctx.interactive),
                  );
                  xCursor += chipW;
                }
              });
              if (hasText) g.appendChild(textEl);
            });
          }
          g.appendChild(txt);

          if (ctx.interactive) {
            // Trash/delete button (bottom-right corner, visible on hover)
            const trashG = document.createElementNS("http://www.w3.org/2000/svg", "g");
            trashG.setAttribute("class", "note-delete-btn");
            const trashX = nw - 4;
            const trashY = nh - 4;
            trashG.setAttribute("transform", `translate(${trashX},${trashY})`);
            // Trash can body
            const trashBody = document.createElementNS("http://www.w3.org/2000/svg", "path");
            trashBody.setAttribute("d", "M-6,-5 L-5,6 C-5,7.5 5,7.5 5,6 L6,-5 Z");
            trashBody.setAttribute("fill", "var(--text-muted)");
            trashBody.setAttribute("opacity", "0.7");
            trashG.appendChild(trashBody);
            // Trash lid
            const trashLid = document.createElementNS("http://www.w3.org/2000/svg", "path");
            trashLid.setAttribute("d", "M-7,-5 L7,-5 M-3,-5 L-3,-7 C-3,-8 3,-8 3,-7 L3,-5");
            trashLid.setAttribute("fill", "none");
            trashLid.setAttribute("stroke", "var(--text-muted)");
            trashLid.setAttribute("stroke-width", "1.2");
            trashLid.setAttribute("opacity", "0.7");
            trashG.appendChild(trashLid);
            // Invisible hit area
            const trashHit = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            trashHit.setAttribute("x", "-9");
            trashHit.setAttribute("y", "-9");
            trashHit.setAttribute("width", "18");
            trashHit.setAttribute("height", "18");
            trashHit.setAttribute("fill", "transparent");
            trashG.appendChild(trashHit);

            trashG.addEventListener("click", (e) => {
              e.stopPropagation();
              e.preventDefault();
              ctx.deleteNodeById(node.id, node);
            });
            g.appendChild(trashG);

            // Collapse toggle (fold to spine) - left of the note's top-left
            // corner, mirrors the gear button
            const foldTogG = document.createElementNS("http://www.w3.org/2000/svg", "g");
            foldTogG.setAttribute("class", "note-fold-toggle");
            foldTogG.setAttribute("transform", `translate(-10,2)`);
            const foldTogC = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            foldTogC.setAttribute("r", "7");
            foldTogC.setAttribute("fill", "var(--collapse-bg)");
            foldTogC.setAttribute("stroke", "var(--collapse-stroke)");
            foldTogC.setAttribute("stroke-width", "1");
            foldTogG.appendChild(foldTogC);
            const foldTogT = document.createElementNS("http://www.w3.org/2000/svg", "text");
            foldTogT.setAttribute("text-anchor", "middle");
            foldTogT.setAttribute("dy", "0.35em");
            foldTogT.setAttribute("fill", "var(--text-secondary)");
            foldTogT.setAttribute("font-size", "9");
            foldTogT.textContent = "▼";
            foldTogG.appendChild(foldTogT);
            foldTogG.addEventListener("mousedown", (e) => { e.stopPropagation(); e.preventDefault(); });
            foldTogG.addEventListener("click", (e) => {
              e.stopPropagation(); e.preventDefault();
              node.noteCollapsed = true;
              ctx.markDirty(); saveState(); ctx.rerender(); updatePanel();
              closeNotePopup();
            });
            g.appendChild(foldTogG);

            // Resize handles when selected
            if (ctx.isNodeSelected(node.id, node)) {
              // Handles are positioned relative to the note's top-left corner
              const handles = [
                { x: 0, y: 0, cursor: "nw-resize", dx: -1, dy: -1 },
                { x: nw, y: 0, cursor: "ne-resize", dx: 1, dy: -1 },
                { x: 0, y: nh, cursor: "sw-resize", dx: -1, dy: 1 },
                { x: nw, y: nh, cursor: "se-resize", dx: 1, dy: 1 },
                { x: nw / 2, y: 0, cursor: "ns-resize", dx: 0, dy: -1 },
                { x: nw / 2, y: nh, cursor: "ns-resize", dx: 0, dy: 1 },
                { x: 0, y: nh / 2, cursor: "ew-resize", dx: -1, dy: 0 },
                { x: nw, y: nh / 2, cursor: "ew-resize", dx: 1, dy: 0 },
              ];
              handles.forEach(h => {
                const handle = document.createElementNS("http://www.w3.org/2000/svg", "rect");
                handle.setAttribute("x", h.x - 4);
                handle.setAttribute("y", h.y - 4);
                handle.setAttribute("width", 8);
                handle.setAttribute("height", 8);
                handle.setAttribute("fill", "var(--accent-bg)");
                handle.setAttribute("stroke", "var(--accent)");
                handle.setAttribute("stroke-width", "1");
                handle.style.cursor = h.cursor;
                handle.classList.add("note-resize-handle");

                handle.addEventListener("mousedown", (e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  const startX = e.clientX;
                  const startY = e.clientY;
                  const origW = node.w || 160;
                  const origH = node.h || 100;
                  const origX = node.x;
                  const origY = node.y;
                  const onMove = (ev) => {
                    const ddx = (ev.clientX - startX) / ws().graphTransform.scale;
                    const ddy = (ev.clientY - startY) / ws().graphTransform.scale;
                    let newW = origW, newH = origH;
                    // Corner-anchored resize: resizing happens relative to the
                    // note's top-left corner. Right/bottom handles change w/h,
                    // left/top handles also move the corner itself.
                    if (h.dx > 0) {
                      newW = Math.max(60, origW + ddx);
                    } else if (h.dx < 0) {
                      const w2 = origW - ddx;
                      if (w2 < 60) { node.x = origX + origW - 60; newW = 60; }
                      else { node.x = origX + ddx; newW = w2; }
                    }
                    if (h.dy > 0) {
                      newH = Math.max(40, origH + ddy);
                    } else if (h.dy < 0) {
                      const h2 = origH - ddy;
                      if (h2 < 40) { node.y = origY + origH - 40; newH = 40; }
                      else { node.y = origY + ddy; newH = h2; }
                    }
                    node.w = Math.round(newW);
                    node.h = Math.round(newH);
                    ctx.markDirty();
                    ctx.rerender();
                  };
                  const onUp = () => {
                    document.removeEventListener("mousemove", onMove);
                    document.removeEventListener("mouseup", onUp);
                  };
                  document.addEventListener("mousemove", onMove);
                  document.addEventListener("mouseup", onUp);
                });
                g.appendChild(handle);
              });
            }
          }
          } // end expanded note branch
        } else {
          // Regular shape rendering
          const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");
          shape.setAttribute("d", getNodeShapePath(node.shape));
          shape.setAttribute("class", "node-shape");
          const fillColor = node.fill ? colorToHex(node.fill) : null;
          shape.setAttribute("fill", fillColor || "var(--node-fill)");
          g.appendChild(shape);

          // Text - with wrapping
          const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          txt.setAttribute("class", "node-text");
          txt.setAttribute("text-anchor", "middle");
          txt.setAttribute("fill", "var(--text-primary)");
          txt.setAttribute("font-size", "11px");

          if (!(ctx.inlineEditId && ctx.inlineEditId === node.id)) {
            const maxCharsPerLine = 22;
            const text = node.name || "";
            const lines = [];
            let remaining = text;
            while (remaining.length > maxCharsPerLine) {
              let breakIdx = remaining.lastIndexOf(' ', maxCharsPerLine);
              if (breakIdx <= 0) breakIdx = maxCharsPerLine;
              lines.push(remaining.substring(0, breakIdx));
              remaining = remaining.substring(breakIdx).trimStart();
            }
            if (remaining.length > 0) lines.push(remaining);

            const lineH = 13;
            const totalH = lines.length * lineH;
            const startY = -(totalH / 2) + lineH / 2;

            lines.forEach((line, li) => {
              const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
              tspan.setAttribute("x", "0");
              tspan.setAttribute("dy", li === 0 ? startY + "px" : lineH + "px");
              tspan.textContent = line;
              txt.appendChild(tspan);
            });
          }
          g.appendChild(txt);
        }

        // v0.6.1: подпись значения аргумента над блоком — работает, когда в
        // меню фильтра (воронка) включено «Отображать значения аргумента в
        // схеме» или активен «глаз» аргумента в панели свойств. Замещающий
        // режим: показывается значение одного выбранного аргумента
        if (filterState.argDisplay && filterState.argDisplay.enabled) {
          const adArg = getArgById(filterState.argDisplay.argId);
          if (
            adArg &&
            node.args &&
            filterState.argDisplay.argId in node.args
          ) {
            const adVal = node.args[filterState.argDisplay.argId];
            if (adVal !== undefined && adVal !== null && adVal !== "") {
              const adText =
                adArg.name +
                ": " +
                (adArg.type === "bool"
                  ? adVal === true
                    ? "да"
                    : "нет"
                  : String(adVal));
              const adLbl = document.createElementNS(
                "http://www.w3.org/2000/svg",
                "text",
              );
              adLbl.setAttribute("class", "arg-value-label");
              adLbl.setAttribute("text-anchor", "middle");
              if (node.shape === "note") {
                const nwL = node.noteCollapsed ? NOTE_SPINE_W : (node.w || 160);
                adLbl.setAttribute("x", nwL / 2);
                adLbl.setAttribute("y", -8);
              } else {
                adLbl.setAttribute("y", -hh - 9);
              }
              adLbl.textContent =
                adText.length > 60 ? adText.slice(0, 59) + "…" : adText;
              g.appendChild(adLbl);
            }
          }
        }

        // v0.6.0b: бейдж спец-фильтра согласования (? — NULL/pending,
        // ✓ — 1/approved, ✗ — 0/rejected); клик открывает попап ответа
        if (node.coordination) {
          const badge = document.createElementNS("http://www.w3.org/2000/svg", "g");
          badge.setAttribute("class", "coord-badge coord-" + node.coordination);
          if (node.shape === "note") {
            const bw = node.noteCollapsed ? NOTE_SPINE_W : (node.w || 160);
            badge.setAttribute("transform", "translate(" + (bw + 4) + ",-6)");
          } else {
            badge.setAttribute("transform", "translate(" + (hw + 14) + "," + (-hh - 12) + ")");
          }
          const bc = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          bc.setAttribute("r", "8");
          bc.setAttribute("class", "coord-badge-bg");
          badge.appendChild(bc);
          const bt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          bt.setAttribute("text-anchor", "middle");
          bt.setAttribute("dy", "0.35em");
          bt.setAttribute("class", "coord-badge-text");
          bt.textContent = node.coordination === "pending" ? "?" : (node.coordination === "approved" ? "\u2713" : "\u2717");
          badge.appendChild(bt);
          badge.addEventListener("mousedown", (e) => { e.stopPropagation(); });
          badge.addEventListener("click", (e) => {
            e.stopPropagation(); e.preventDefault();
            openCoordinationPopup(node);
          });
          g.appendChild(badge);
        }

        // Info button (not for note blocks)
        if (node.shape !== "note") {
          const infoG = document.createElementNS("http://www.w3.org/2000/svg", "g");
          infoG.setAttribute("class", "info-btn");
          infoG.setAttribute("transform", `translate(${hw + 14},${-hh + 2})`);
          const infoCircle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          infoCircle.setAttribute("r", "8");
          infoCircle.setAttribute("fill", "var(--info-btn-bg)");
          infoCircle.setAttribute("stroke", "var(--info-btn-stroke)");
          infoCircle.setAttribute("stroke-width", "1");
          infoG.appendChild(infoCircle);
          const infoText = document.createElementNS("http://www.w3.org/2000/svg", "text");
          infoText.setAttribute("text-anchor", "middle");
          infoText.setAttribute("dy", "0.35em");
          infoText.setAttribute("fill", "var(--text-muted)");
          infoText.setAttribute("font-size", "11");
          infoText.setAttribute("font-weight", "bold");
          infoText.textContent = "⚙";
          infoG.appendChild(infoText);

          const isLight = state.theme === "light";
          const hasNote = node.note && node.note.trim().length > 0;
          const hasTodos = node.todos && node.todos.length > 0;
          const hasUnfinishedTodos =
            hasTodos && node.todos.some((t) => !t.done);
          if (hasUnfinishedTodos) {
            infoCircle.setAttribute("fill", isLight ? "#fef2f2" : "#8b2020");
            infoCircle.setAttribute("stroke", "var(--todo-pending)");
            infoText.setAttribute("fill", "var(--todo-pending)");
            infoG.classList.add("has-todo");
          } else if (hasNote || hasTodos) {
            if (hasTodos && !hasNote) {
              infoCircle.setAttribute("fill", "var(--todo-done)");
              infoCircle.setAttribute("stroke", "var(--todo-done)");
              infoText.setAttribute("fill", "#ffffff");
            } else {
              infoCircle.setAttribute("fill", "var(--accent)");
              infoCircle.setAttribute("stroke", "var(--accent)");
              infoText.setAttribute("fill", "#ffffff");
            }
            infoG.classList.add("has-note");
          }

          if (ctx.interactive) {
            infoG.addEventListener("click", (e) => {
              e.stopPropagation();
              ctx.gearClick(node);
            });
          }
          g.appendChild(infoG);

          // v0.5.7: paperclip indicator next to the gear (top-right corner)
          // for blocks that have attachments. Click opens the same popup.
          const attCount = (node.attachments || []).length;
          if (attCount > 0) {
            const attG = document.createElementNS("http://www.w3.org/2000/svg", "g");
            attG.setAttribute("class", "att-indicator-btn");
            attG.setAttribute("transform", `translate(${hw + 31},${-hh + 2})`);
            const attTitle = document.createElementNS("http://www.w3.org/2000/svg", "title");
            attTitle.textContent =
              "Вложения (" + attCount + ") — открыть карточку блока";
            attG.appendChild(attTitle);
            const attCircle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            attCircle.setAttribute("r", "7");
            attCircle.setAttribute("fill", "var(--info-btn-bg)");
            attCircle.setAttribute("stroke", "var(--info-btn-stroke)");
            attCircle.setAttribute("stroke-width", "1");
            attG.appendChild(attCircle);
            const attText = document.createElementNS("http://www.w3.org/2000/svg", "text");
            attText.setAttribute("text-anchor", "middle");
            attText.setAttribute("dy", "0.35em");
            attText.setAttribute("fill", "var(--text-secondary)");
            attText.setAttribute("font-size", "8");
            attText.textContent = "📎";
            attG.appendChild(attText);
            if (ctx.interactive) {
              attG.addEventListener("click", (e) => {
                e.stopPropagation();
                ctx.gearClick(node);
              });
            }
            g.appendChild(attG);
          }
        } // end if not note

        // Connection port (not for note blocks)
        if (node.shape !== "note" && ctx.interactive) {
          if (ctx.nodePorts) {
            // v0.5.6: assembly frames provide their own ports (link drag)
            ctx.nodePorts(g, node, hw, hh);
          } else {
            const portX = hw;
            const portCircle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            portCircle.setAttribute("cx", portX);
            portCircle.setAttribute("cy", 0);
            portCircle.setAttribute("r", "6");
            portCircle.setAttribute("fill", "var(--port-bg)");
            portCircle.setAttribute("stroke", "var(--port-stroke)");
            portCircle.setAttribute("stroke-width", "1.5");
            portCircle.style.cursor = "crosshair";
            portCircle.setAttribute("class", "connection-port");

            portCircle.addEventListener("mousedown", (e) => {
              e.stopPropagation();
              e.preventDefault();
              connectingNode = node.id;
              connectSourceNode = node;
              // Calculate absolute port position.
              // v0.5.7: the temp edge is drawn in absolute graph
              // coordinates — for a block inside an assembly frame the
              // port resolves through the frame origin
              const p = schemeAbsPointForScope(
                schemeScopeOfNodeObj(node),
                node.x + portX,
                node.y,
              );
              connectSourcePort = { x: p.x, y: p.y };
              tempEdgeEnd = { x: p.x, y: p.y };
              // v0.5.14: жест привязки — таймер удержания стартует сразу,
              // пиктограммы появляются без движения мыши (dwell по таймеру)
              if (window.VPLayout && VPLayout.gesture && VPLayout.gesture.onConnectStart) {
                try { VPLayout.gesture.onConnectStart(e, node); } catch (err) { /* ignore */ }
              }
            });

            g.appendChild(portCircle);
          }
        } // end if not note

        if (!ctx.interactive) {
          // v0.5.6: display-only content (nested frames inside inserted
          // assemblies) — no interaction handlers; dblclick to open the
          // scheme file is handled by the frame itself
          nodesLayer.appendChild(g);
          return;
        }

        // Drag / selection
        g.addEventListener("mousedown", (e) => {
          if (ctx.nodeMouseDown) {
            ctx.nodeMouseDown(node, e);
            return;
          }
          if (schemeLocked) { e.stopPropagation(); e.preventDefault(); return; }
          if (
            e.target.closest(".connection-port") ||
            e.target.closest(".info-btn") ||
            e.target.closest(".note-resize-handle") ||
            e.target.closest(".note-delete-btn")
          )
            return;
          e.stopPropagation();
          if (ctx.nodeMouseDownPre) ctx.nodeMouseDownPre(node, e);
          let draggingTarget = node;

          if (e.ctrlKey || e.metaKey) {
            ctrlDragSource = node;
            ctrlDragOrigPos = { x: node.x, y: node.y };
            ctrlDragCopy = null;
            ctrlDragActivated = false;
            draggingTarget = node;
            // Don't change selection when Ctrl is held - preserve multi-selection
            // Ensure this node is in the selection
            if (!ctx.isNodeSelected(node.id, node)) {
              selectedNodes.push(node.id);
              selectedNodeRefs.push(node);
              selectedEdge = null;
              selectedEdgeRef = null;
              selectedSubgraph = null;
              selectedSubgraphRef = null;
            }
            ctx.rerender();
            updatePanel();
            updateSelectionInfo();
            updateSubgraphButton();
          } else {
            ctx.selectNode(node.id, e.shiftKey, node);
          }

          // v0.5.16: коммит отложенного чекпойна подстройки параметров группы —
          // перетаскивание блока образует СЛЕДУЮЩУЮ операцию, а не продолжает её
          if (window.VPParamUndo) window.VPParamUndo.flush();
          draggingNode = draggingTarget;
          // v0.5.5: a plain click must not flag the workspace as changed
          dragMoved = false;
          dragMovedFlagArmed = true;
          // v0.5.7: scope-aware — a block inside an assembly frame is
          // dragged in the coordinate space of ITS scheme (relative to
          // the frame), so the drag offset resolves through the frame
          const spos = schemePosForNodeObj(draggingTarget, e);
          dragOffset.x = spos.x - draggingTarget.x;
          dragOffset.y = spos.y - draggingTarget.y;
          dragOrigPos = { x: draggingTarget.x, y: draggingTarget.y };
        });

        g.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          if (ctx.nodeDblClick) {
            ctx.nodeDblClick(node, e);
            return;
          }
          startInlineEditNode(node.id, node);
        });

        g.addEventListener("contextmenu", (e) => {
          if (ctx.nodeContextMenu) {
            ctx.nodeContextMenu(node, e);
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          showNodeContextMenu(e.clientX, e.clientY, node);
        });

        nodesLayer.appendChild(g);
      }

      // ==================== MAIN RENDERER ====================
      // v0.5.8: THE single renderer for BOTH normal schemes (*.gmem) and
      // assemblies (*.gmemas). Previously assemblies were delegated to a
      // separate renderAssemblyCanvas with its own orchestration and a
      // duplicated frame-body pass — that second engine is gone. An
      // assembly here is just a scheme canvas that additionally owns
      // frames (schemes on the field, drawn with the same primitives and
      // translated by their frame origin) and cross-scheme links (drawn
      // by the same edge engine as normal connections).
      //
      // Natural layering of the canvas (single SVG):
      //   subgraphs-layer        root subgraph fills + borders
      //   frame-bodies-layer     scheme canvases of frames + subgraph fills
      //   edges-layer            root connections + cross-scheme links
      //   nodes-layer            root blocks + frame chrome/borders/content
      //   edge-controls-layer    hover controls of root edges and links
      // This yields the required z-order without special cases: links run
      // above the scheme canvases and subgraph fills, below the frame
      // borders, headers and blocks.
      function renderGraph() {
        const w = ws();
        const isAsm = !!(w && w.kind === "assembly");
        updateToolbarMode();
        if (typeof activeInlineEdit !== "undefined" && activeInlineEdit)
          activeInlineEdit.updatePos();
        const vp = document.getElementById("graph-viewport");
        const gt = w.graphTransform;
        vp.setAttribute(
          "transform",
          `translate(${gt.x},${gt.y}) scale(${gt.scale})`,
        );
        document.getElementById("zoom-level").textContent =
          Math.round(gt.scale * 100) + "%";

        const nodesLayer = document.getElementById("nodes-layer");
        const edgesLayer = document.getElementById("edges-layer");
        const edgeControlsLayer = document.getElementById(
          "edge-controls-layer",
        );
        const subgraphsLayer = document.getElementById("subgraphs-layer");
        const frameBodiesLayer = document.getElementById("frame-bodies-layer");

        nodesLayer.innerHTML = "";
        edgesLayer.innerHTML = "";
        edgeControlsLayer.innerHTML = "";
        subgraphsLayer.innerHTML = "";
        if (frameBodiesLayer) frameBodiesLayer.innerHTML = "";

        // shared scheme primitives — the same code renders the root scheme
        // AND the contents of frames inside assemblies
        const ctx = makeRootSchemeCtx();

        if (isAsm) {
          // selecting/dragging root elements clears the frame selection
          ctx.nodeMouseDownPre = () => {
            asmSelectedFrames = [];
          };
          ctx.sgMouseDownPre = () => {
            asmSelectedFrames = [];
          };
          ctx.edgeHitClick = (edge, e) => {
            asmSelectedFrames = [];
            selectEdge(edge.id, edge);
          };
          ctx.edgeHitContext = (edge, e) => {
            showContextMenu(e.clientX, e.clientY, [
              {
                label: "🗑 Удалить связь",
                action: () => {
                  w.edges = w.edges.filter((x) => x !== edge);
                  markUnsaved();
                  renderGraph();
                  updatePanel();
                },
              },
            ]);
          };
        }

        // Render subgraphs
        w.subgraphs.forEach((sg) => {
          if (sg.nodeIds.length === 0) return;
          drawSchemeSubgraph(ctx, sg, subgraphsLayer);
        });

        // Render edges
        w.edges.forEach((edge) => {
          drawSchemeEdge(ctx, edge, edgesLayer, edgeControlsLayer);
        });

        // v0.5.8: cross-scheme links of an assembly — same edge engine as
        // the root connections above (arrows, pencil note, snowflake,
        // hover reveal, selection, properties panel)
        if (isAsm) {
          drawAsmLinks(ctx, w.links, edgesLayer, edgeControlsLayer);
        }

        // Render nodes
        w.nodes.forEach((node) => {
          drawSchemeNode(ctx, node, nodesLayer);
        });

        // v0.5.8: frames (schemes on the field) — drawn by the unified
        // frame renderer; their background canvases go to the bottom layer,
        // borders/headers/content above the links
        if (isAsm) {
          (w.frames || []).forEach((fr) => {
            drawAsmFrame(fr, nodesLayer, frameBodiesLayer, 0, true);
          });
        }

        updateSubgraphButton();
        applySearchHighlight();
        // v0.5.11: применить призраков фильтра к новой отрисовке
        applyFilterGhosts();

        // v0.5.4: bright highlight of a block opened via a vplanner:// deeplink
        if (typeof deeplinkHighlight !== "undefined" && deeplinkHighlight) {
          const hlEl = nodesLayer.querySelector(
            '[data-node-id="' + deeplinkHighlight.id + '"]',
          );
          if (hlEl) hlEl.classList.add("vp-deeplink-flash");
        }

        // Keep the block properties popup attached to its block while it moves
        if (notePopupTarget && typeof positionNotePopup === "function") {
          positionNotePopup(notePopupTarget);
        }

        // v0.5.13: оверлей движка раскладки (жесты привязки, отладка)
        if (window.VPLayout) {
          try { window.VPLayout.renderOverlay(); } catch (e) { /* не мешаем рендеру */ }
        }
      }


      function getHighlightColorIndex(el) {
        if (!el.fill) return -1;
        const hex = colorToHex(el.fill);
        if (!hex) return -1;
        return HIGHLIGHT_COLORS.indexOf(hex);
      }

      // ==================== PANEL ====================
      function updatePanel() {
        // v0.5.4/v0.5.5: assemblies use a dedicated panel for frames and
        // frame blocks; root blocks and root edges of the assembly use the
        // standard properties panel (they live in w.nodes / w.edges).
        const wcur = ws();
        if (wcur && wcur.kind === "assembly") {
          const rootSel = selectedNodes.length > 0 || selectedEdge || selectedSubgraph;
          if (!rootSel) {
            renderAsmPanel();
            return;
          }
          const asmPanel0 = document.getElementById("panel-asm-props");
          if (asmPanel0) asmPanel0.style.display = "none";
        }
        const asmPanel = document.getElementById("panel-asm-props");
        if (asmPanel) asmPanel.style.display = "none";
        document.getElementById("panel-no-selection").style.display = "none";
        document.getElementById("panel-node-props").style.display = "none";
        document.getElementById("panel-edge-props").style.display = "none";
        document.getElementById("panel-subgraph-props").style.display = "none";
        document.getElementById("panel-ws-props").style.display = "none";

        if (selectedNodes.length === 1) {
          const node = getSelectedNode();
          if (!node) return;
          // v0.5.7: during/after a Ctrl-drag copy the panel keeps working
          // with the block the copy was made from
          const panelNode =
            ctrlDragPanelNode &&
            ctrlDragPanelNode.wsId === (wcur && wcur.wsId) &&
            node.id === ctrlDragPanelNode.copyId
              ? ctrlDragPanelNode.source
              : node;
          document.getElementById("panel-node-props").style.display = "block";
          document.getElementById("prop-name").value = panelNode.name;
          document.getElementById("prop-shape").value = panelNode.shape;
          document.getElementById("prop-in-gantt").checked =
            panelNode.inGantt !== false;
          const isNote = panelNode.shape === "note";
          // Hide note, todo, gantt sections for note blocks
          const noteSection = document.getElementById("prop-note")?.closest('.panel-section');
          const todoSection = document.getElementById("prop-todo-list")?.closest('.panel-section');
          const ganttSection = document.getElementById("prop-in-gantt")?.closest('.panel-section');
          if (noteSection) {
            noteSection.style.display = "";
            // For note blocks, rename label to "Содержание" and focus the textarea
            const noteLabel = noteSection.querySelector('label');
            if (noteLabel) noteLabel.textContent = isNote ? "Содержание" : "Примечание";
          }
          if (todoSection) todoSection.style.display = isNote ? "none" : "";
          if (ganttSection) ganttSection.style.display = isNote ? "none" : "";
          document.getElementById("prop-note").value = panelNode.note || "";
          // Overdue tracking toggle state
          const trackBtn = document.getElementById("prop-track-overdue-btn");
          const overdueSection = document.getElementById("prop-overdue-section");
          if (trackBtn && overdueSection) {
            overdueSection.style.display = isNote ? "none" : "";
            trackBtn.classList.toggle("active", panelNode.trackOverdue === true);
            trackBtn.classList.toggle("danger", panelNode.trackOverdue === true);
            trackBtn.textContent = panelNode.trackOverdue ? "⏰ Отслеживается" : "⏰ Не отслеживается";
          }
          renderHighlightColors("highlight-colors", panelNode, () => {
            renderGraph();
            renderGantt();
          });
          renderTodoList(panelNode);
          // v0.5.11: значения аргументов схемы/сборки у выбранного блока;
          // v0.6.1: renderGraph — обновить подпись значения над блоком
          const propArgsList = document.getElementById("prop-args-list");
          if (propArgsList) {
            renderNodeArgsEditor(propArgsList, panelNode, () => {
              renderGraph();
              applyFilterGhosts();
            });
          }
          // Attachments section (Electron)
          if (window.renderPanelAttachments) {
            window.renderPanelAttachments(panelNode);
          }
          // Auto-focus note textarea for note blocks
          if (isNote) {
            setTimeout(() => {
              const noteTextarea = document.getElementById("prop-note");
              if (noteTextarea) noteTextarea.focus();
            }, 50);
          }
        } else if (selectedNodes.length > 1) {
          // Multi-selection panel
          document.getElementById("panel-node-props").style.display = "block";
          document.getElementById("prop-name").value =
            `[${selectedNodes.length} нод выделено]`;
          document.getElementById("prop-name").disabled = true;
          document.getElementById("prop-shape").disabled = true;
          document.getElementById("prop-note").style.display = "none";
          document.getElementById("prop-todo-list").innerHTML = "";
          document.querySelector(".add-todo-btn").style.display = "none";
          document.getElementById("highlight-colors").innerHTML = "";
          if (window.renderPanelAttachments) {
            window.renderPanelAttachments(null);
          }
        } else {
          // Reset disabled states
          document.getElementById("prop-name").disabled = false;
          document.getElementById("prop-shape").disabled = false;
          document.getElementById("prop-note").style.display = "";
          document.querySelector(".add-todo-btn").style.display = "";
          // v0.5.11: при мультивыделении редактор аргументов не показывается
          const propArgsList2 = document.getElementById("prop-args-list");
          if (propArgsList2) propArgsList2.innerHTML = "";
          if (window.renderPanelAttachments) {
            window.renderPanelAttachments(null);
          }
        }

        if (selectedEdge) {
          const edge = getSelectedEdge();
          if (!edge) return;
          document.getElementById("panel-edge-props").style.display = "block";
          document.getElementById("edge-label-input").value = edge.label || "";
          document.getElementById("edge-arrow-start").value =
            edge.arrowStart || "none";
          document.getElementById("edge-arrow-end").value =
            edge.arrowEnd || "arrow";
          // Freeze toggle state
          const freezeBtn = document.getElementById("edge-freeze-btn");
          if (freezeBtn) {
            freezeBtn.classList.toggle("active", edge.freeze === true);
            freezeBtn.textContent = edge.freeze ? "❄ Заморожена" : "❄ Не заморожена";
          }
        }

        if (selectedSubgraph) {
          const sg = getSelectedSubgraph();
          if (!sg) return;
          // v0.5.7: the node list resolves in the subgraph's OWN scheme
          const sgScope = selectedSubgraphRef
            ? findSchemeScopeOfObj(selectedSubgraphRef)
            : findSchemeScopeOfId(selectedSubgraph);
          const scopeNodes = sgScope ? sgScope.data.nodes || [] : ws().nodes;
          document.getElementById("panel-subgraph-props").style.display =
            "block";
          document.getElementById("subgraph-name").value = sg.name;
          renderGanttColors("subgraph-gantt-colors", sg, (val) =>
            updateSubgraphGanttColor(val),
          );
          const listEl = document.getElementById("subgraph-nodes-list");
          listEl.innerHTML =
            sg.nodeIds
              .map((nid) => {
                const n = scopeNodes.find((x) => x.id === nid);
                return n ? `${n.id}: ${n.name}` : nid;
              })
              .join("<br>") || "(пусто)";
          renderHighlightColors("subgraph-highlight-colors", sg, () => {
            renderGraph();
            renderGantt();
          });
        }

        if (selectedNodes.length === 0 && !selectedEdge && !selectedSubgraph) {
          document.getElementById("panel-ws-props").style.display = "block";
          // v0.5.11: менеджер аргументов схемы/сборки (когда ничего не выделено)
          const argsMgr = document.getElementById("args-manager-list");
          if (argsMgr) renderArgumentsManager(argsMgr);
        }

        // v0.5.11: состояние кнопки объединения в сабграф синхронизируется
        // и при смене выделения из панели свойств
        if (typeof updateSubgraphButton === "function") updateSubgraphButton();

        renderGlobalTodos();
      }

      function renderGanttColors(containerId, entity, onUpdate) {
        const container = document.getElementById(containerId);
        if (!container) return;
        container.innerHTML = "";
        const currentColor = entity.ganttColor || null;
        const inGantt = entity.inGantt !== false;

        COLOR_NAMES.forEach((colorName) => {
          const c = COLOR_MAP[colorName];
          const btn = document.createElement("div");
          btn.className =
            "highlight-color-btn" + (currentColor === colorName ? " active" : "");
          btn.style.background = c;

          if (!inGantt) {
            btn.style.opacity = "0.3";
            btn.style.pointerEvents = "none";
            btn.style.filter = "grayscale(100%)";
          }

          btn.title = currentColor === colorName ? "Отменить выбор цвета" : "Выбрать этот цвет";
          btn.onclick = () => {
            if (!inGantt) return;
            // Toggle: if already selected, deselect (set null); otherwise select
            const newColor = (entity.ganttColor === colorName) ? null : colorName;
            onUpdate(newColor);
            updatePanel();
          };
          container.appendChild(btn);
        });
      }

      function renderHighlightColors(containerId, el, onChange) {
        const container = document.getElementById(containerId);
        if (!container) return;
        container.innerHTML = "";
        // v0.5.7: "бесцветный" — clears the color highlight
        const noneBtn = document.createElement("div");
        const noneActive = !el.fill;
        noneBtn.className =
          "highlight-color-btn highlight-color-none" + (noneActive ? " active" : "");
        noneBtn.title = noneActive ? "Бесцветный (выбран)" : "Бесцветный — убрать выделение цветом";
        noneBtn.onclick = () => {
          el.fill = null;
          markUnsaved();
          renderHighlightColors(containerId, el, onChange);
          onChange();
        };
        container.appendChild(noneBtn);
        COLOR_NAMES.forEach((colorName) => {
          const c = COLOR_MAP[colorName];
          const btn = document.createElement("div");
          const isActive = el.fill === colorName;
          btn.className =
            "highlight-color-btn" + (isActive ? " active" : "");
          btn.style.background = c;
          btn.title = isActive ? "Отменить выбор цвета" : getHighlightNote(colorName);
          btn.onclick = () => {
            // Single-select: toggle - if already selected, deselect; otherwise select
            el.fill = isActive ? null : colorName;
            markUnsaved();
            renderHighlightColors(containerId, el, onChange);
            onChange();
          };
          container.appendChild(btn);
        });
      }

      function renderTodoList(node) {
        const container = document.getElementById("prop-todo-list");
        container.innerHTML = "";
        if (!node.todos) node.todos = [];
        const parentDuration = node.ganttDuration || 3;
        node.todos.forEach((todo, i) => {
          const item = document.createElement("div");
          item.className = "todo-item";
          item.style.flexWrap = "wrap";
          // Star (priority) button
          const starBtn = document.createElement("button");
          starBtn.className = "todo-star " + (todo.priority ? "active" : "inactive");
          starBtn.textContent = todo.priority ? "★" : "☆";
          starBtn.title = todo.priority ? "Убрать приоритет" : "Высокий приоритет";
          starBtn.onclick = () => {
            todo.priority = !todo.priority;
            markUnsaved();
            renderTodoList(node);
            renderGlobalTodos();
          };
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = todo.done;
          cb.style.marginTop = "2px";
          cb.onchange = () => {
            todo.done = cb.checked;
            if (todo.done) todo.priority = false; // Remove priority when done
            markUnsaved();
            renderGraph();
            renderGlobalTodos();
            if (todo.done) {
              txt.classList.add("done");
            } else {
              txt.classList.remove("done");
            }
          };
          const txt = document.createElement("input");
          txt.type = "text";
          txt.className = "todo-text" + (todo.done ? " done" : "");
          txt.value = todo.text;
          txt.placeholder = "Текст задачи...";
          txt.oninput = () => {
            todo.text = txt.value;
            markUnsaved();
          };
          const del = document.createElement("button");
          del.className = "todo-del";
          del.textContent = "✕";
          del.onclick = () => {
            node.todos.splice(i, 1);
            markUnsaved();
            renderGraph();
            renderGantt();
            renderTodoList(node);
          };

          // Range slider
          const sliderWrap = document.createElement("div");
          sliderWrap.style.cssText = "flex:1;position:relative;height:18px;display:" + (todo.todoTimed ? "block" : "none") + ";";
          const sliderBg = document.createElement("div");
          sliderBg.style.cssText = "position:absolute;top:6px;left:0;right:0;height:6px;background:var(--bg-tertiary);border-radius:3px;border:1px solid var(--border-color);";
          const sliderFill = document.createElement("div");
          sliderFill.style.cssText = "position:absolute;top:6px;height:6px;background:var(--accent-bg);border-radius:3px;";

          const startHandle = document.createElement("div");
          startHandle.style.cssText = "position:absolute;top:2px;width:10px;height:14px;background:var(--accent);border-radius:2px;cursor:ew-resize;z-index:2;";
          const endHandle = document.createElement("div");
          endHandle.style.cssText = "position:absolute;top:2px;width:10px;height:14px;background:var(--accent);border-radius:2px;cursor:ew-resize;z-index:2;";

          // Label showing days
          const dayLabel = document.createElement("span");
          dayLabel.style.cssText = "font-size:10px;color:var(--text-muted);white-space:nowrap;min-width:60px;text-align:right;";

          const updateSliderVisual = () => {
            const tStart = todo.todoStart || 0;
            const tDur = todo.todoDuration || 1;
            const tEnd = tStart + tDur;
            const maxVal = parentDuration;
            const leftPct = Math.min(100, (tStart / maxVal) * 100);
            const rightPct = Math.min(100, (tEnd / maxVal) * 100);
            sliderFill.style.left = leftPct + "%";
            sliderFill.style.width = (rightPct - leftPct) + "%";
            startHandle.style.left = "calc(" + leftPct + "% - 5px)";
            endHandle.style.left = "calc(" + rightPct + "% - 5px)";
            const unitName = isUnitsMode() ? "у.е." : "д";
            dayLabel.textContent = unitName + " " + tStart + "-" + tEnd;
          };
          updateSliderVisual();

          // Drag logic for handles
          let dragHandle = null;
          const onHandleMouseDown = (e, which) => {
            e.preventDefault();
            e.stopPropagation();
            dragHandle = which;
            const startX = e.clientX;
            const origStart = todo.todoStart || 0;
            const origDur = todo.todoDuration || 1;
            const sliderRect = sliderBg.getBoundingClientRect();
            const pxPerDay = sliderRect.width / parentDuration;

            const onMove = (ev) => {
              const dx = ev.clientX - startX;
              const dDays = Math.round(dx / pxPerDay);
              if (dragHandle === "start") {
                const newStart = Math.max(0, Math.min(origStart + dDays, origStart + origDur - 1));
                todo.todoStart = newStart;
                todo.todoDuration = origStart + origDur - newStart;
              } else {
                const newEnd = Math.max(origStart + origDur + dDays, origStart + 1);
                todo.todoDuration = newEnd - origStart;
              }
              markUnsaved();
              updateSliderVisual();
              renderGantt();
            };
            const onUp = () => {
              dragHandle = null;
              document.removeEventListener("mousemove", onMove);
              document.removeEventListener("mouseup", onUp);
              // Sync: if todo extends beyond parent, expand parent
              if (todo.todoStart + todo.todoDuration > node.ganttDuration) {
                node.ganttDuration = todo.todoStart + todo.todoDuration;
                autoExtendGanttEndDate();
              }
              markUnsaved();
              renderGantt();
              renderTodoList(node);
            };
            document.addEventListener("mousemove", onMove);
            document.addEventListener("mouseup", onUp);
          };
          startHandle.addEventListener("mousedown", (e) => onHandleMouseDown(e, "start"));
          endHandle.addEventListener("mousedown", (e) => onHandleMouseDown(e, "end"));

          // Click on background to set range
          sliderBg.addEventListener("mousedown", (e) => {
            if (!todo.todoTimed) return;
            e.preventDefault();
            const rect = sliderBg.getBoundingClientRect();
            const pct = (e.clientX - rect.left) / rect.width;
            const day = Math.max(0, Math.round(pct * parentDuration));
            // If click is before current range, move start; otherwise move end
            if (day < todo.todoStart) {
              todo.todoDuration = (todo.todoStart + todo.todoDuration) - day;
              todo.todoStart = day;
            } else {
              todo.todoDuration = Math.max(1, day - todo.todoStart);
            }
            markUnsaved();
            updateSliderVisual();
            renderGantt();
          });

          sliderWrap.appendChild(sliderBg);
          sliderWrap.appendChild(sliderFill);
          sliderWrap.appendChild(startHandle);
          sliderWrap.appendChild(endHandle);

          // === TIME RANGE EDITOR (v0.4.1 redesign) ===
          item.appendChild(starBtn);
          item.appendChild(cb);
          item.appendChild(txt);
          item.appendChild(del);

          if (!todo.todoTimed) {
            // Compact icon-only button that enables the sub-task time-range
            // editing mode (tooltip explains it; keeps the name field wide)
            const enableBtn = document.createElement("button");
            enableBtn.className = "todo-time-enable";
            enableBtn.innerHTML = "⏱";
            enableBtn.title = "Задать промежуток: включить режим редактирования промежутка выполнения подзадачи";
            enableBtn.onclick = () => {
              todo.todoTimed = true;
              if (todo.todoDuration <= 0) {
                // Initialize: distribute evenly within parent
                const timedCount = node.todos.filter(t => t.todoTimed).length;
                const dur = Math.max(1, Math.round(parentDuration / timedCount));
                todo.todoStart = i * dur;
                todo.todoDuration = dur;
              }
              markUnsaved();
              renderGantt();
              renderTodoList(node);
            };
            item.appendChild(enableBtn);
          } else {
            // Slider row with a disable button on the right
            const timeRow = document.createElement("div");
            timeRow.className = "todo-time-row";
            timeRow.appendChild(sliderWrap);
            timeRow.appendChild(dayLabel);

            const disableBtn = document.createElement("button");
            disableBtn.className = "todo-time-disable";
            disableBtn.innerHTML = "⏻ Выкл.";
            disableBtn.title = "Отключить режим редактирования промежутка выполнения подзадачи";
            disableBtn.onclick = () => {
              todo.todoTimed = false;
              markUnsaved();
              renderGantt();
              renderTodoList(node);
            };
            timeRow.appendChild(disableBtn);

            item.appendChild(timeRow);
          }

          container.appendChild(item);
        });
      }

      function addTodoToSelected() {
        const node = getSelectedNode();
        if (!node) return;
        if (!node.todos) node.todos = [];
        node.todos.push({ text: "", done: false, priority: false, todoTimed: false, todoStart: 0, todoDuration: 0 });
        markUnsaved();
        renderGraph();
        renderGantt();
        renderTodoList(node);
        // Focus the new todo input
        const items = document.querySelectorAll("#prop-todo-list .todo-text");
        if (items.length > 0) items[items.length - 1].focus();
      }

      // Toggle overdue tracking for the selected node (right panel)
      function togglePropOverdue() {
        const node = getSelectedNode();
        if (!node) return;
        node.trackOverdue = !node.trackOverdue;
        markUnsaved();
        saveState();
        renderGraph();
        renderGantt();
        updatePanel();
        if (state.interfaceMode === "kanban") renderKanban();
      }

      // Toggle the freeze flag on the selected edge (right panel)
      function toggleEdgeFreeze() {
        const edge = getSelectedEdge();
        if (!edge) return;
        edge.freeze = !edge.freeze;
        markUnsaved();
        saveState();
        renderGraph();
        renderGantt();
        updatePanel();
      }

      function updatePropName(val) {
        const node = getSelectedNode();
        if (!node) return;
        node.name = val;
        markUnsaved();
        renderGraph();
        renderGantt();
      }
      function updatePropShape(val) {
        const node = getSelectedNode();
        if (!node) return;
        node.shape = resolveShapeName(val);
        markUnsaved();
        renderGraph();
      }
      function updatePropNote(val) {
        const node = getSelectedNode();
        if (!node) return;
        node.note = val;
        markUnsaved();
        renderGraph();
      }
      function updatePropInGantt(val) {
        const node = getSelectedNode();
        if (!node) return;
        node.inGantt = val;
        markUnsaved();
        renderGantt();
        updatePanel();
      }
      function updateSubgraphGanttColor(val) {
        const sg = getSelectedSubgraph();
        if (!sg) return;
        sg.ganttColor = val;
        markUnsaved();
        renderGantt();
      }
      function updateEdgeLabel(val) {
        const edge = getSelectedEdge();
        if (!edge) return;
        edge.label = val;
        markUnsaved();
        renderGraph();
      }
      function updateEdgeArrows() {
        const edge = getSelectedEdge();
        if (!edge) return;
        edge.arrowStart = document.getElementById("edge-arrow-start").value;
        edge.arrowEnd = document.getElementById("edge-arrow-end").value;
        markUnsaved();
        renderGraph();
      }

      function updateSubgraphName(val) {
        const sg = getSelectedSubgraph();
        if (!sg) return;
        sg.name = val;
        markUnsaved();
        renderGraph();
      }

      // ==================== HIGHLIGHT MANAGER ====================
      // ==================== RIGHT PANEL RESIZE & COLLAPSE ====================
      let rightPanelCollapsed = false;
      let rightPanelResizing = false;
      let rightPanelResizeStartX = 0;
      let rightPanelResizeStartW = 0;

      // v0.6.5: кнопка панели — ребёнок wrapper'а и позиционируется CSS-ом
      // (right:100%), поэтому переключение сводится к классу .collapsed:
      // кнопка двигается вместе с панелью сама, без JS-синхронизации
      function toggleRightPanel() {
        const panel = document.getElementById("right-panel");
        const btn = document.getElementById("right-panel-collapse-btn");
        const resize = document.getElementById("right-panel-resize");
        rightPanelCollapsed = !rightPanelCollapsed;
        if (rightPanelCollapsed) {
          panel.classList.add("collapsed");
          resize.style.display = "none";
          btn.textContent = "◀";
        } else {
          panel.classList.remove("collapsed");
          resize.style.display = "";
          btn.textContent = "▶";
        }
        btn.title = rightPanelCollapsed
          ? (window.VPI18N ? window.VPI18N.t("Развернуть панель") : "Развернуть панель")
          : (window.VPI18N ? window.VPI18N.t("Свернуть/развернуть панель") : "Свернуть/развернуть панель");
      }

      // ==================== v0.6.5: СВОРАЧИВАЕМЫЕ РАЗДЕЛЫ ПРАВОГО МЕНЮ ====
      // Треугольник ▼/▶ на линии-разделителе между разделами. Состояние
      // каждой секции хранится в vpStorage (ключ vp_rp_sections), переживает
      // перезапуск и не зависит от перерисовок updatePanel/renderAsmPanel.
      const RP_SECTIONS_KEY = "vp_rp_sections";
      let rpCollapsed = {};

      function loadRpCollapsedState() {
        try {
          const raw = window.vpStorage.get(RP_SECTIONS_KEY);
          const parsed = raw ? JSON.parse(raw) : null;
          rpCollapsed = parsed && typeof parsed === "object" ? parsed : {};
        } catch (err) {
          rpCollapsed = {};
        }
      }

      function saveRpCollapsedState() {
        try {
          window.vpStorage.set(RP_SECTIONS_KEY, JSON.stringify(rpCollapsed));
        } catch (err) {}
      }

      function applyRpCollapsedState() {
        document.querySelectorAll(".rp-collapse-header[data-rp]").forEach((h) => {
          const key = h.getAttribute("data-rp");
          const tri = h.querySelector(".rp-tri");
          const body = h.nextElementSibling;
          if (tri) tri.textContent = rpCollapsed[key] ? "▶" : "▼";
          if (body && body.classList.contains("rp-body")) {
            body.classList.toggle("collapsed", !!rpCollapsed[key]);
          }
        });
      }

      function toggleRpSection(key) {
        rpCollapsed[key] = !rpCollapsed[key];
        saveRpCollapsedState();
        applyRpCollapsedState();
      }

      function setupRightPanelCollapsers() {
        loadRpCollapsedState();
        document.querySelectorAll(".rp-collapse-header[data-rp]").forEach((h) => {
          const key = h.getAttribute("data-rp");
          h.addEventListener("click", () => toggleRpSection(key));
        });
        applyRpCollapsedState();
      }
      window.toggleRpSection = toggleRpSection;

      // ==================== v0.6.5: КНОПКА «ОБНОВИТЬ» (ПЕРЕСЧЁТ ГРУПП) ====
      // На месте бывшей кнопки «Раскладка: отладочные параметры».
      // Обычный клик — window.VPLayout.recomputeAll (пересчитать группы),
      // Ctrl+клик — открыть отладочное меню движка раскладки.
      function updateRecalcGroupsBtn() {
        const btn = document.getElementById("btn-recalc-groups");
        if (!btn) return;
        const w = ws();
        const hasGroups = !!(w && Array.isArray(w.layoutGroups) && w.layoutGroups.length > 0);
        btn.classList.toggle("is-disabled", !hasGroups);
        btn.title = hasGroups
          ? (window.VPI18N ? window.VPI18N.t("Обновить: пересчитать группы раскладки. Ctrl+клик — отладочные параметры раскладки") : "Обновить: пересчитать группы раскладки. Ctrl+клик — отладочные параметры раскладки")
          : (window.VPI18N ? window.VPI18N.t("Обновить: нет групп раскладки для пересчёта. Ctrl+клик — отладочные параметры раскладки") : "Обновить: нет групп раскладки для пересчёта. Ctrl+клик — отладочные параметры раскладки");
      }

      function recalcLayoutGroupsAction() {
        const w = ws();
        if (!w) return;
        const groups = Array.isArray(w.layoutGroups) ? w.layoutGroups : [];
        if (groups.length === 0) {
          showToast(window.VPI18N ? window.VPI18N.t("Групп раскладки нет — пересчитывать нечего") : "Групп раскладки нет — пересчитывать нечего");
          return;
        }
        if (!window.VPLayout || typeof window.VPLayout.recomputeAll !== "function") {
          showToast(window.VPI18N ? window.VPI18N.t("Движок раскладки недоступен") : "Движок раскладки недоступен");
          return;
        }
        // Пересчёт групп корневой схемы (в сборках — группы текущей схемы
        // пересчитываются при её открытии, scope — {frame:null, data:ws()})
        const n = window.VPLayout.recomputeAll({ frame: null, data: w });
        renderGraph();
        showToast((window.VPI18N ? window.VPI18N.t("Пересчитано групп") : "Пересчитано групп") + ": " + n);
      }

      function toggleGlobalTodos() {
        // v0.6.5: раздел переведён на общий механизм сворачивания;
        // функция оставлена для совместимости вызовов
        toggleRpSection("todos");
      }
      window.toggleGlobalTodos = toggleGlobalTodos;

      function setupRightPanelResize() {
        const resizeHandle = document.getElementById("right-panel-resize");
        const panel = document.getElementById("right-panel");

        resizeHandle.addEventListener("mousedown", (e) => {
          if (rightPanelCollapsed) return;
          e.preventDefault();
          rightPanelResizing = true;
          rightPanelResizeStartX = e.clientX;
          rightPanelResizeStartW = panel.offsetWidth;
          document.body.style.cursor = "ew-resize";
          document.body.style.userSelect = "none";
        });

        document.addEventListener("mousemove", (e) => {
          if (!rightPanelResizing) return;
          const diff = rightPanelResizeStartX - e.clientX;
          const newW = Math.max(180, Math.min(600, rightPanelResizeStartW + diff));
          panel.style.width = newW + "px";
        });

        document.addEventListener("mouseup", () => {
          if (rightPanelResizing) {
            rightPanelResizing = false;
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
          }
        });
      }

      // ==================== GLOBAL TODO LIST ====================
      function renderGlobalTodos() {
        const container = document.getElementById("global-todos-list");
        if (!container) return;
        container.innerHTML = "";
        const w = ws();
        if (!w) return;

        // Gather all nodes with uncompleted todos, sort: priority uncompleted first
        const nodesWithTodos = w.nodes.filter(n => n.todos && n.todos.some(t => !t.done));
        // Sort: nodes with high-priority uncompleted todos come first
        nodesWithTodos.sort((a, b) => {
          const aHasPriority = a.todos.some(t => !t.done && t.priority);
          const bHasPriority = b.todos.some(t => !t.done && t.priority);
          if (aHasPriority && !bHasPriority) return -1;
          if (!aHasPriority && bHasPriority) return 1;
          return 0;
        });

        if (nodesWithTodos.length === 0) {
          container.innerHTML = '<div style="font-size:11px;color:var(--text-muted);padding:4px 0;">' + (window.VPI18N ? window.VPI18N.t("Нет невыполненных задач") : "Нет невыполненных задач") + '</div>';
          return;
        }

        nodesWithTodos.forEach(node => {
          const uncompleted = node.todos.filter(t => !t.done);
          if (uncompleted.length === 0) return;

          // Node name header (clickable — selects the block on scheme)
          const nameEl = document.createElement("div");
          nameEl.className = "global-todo-node-name";
          nameEl.textContent = node.name;
          nameEl.title = "Нажмите, чтобы выделить блок на схеме";
          nameEl.onclick = () => {
            // Select the node and pan to it
            selectedNodes = [node.id];
            selectedEdge = null;
            selectedSubgraph = null;
            // Pan to node
            const gt = ws().graphTransform;
            const svgRect = document.getElementById("graph-svg").getBoundingClientRect();
            const b = getNodeBounds(node);
            gt.x = svgRect.width / 2 - (b.cx) * gt.scale;
            gt.y = svgRect.height / 2 - (b.cy) * gt.scale;
            renderGraph();
            renderGantt();
            updatePanel();
            updateSelectionInfo();
            updateSubgraphButton();
          };
          container.appendChild(nameEl);

          // Todo items - sort: priority items first within each node
          const sortedTodos = [...node.todos.map((t,i) => ({t,i}))].filter(x => !x.t.done);
          sortedTodos.sort((a, b) => {
            if (a.t.priority && !b.t.priority) return -1;
            if (!a.t.priority && b.t.priority) return 1;
            return 0;
          });

          sortedTodos.forEach(({t: todo, i: todoIdx}) => {
            if (todo.done) return; // only show uncompleted
            const item = document.createElement("div");
            item.className = "global-todo-item";

            // Star toggle
            const starBtn = document.createElement("button");
            starBtn.className = "todo-star " + (todo.priority ? "active" : "inactive");
            starBtn.textContent = todo.priority ? "★" : "☆";
            starBtn.onclick = () => {
              todo.priority = !todo.priority;
              markUnsaved();
              renderGlobalTodos();
            };

            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = false;
            cb.onchange = () => {
              todo.done = true;
              todo.priority = false; // Remove priority when done
              markUnsaved();
              renderGraph();
              renderGantt();
              renderGlobalTodos(); // re-render to remove completed
              // Also update panel if this node is selected
              if (selectedNodes.length === 1 && selectedNodes[0] === node.id) {
                renderTodoList(node);
              }
            };

            const txt = document.createElement("span");
            txt.className = "global-todo-text";
            txt.textContent = todo.text;

            item.appendChild(starBtn);
            item.appendChild(cb);
            item.appendChild(txt);
            container.appendChild(item);
          });
        });
      }

      // ==================== SEARCH ====================
      function nodeMatchesSearch(node, query) {
        if (!query) return false;
        const q = query.toLowerCase();
        // Search in name
        if (node.name && node.name.toLowerCase().includes(q)) return true;
        // Search in note
        if (node.note && node.note.toLowerCase().includes(q)) return true;
        // Search in todos
        if (node.todos) {
          for (const t of node.todos) {
            if (t.text && t.text.toLowerCase().includes(q)) return true;
          }
        }
        return false;
      }

      function applySearchHighlight() {
        const svg = document.getElementById("graph-svg");
        const nodeGroups = svg.querySelectorAll(".node-group");
        nodeGroups.forEach((g) => {
          // v0.5.7: blocks inside assembly frames are found by search too.
          // The node is resolved within the group's OWN scheme (frame
          // ancestor), so duplicated ids never mismatch.
          const nodeId = g.getAttribute("data-node-id");
          let node = null;
          if (nodeId) {
            const frEl = g.closest("[data-frame-id]");
            if (frEl) {
              const fr = getFrameById(frEl.getAttribute("data-frame-id"));
              node =
                fr && fr.data && fr.data.nodes
                  ? fr.data.nodes.find((n) => n.id === nodeId) || null
                  : null;
            } else {
              node = getNodeById(nodeId);
            }
          }
          const matchesSearch = searchQuery && node && nodeMatchesSearch(node, searchQuery);
          // Selection fill highlight — applied to ALL selected nodes uniformly
          const isSelected =
            node &&
            (selectedNodeRefs.length > 0
              ? selectedNodeRefs.indexOf(node) !== -1
              : selectedNodes.includes(node.id));
          if (matchesSearch) {
            g.classList.add("search-match");
          } else {
            g.classList.remove("search-match");
          }
          if (isSelected) {
            g.classList.add("node-selected-fill");
          } else {
            g.classList.remove("node-selected-fill");
          }
        });
      }

      function onSearchInput() {
        const input = document.getElementById("search-input");
        const clearBtn = document.getElementById("search-clear");
        searchQuery = input.value.trim();
        clearBtn.style.display = searchQuery ? "block" : "none";
        applySearchHighlight();
        updateReplaceCount();
      }

      function clearSearch() {
        const input = document.getElementById("search-input");
        const clearBtn = document.getElementById("search-clear");
        const replacePanel = document.getElementById("search-replace-panel");
        input.value = "";
        searchQuery = "";
        clearBtn.style.display = "none";
        if (replacePanel) replacePanel.style.display = "none";
        applySearchHighlight();
        updateReplaceCount();
      }

      function setupSearch() {
        const input = document.getElementById("search-input");
        const clearBtn = document.getElementById("search-clear");
        const replaceToggle = document.getElementById("search-replace-toggle");
        const replacePanel = document.getElementById("search-replace-panel");
        const replaceInput = document.getElementById("replace-input");
        const btnReplaceOne = document.getElementById("btn-replace-one");
        const btnReplaceAll = document.getElementById("btn-replace-all");
        const replaceCount = document.getElementById("replace-count");
        if (!input) return;
        input.addEventListener("input", onSearchInput);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            clearSearch();
            input.blur();
          }
          e.stopPropagation(); // prevent graph shortcuts from firing
        });
        input.addEventListener("mousedown", (e) => {
          e.stopPropagation(); // prevent graph pan from starting
        });
        clearBtn.addEventListener("click", clearSearch);

        // Replace panel toggle
        if (replaceToggle && replacePanel) {
          replaceToggle.addEventListener("mousedown", (e) => {
            e.stopPropagation();
          });
          replaceToggle.addEventListener("click", (e) => {
            e.stopPropagation();
            const isOpen = replacePanel.style.display === "flex";
            replacePanel.style.display = isOpen ? "none" : "flex";
            if (!isOpen && replaceInput) replaceInput.focus();
            updateReplaceCount();
          });
        }
        if (replaceInput) {
          replaceInput.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              replaceOne();
            }
          });
          replaceInput.addEventListener("mousedown", (e) => {
            e.stopPropagation();
          });
          replaceInput.addEventListener("input", updateReplaceCount);
        }
        if (btnReplaceOne) {
          btnReplaceOne.addEventListener("mousedown", (e) => e.stopPropagation());
          btnReplaceOne.addEventListener("click", (e) => {
            e.stopPropagation();
            replaceOne();
          });
        }
        if (btnReplaceAll) {
          btnReplaceAll.addEventListener("mousedown", (e) => e.stopPropagation());
          btnReplaceAll.addEventListener("click", (e) => {
            e.stopPropagation();
            replaceAll();
          });
        }

        // Close replace panel when clicking outside
        document.addEventListener("mousedown", (e) => {
          if (replacePanel && replacePanel.style.display !== "none" && !replacePanel.contains(e.target) && e.target !== replaceToggle) {
            replacePanel.style.display = "none";
          }
        });
      }

      // v0.5.7: matches include blocks of schemes inside assembly frames
      function getSearchMatchNodes() {
        const w = ws();
        if (!searchQuery) return [];
        let list = w.nodes.filter(n => nodeMatchesSearch(n, searchQuery));
        if (w.kind === "assembly") {
          (w.frames || []).forEach((fr) => {
            if (fr.data && fr.data.nodes) {
              list = list.concat(
                fr.data.nodes.filter((n) => nodeMatchesSearch(n, searchQuery)),
              );
            }
          });
        }
        return list;
      }

      function updateReplaceCount() {
        const replaceCount = document.getElementById("replace-count");
        if (!replaceCount) return;
        if (!searchQuery) { replaceCount.textContent = ""; return; }
        const matches = getSearchMatchNodes();
        if (matches.length === 0) {
          replaceCount.textContent = "Совпадений не найдено";
        } else {
          replaceCount.textContent = `Найдено: ${matches.length} блок(ов)`;
        }
      }

      function replaceOne() {
        const replaceInput = document.getElementById("replace-input");
        if (!searchQuery || !replaceInput) return;
        const replacement = replaceInput.value;
        const w = ws();
        const q = searchQuery.toLowerCase();

        // Find the first matching node (prefer currently selected, then first match)
        const matches = getSearchMatchNodes();
        if (matches.length === 0) return;

        let target = null;
        if (selectedNodes.length > 0) {
          target = matches.find(n => selectedNodes.includes(n.id));
        }
        if (!target) target = matches[0];

        // Replace in name
        if (target.name && target.name.toLowerCase().includes(q)) {
          const idx = target.name.toLowerCase().indexOf(q);
          target.name = target.name.substring(0, idx) + replacement + target.name.substring(idx + searchQuery.length);
        }
        // Replace in note
        if (target.note && target.note.toLowerCase().includes(q)) {
          const idx = target.note.toLowerCase().indexOf(q);
          target.note = target.note.substring(0, idx) + replacement + target.note.substring(idx + searchQuery.length);
        }
        // Replace in todos
        if (target.todos) {
          for (const t of target.todos) {
            if (t.text && t.text.toLowerCase().includes(q)) {
              const idx = t.text.toLowerCase().indexOf(q);
              t.text = t.text.substring(0, idx) + replacement + t.text.substring(idx + searchQuery.length);
            }
          }
        }

        // v0.5.7: flag the owning frame when the target lives inside one
        const tgtScope = schemeScopeOfNodeObj(target);
        if (tgtScope && tgtScope.frame) {
          tgtScope.frame.unsaved = true;
          normalizeFrameGeometry(tgtScope.frame);
        }
        markUnsaved();
        renderGraph();
        updatePanel();
        applySearchHighlight();
        updateReplaceCount();
      }

      function replaceAll() {
        const replaceInput = document.getElementById("replace-input");
        if (!searchQuery || !replaceInput) return;
        const replacement = replaceInput.value;
        const w = ws();
        const q = searchQuery.toLowerCase();
        let count = 0;

        // v0.5.7: replace across the root AND schemes inside assembly frames
        const replaceInNode = (n) => {
          // Replace all occurrences in name
          if (n.name && n.name.toLowerCase().includes(q)) {
            const newName = n.name.replace(new RegExp(escapeRegExp(searchQuery), 'gi'), replacement);
            if (newName !== n.name) { n.name = newName; count++; }
          }
          // Replace all occurrences in note
          if (n.note && n.note.toLowerCase().includes(q)) {
            const newNote = n.note.replace(new RegExp(escapeRegExp(searchQuery), 'gi'), replacement);
            if (newNote !== n.note) { n.note = newNote; count++; }
          }
          // Replace all occurrences in todos
          if (n.todos) {
            for (const t of n.todos) {
              if (t.text && t.text.toLowerCase().includes(q)) {
                const newText = t.text.replace(new RegExp(escapeRegExp(searchQuery), 'gi'), replacement);
                if (newText !== t.text) { t.text = newText; count++; }
              }
            }
          }
        };
        w.nodes.forEach(replaceInNode);
        if (w.kind === "assembly") {
          (w.frames || []).forEach((fr) => {
            if (!fr.data || !fr.data.nodes) return;
            const before = count;
            fr.data.nodes.forEach(replaceInNode);
            if (count !== before) {
              fr.unsaved = true;
              normalizeFrameGeometry(fr);
            }
          });
        }

        markUnsaved();
        renderGraph();
        updatePanel();
        applySearchHighlight();
        updateReplaceCount();
        const replaceCount = document.getElementById("replace-count");
        if (replaceCount) replaceCount.textContent = `Заменено: ${count} поле(й)`;
      }

      function escapeRegExp(string) {
        return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }

      function setupHighlightManager() {
        renderHighlightManager();
      }

      function renderHighlightManager() {
        const container = document.getElementById("highlight-manager");
        container.innerHTML = "";
        const w = ws();
        // v0.5.7: color notes live in the workspace (and are saved into the
        // scheme file) — make sure the object exists
        if (!w.highlightNotes || typeof w.highlightNotes !== "object") {
          w.highlightNotes = {};
        }
        COLOR_NAMES.forEach((colorName) => {
          const c = COLOR_MAP[colorName];
          const row = document.createElement("div");
          row.style.cssText =
            "display:flex;align-items:center;gap:6px;margin:4px 0;";
          const dot = document.createElement("div");
          dot.style.cssText = `width:18px;height:18px;border-radius:50%;background:${c};flex-shrink:0;`;
          const noteInput = document.createElement("input");
          noteInput.type = "text";
          noteInput.value = w.highlightNotes[colorName] || "";
          // Check if a kanban column uses this color — show column name as placeholder
          let placeholder = "Примечание...";
          if (w && w.kanbanConfig && w.kanbanConfig.columns) {
            const kanbanCol = w.kanbanConfig.columns.find(col => col.color === colorName);
            if (kanbanCol) {
              placeholder = kanbanCol.name;
              // Auto-sync highlightNotes with kanban column name
              if (!w.highlightNotes[colorName]) {
                w.highlightNotes[colorName] = kanbanCol.name;
                noteInput.value = kanbanCol.name;
                markUnsaved();
              }
            }
          }
          noteInput.placeholder = placeholder;
          noteInput.style.cssText = `flex:1;background:var(--bg-input);border:1px solid var(--border-color);color:var(--text-primary);padding:2px 6px;border-radius:3px;font-size:11px;`;
          noteInput.oninput = () => {
            w.highlightNotes[colorName] = noteInput.value;
            // v0.5.7: notes belong to the document now — mark it unsaved
            markUnsaved();
          };
          const visBtn = document.createElement("button");
          visBtn.textContent = highlightVisibility[colorName] ? "👁" : "👁‍🗨";
          visBtn.style.cssText = `background:none;border:1px solid var(--border-color);color:var(--text-muted);padding:2px 6px;border-radius:3px;cursor:pointer;font-size:12px;`;
          visBtn.onclick = () => {
            highlightVisibility[colorName] = !highlightVisibility[colorName];
            visBtn.textContent = highlightVisibility[colorName] ? "👁" : "👁‍🗨";
            applyHighlightVisibility();
            saveState();
          };
          if (!highlightVisibility[colorName]) visBtn.style.opacity = "0.4";
          row.appendChild(dot);
          row.appendChild(noteInput);
          row.appendChild(visBtn);
          container.appendChild(row);
        });
      }

      function getHighlightNote(color) {
        return ws()?.highlightNotes?.[color] || "";
      }

      function applyHighlightVisibility() {
        COLOR_NAMES.forEach((colorName, i) => {
          const styleId = "hl-style-" + i;
          let styleEl = document.getElementById(styleId);
          if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.id = styleId;
            document.head.appendChild(styleEl);
          }
          if (!highlightVisibility[colorName]) {
            styleEl.textContent = `.highlight-${i} .node-shape { stroke: var(--node-stroke) !important; filter: none !important; stroke-width: 2 !important; }`;
          } else {
            styleEl.textContent = "";
          }
        });
      }

      // v0.5.7: generate the .highlight-N border/shadow rules for the whole
      // palette (styles.css only contains the first five colors statically).
      // Appending new colors at the END of COLOR_MAP keeps the indices of
      // older saves stable.
      function ensureHighlightStyles() {
        const styleId = "hl-base-styles";
        let styleEl = document.getElementById(styleId);
        if (!styleEl) {
          styleEl = document.createElement("style");
          styleEl.id = styleId;
          document.head.appendChild(styleEl);
        }
        const rules = COLOR_NAMES.map((colorName, i) => {
          const hex = COLOR_MAP[colorName];
          return `.node-group.highlight-${i} .node-shape { stroke: ${hex}; stroke-width: 3; filter: drop-shadow(0 0 6px ${hex}); }`;
        });
        styleEl.textContent = rules.join("\n");
      }

      // ==================== NOTE POPUP ====================
      let _popupRebuilding = false;

      // Anchor point (screen coords) of the gear button of the node
      function getNotePopupAnchor(node) {
        const svg = document.getElementById("graph-svg");
        const gt = ws().graphTransform;
        // v0.5.6: for a block inside an assembly frame the stored node
        // coordinates are frame-relative — derive the frame content origin
        // dynamically so the popup follows frame drags
        let offX = 0, offY = 0;
        if (notePopupFrameRef) {
          offX = notePopupFrameRef.x + ASM_PAD - (notePopupFrameRef._ox || 0);
          offY = notePopupFrameRef.y + ASM_HDR + ASM_PAD - (notePopupFrameRef._oy || 0);
        }
        const nx = node.x + offX;
        const ny = node.y + offY;
        let rightEdge, topEdge;
        if (node.shape === "note") {
          // Notes are anchored at their top-left corner
          rightEdge = nx + (node.noteCollapsed ? NOTE_SPINE_W : (node.w || 160));
          topEdge = ny;
        } else if (node.shape === "cir") {
          const r = Math.max(NODE_W, NODE_H) / 2;
          rightEdge = nx + r;
          topEdge = ny - r;
        } else {
          rightEdge = nx + NODE_W / 2;
          topEdge = ny - NODE_H / 2;
        }
        const gx = rightEdge + 14; // gear button center
        const gy = topEdge + 2;
        if (!svg) return { left: gx * gt.scale + gt.x, top: gy * gt.scale + gt.y };
        const rect = svg.getBoundingClientRect();
        return {
          left: rect.left + gx * gt.scale + gt.x,
          top: rect.top + gy * gt.scale + gt.y,
        };
      }

      // Position the popup so it stays attached to its block (not the cursor)
      function positionNotePopup(node) {
        const popup = document.getElementById("note-popup");
        if (!popup || popup.style.display !== "block") return;
        const anchor = getNotePopupAnchor(node);
        const pw = popup.offsetWidth || 310;
        const ph = popup.offsetHeight || 320;
        let left = anchor.left + 26;
        let top = anchor.top - 10;
        if (left + pw > window.innerWidth - 8) {
          // Not enough room to the right: open to the left of the block
          let blockW = NODE_W;
          if (node.shape === "cir") blockW = Math.max(NODE_W, NODE_H);
          if (node.shape === "note") blockW = node.noteCollapsed ? NOTE_SPINE_W : (node.w || 160);
          left = anchor.left - 26 - blockW * ws().graphTransform.scale - pw - 8;
        }
        if (left < 8) left = 8;
        if (top + ph > window.innerHeight - 8) top = window.innerHeight - ph - 8;
        if (top < 8) top = 8;
        popup.style.left = Math.round(left) + "px";
        popup.style.top = Math.round(top) + "px";
      }

      function showNotePopup(node, focusLastTodo) {
        const popup = document.getElementById("note-popup");
        const wasHidden = popup.style.display !== "block";
        _popupRebuilding = true;
        popup.innerHTML = "";
        popup.style.width = "310px";
        if (wasHidden) {
          popup.classList.remove("note-popup-open");
          void popup.offsetWidth;
          popup.classList.add("note-popup-open");
        }
        popup.style.display = "block";
        notePopupTarget = node;

        // Close button
        const closeBtn = document.createElement("button");
        closeBtn.className = "note-popup-close";
        closeBtn.onclick = closeNotePopup;
        closeBtn.innerText = "✕";
        popup.appendChild(closeBtn);

        // Paperclip button (Electron attachments)
        if (window.openAttachmentModal) {
          const attachBtn = document.createElement("button");
          attachBtn.className = "note-popup-attach-btn";
          attachBtn.innerText = "📎";
          attachBtn.title = "Вложения: добавить ссылку на файл";
          attachBtn.onmousedown = (e) => e.stopPropagation();
          attachBtn.onclick = (e) => {
            e.stopPropagation();
            window.openAttachmentModal(node, null);
          };
          popup.appendChild(attachBtn);
        }

        // Name
        const titleEl = document.createElement("div");
        titleEl.className = "note-popup-title";
        titleEl.textContent = node.name;
        titleEl.title = "Двойной клик для изменения";
        titleEl.ondblclick = () => {
          const input = document.createElement("input");
          input.type = "text";
          input.value = node.name;
          input.style.width = "100%";
          titleEl.replaceWith(input);
          input.focus();
          input.onblur = () => {
             const v = input.value.trim();
             if (v && v !== node.name) {
               node.name = v;
               markUnsaved(); renderGraph(); updatePanel(); renderGantt();
             }
             showNotePopup(node);
          };
          input.onkeydown = (e) => {
             if (e.key === "Enter") input.blur();
             e.stopPropagation();
          };
          input.onmousedown = (e) => e.stopPropagation();
        };
        popup.appendChild(titleEl);

        // === DEADLINES SECTION (task + sub-tasks) ===
        const dlSection = document.createElement("div");
        dlSection.className = "np-section";

        const dlLabel = document.createElement("div");
        dlLabel.className = "np-section-label";
        dlLabel.innerHTML = "<span>Сроки выполнения</span>";
        dlSection.appendChild(dlLabel);

        // Task's own deadline
        const dl = formatNodeDeadline(node);
        const dlEl = document.createElement("div");
        dlEl.className = "np-deadline" + (dl.overdue ? " overdue" : "");
        dlEl.innerHTML =
          '<span>📌 ' + dl.text + '</span><span class="np-deadline-dur">' + dl.dur + "</span>";
        dlSection.appendChild(dlEl);

        // Frozen indicator (task follows the source task)
        if (isNodeFrozen(node.id)) {
          const fzChip = document.createElement("div");
          fzChip.style.cssText = "font-size:11px;color:#00b8d4;margin-top:5px;display:flex;align-items:center;gap:4px;";
          fzChip.innerHTML = "❄ Заморожена — двигается вместе с задачей-источником";
          dlSection.appendChild(fzChip);
        }

        // Overdue tracking toggle
        const trackBtn = document.createElement("button");
        trackBtn.className = "np-toggle-btn" + (node.trackOverdue ? " overdue-active" : "");
        trackBtn.innerHTML = node.trackOverdue
          ? "⏰ Учёт просроченности: вкл"
          : "⏰ Учёт просроченности: выкл";
        trackBtn.title =
          'Отслеживание просроченности: если дата окончания задачи прошла, текст в блоке выделяется красным, а в канбан на карточке появляется красный "!". В режиме условных единиц времени (у.е.) отключается.';
        trackBtn.onmousedown = (e) => e.stopPropagation();
        trackBtn.onclick = (e) => {
          e.stopPropagation();
          node.trackOverdue = !node.trackOverdue;
          markUnsaved(); saveState(); renderGraph(); renderGantt(); updatePanel();
          if (state.interfaceMode === "kanban") renderKanban();
          showNotePopup(node);
        };
        dlSection.appendChild(trackBtn);
        popup.appendChild(dlSection);

        // === NOTE BODY ===
        const bodyEl = document.createElement("div");
        bodyEl.className = "np-section";
        bodyEl.style.whiteSpace = "pre-wrap";
        bodyEl.style.minHeight = "20px";
        bodyEl.style.cursor = "text";
        bodyEl.style.maxHeight = "140px";
        bodyEl.style.overflowY = "auto";
        bodyEl.title = "Двойной клик для изменения";
        // v0.5.10: block references [[id|label]] render as clickable buttons
        // here too; plain text stays as text
        if (node.note && node.note.trim()) {
          node.note.split("\n").forEach((ln, i) => {
            if (i > 0) bodyEl.appendChild(document.createElement("br"));
            parseNoteSegments(ln).forEach((seg) => {
              if (seg.type === "text") {
                bodyEl.appendChild(document.createTextNode(seg.text));
              } else {
                const tgt = resolveNoteLinkTarget(seg.id, node);
                const lbl = noteLinkLabel(seg.id, seg.label, node);
                const bl = document.createElement("button");
                bl.type = "button";
                bl.className = "np-block-link";
                bl.textContent = "🔗 " + lbl;
                if (tgt) {
                  bl.title = "Перейти к блоку «" + (tgt.node.name || tgt.node.id) + "»";
                } else {
                  bl.title = "Блок «" + seg.id + "» не найден";
                  bl.style.opacity = "0.55";
                }
                bl.onmousedown = (e) => e.stopPropagation();
                bl.onclick = (e) => {
                  e.stopPropagation();
                  focusNoteBlockLink(seg.id, node);
                };
                bodyEl.appendChild(bl);
              }
            });
          });
        } else {
          bodyEl.textContent = "(добавить описание...)";
        }
        bodyEl.ondblclick = () => {
          const ta = document.createElement("textarea");
          ta.value = node.note || "";
          ta.style.width = "100%";
          ta.style.minHeight = "60px";
          bodyEl.replaceWith(ta);
          ta.focus();
          // v0.5.10: track the editor + caret so block links can be
          // inserted exactly at the cursor position
          _npBodyEditor = ta;
          _npBodyLastCaret = ta.selectionStart;
          ta.addEventListener("input", () => { _npBodyLastCaret = ta.selectionStart; });
          ta.addEventListener("keyup", () => { _npBodyLastCaret = ta.selectionStart; });
          ta.addEventListener("click", () => { _npBodyLastCaret = ta.selectionStart; });
          ta.onblur = () => {
             node.note = ta.value;
             _npBodyLastCaret = ta.selectionStart;
             _npBodyEditor = null;
             markUnsaved(); saveState(); renderGraph(); updatePanel();
             showNotePopup(node);
          };
          ta.onmousedown = (e) => e.stopPropagation();
          ta.onkeydown = (e) => e.stopPropagation();
        };
        popup.appendChild(bodyEl);

        // === v0.5.10: INSERT BLOCK LINK ===
        const insWrap = document.createElement("div");
        insWrap.style.cssText = "margin-top:6px;display:flex;justify-content:flex-end;";
        const insBtn = document.createElement("button");
        insBtn.className = "np-toggle-btn";
        insBtn.innerHTML = "🔗 Вставить ссылку на блок";
        insBtn.title =
          "Вставляет в текст заметки ссылку вида [[id|имя]]. В тексте на полотне она отображается кликабельной кнопкой, ведущей к блоку.";
        insBtn.onmousedown = (e) => {
          // keep the caret of the note-body editor alive (no blur commit)
          e.stopPropagation();
          e.preventDefault();
        };
        insBtn.onclick = (e) => {
          e.stopPropagation();
          // candidates: the note's own scheme first, then the assembly root,
          // then the other frames — same priority as link resolution
          const cands = [];
          const seenKeys = new Set();
          const pushScope = (scope) => {
            const scopeLabel = scope.frame ? "схема «" + scope.frame.name + "»" : "корень сборки";
            (scope.data.nodes || []).forEach((n) => {
              if (n.shape === "note" || n === node) return;
              const key = (scope.frame ? scope.frame.id : "#root") + ":" + n.id;
              if (seenKeys.has(key)) return;
              seenKeys.add(key);
              cands.push({
                id: n.id,
                label: (n.name || n.id) + "  (" + n.id + " · " + scopeLabel + ")",
              });
            });
          };
          const srcScope = schemeScopeOfNodeObj(node);
          if (srcScope) pushScope(srcScope);
          const w2 = ws();
          if (w2) {
            if (!(srcScope && srcScope.frame == null)) pushScope({ frame: null, data: w2 });
            (function visit(frames) {
              (frames || []).forEach((fr) => {
                if (srcScope && srcScope.frame === fr) return;
                if (fr.data) {
                  pushScope({ frame: fr, data: fr.data });
                  visit(fr.data.frames);
                }
              });
            })(w2.frames || []);
          }
          if (!cands.length) {
            showToast("Нет блоков, на которые можно сослаться");
            return;
          }
          showSelectionModal(
            "Вставить ссылку на блок",
            cands.map((c) => ({ id: c.id, label: c.label, checked: false })),
            (ids) => {
              if (!ids || !ids.length) return;
              // one markup per picked id (duplicates resolve by scope
              // priority, same as rendered chips)
              const nameFor = (id) => {
                const c = cands.find((x) => x.id === id);
                if (!c) return id;
                const m = /^(.*)\s\(/.exec(c.label);
                return m ? m[1] : id;
              };
              const markup = ids.map((id) => "[[" + id + "|" + nameFor(id) + "]]").join(" ");
              insertNoteBlockLink(node, markup);
            },
          );
        };
        insWrap.appendChild(insBtn);
        popup.appendChild(insWrap);

        // === TODOS SECTION ===
        const todosContainer = document.createElement("div");
        todosContainer.className = "np-section";

        const todoLabel = document.createElement("div");
        todoLabel.className = "np-section-label";
        todoLabel.innerHTML = "<span>Задачи (to-do)</span>";
        todosContainer.appendChild(todoLabel);

        const todoTextElements = [];
        const renderTodos = () => {
           todosContainer.querySelectorAll(".np-todo-row, .np-todo-empty").forEach((r) => r.remove());
           if (!node.todos) node.todos = [];
           todoTextElements.length = 0;
           if (node.todos.length === 0) {
             const empty = document.createElement("div");
             empty.className = "np-todo-empty";
             empty.style.cssText = "font-size:11px;color:var(--text-muted);";
             empty.textContent = "Задач пока нет";
             todosContainer.appendChild(empty);
           }
           node.todos.forEach((t, i) => {
              const tRow = document.createElement("div");
              tRow.className = "np-todo-row";

              const chk = document.createElement("input");
              chk.type = "checkbox";
              chk.checked = !!t.done;
              chk.style.margin = "0";
              chk.style.cursor = "pointer";
              chk.onchange = (e) => {
                 e.stopPropagation();
                 t.done = e.target.checked;
                 if (t.done) t.priority = false;
                 markUnsaved(); saveState(); renderGantt();
                 txt.style.color = t.done ? "var(--todo-done)" : "var(--text-primary)";
              };
              chk.onmousedown = (e) => e.stopPropagation();

              const txt = document.createElement("div");
              txt.className = "popup-todo-text";
              txt.textContent = t.text || "(без текста)";
              txt.style.flex = "1";
              txt.style.fontSize = "12px";
              txt.style.color = t.done ? "var(--todo-done)" : "var(--text-primary)";
              txt.title = "Двойной клик для изменения";
              txt.ondblclick = () => {
                 const input = document.createElement("input");
                 input.type = "text";
                 input.value = t.text;
                 input.style.width = "100%";
                 txt.replaceWith(input);
                 input.focus();
                 input.onblur = () => {
                    t.text = input.value.trim();
                    markUnsaved(); saveState(); renderGantt(); updatePanel();
                    showNotePopup(node);
                 };
                 input.onkeydown = (e) => { if (e.key === "Enter") input.blur(); e.stopPropagation(); };
                 input.onmousedown = (e) => e.stopPropagation();
              };
              todoTextElements.push(txt);

              // Deadline chip for timed sub-tasks
              const td = formatTodoDeadline(node, t);
              if (td) {
                const chip = document.createElement("span");
                chip.className = "np-todo-dates" + (td.overdue ? " overdue" : "");
                chip.textContent = td.text;
                chip.title = "Промежуток выполнения подзадачи" + (td.overdue ? " (просрочена)" : "");
                tRow.appendChild(chip);
              }

              const delBtn = document.createElement("button");
              delBtn.textContent = "✕";
              delBtn.style.border = "none";
              delBtn.style.background = "none";
              delBtn.style.color = "var(--text-muted)";
              delBtn.style.cursor = "pointer";
              delBtn.style.padding = "0 2px";
              delBtn.onclick = (e) => {
                 e.stopPropagation();
                 node.todos.splice(i, 1);
                 markUnsaved(); saveState(); renderGantt(); updatePanel(); renderGraph();
                 showNotePopup(node);
              };
              delBtn.onmousedown = (e) => e.stopPropagation();

              tRow.appendChild(chk);
              tRow.appendChild(txt);
              tRow.appendChild(delBtn);
              todosContainer.appendChild(tRow);
           });
        };
        renderTodos();

        const addTodoBtn = document.createElement("button");
        addTodoBtn.textContent = "+ Задача";
        addTodoBtn.className = "note-popup-add-todo";
        addTodoBtn.style.marginLeft = "0";
        addTodoBtn.style.marginTop = "6px";
        addTodoBtn.onclick = (e) => {
           e.stopPropagation();
           if (!node.todos) node.todos = [];
           node.todos.push({ text: "", done: false, priority: false, todoTimed: false, todoStart: 0, todoDuration: 0 });
           markUnsaved(); saveState();
           showNotePopup(node, true);
        };
        addTodoBtn.onmousedown = (e) => e.stopPropagation();
        todosContainer.appendChild(addTodoBtn);
        popup.appendChild(todosContainer);

        // === COLOR SECTION ===
        const colorsSection = document.createElement("div");
        colorsSection.className = "np-section";
        const colorsLabel = document.createElement("div");
        colorsLabel.className = "np-section-label";
        colorsLabel.innerHTML = "<span>Цвет</span>";
        colorsSection.appendChild(colorsLabel);

        const colorsRow = document.createElement("div");
        colorsRow.style.display = "flex";
        colorsRow.style.gap = "4px";
        const noColBtn = document.createElement("button");
        noColBtn.style.width = "16px"; noColBtn.style.height = "16px";
        noColBtn.style.borderRadius = "3px"; noColBtn.style.border = "1px solid var(--border-color)";
        noColBtn.style.background = "var(--bg-primary)";
        noColBtn.title = "Очистить цвет";
        noColBtn.onclick = (e) => {
          e.stopPropagation();
          node.fill = null;
          markUnsaved(); saveState(); renderGraph(); updatePanel(); renderGantt();
          showNotePopup(node);
        };
        noColBtn.onmousedown = (e) => e.stopPropagation();
        colorsRow.appendChild(noColBtn);

        COLOR_NAMES.forEach(colorName => {
           const c = COLOR_MAP[colorName];
           const cb = document.createElement("button");
           cb.style.width = "16px"; cb.style.height = "16px";
           cb.style.borderRadius = "3px"; cb.style.border = "1px solid rgba(0,0,0,0.2)";
           cb.style.background = c;
           // Single-select: show active only for current fill color
           if (node.fill === colorName) {
             cb.style.outline = "2px solid var(--text-primary)";
             cb.style.outlineOffset = "1px";
           }
           cb.onmousedown = (e) => e.stopPropagation();
           cb.onclick = (e) => {
             e.stopPropagation();
             // Single-select: toggle (v0.5.7: one color for block and its
             // Gantt bar — node.fill only)
             node.fill = (node.fill === colorName) ? null : colorName;
             markUnsaved(); saveState(); renderGraph(); updatePanel(); renderGantt();
             showNotePopup(node);
           };
           colorsRow.appendChild(cb);
        });
        colorsSection.appendChild(colorsRow);
        popup.appendChild(colorsSection);

        // === ATTACHMENTS SECTION (Electron) ===
        if (window.renderAttachmentsSection) {
          const attSection = document.createElement("div");
          attSection.className = "np-section";
          window.renderAttachmentsSection(node, attSection);
          popup.appendChild(attSection);
        }

        // === v0.5.11: ARGUMENTS SECTION (значения аргументов схемы/сборки) ===
        const npArgsSection = document.createElement("div");
        npArgsSection.className = "np-section";
        const npArgsLabel = document.createElement("div");
        npArgsLabel.className = "np-section-label";
        npArgsLabel.innerHTML = "<span>Аргументы</span>";
        npArgsSection.appendChild(npArgsLabel);
        const npArgsBox = document.createElement("div");
        npArgsSection.appendChild(npArgsBox);
        renderNodeArgsEditor(npArgsBox, node, () => {
          saveState();
          renderGraph(); // v0.6.1: обновить подпись значения над блоком
          applyFilterGhosts();
        });
        popup.appendChild(npArgsSection);

        // Position attached to the block
        positionNotePopup(node);

        // Reset the rebuilding flag after the current event loop
        setTimeout(() => { _popupRebuilding = false; }, 0);

        // Focus the last todo's input if requested (when adding new task)
        if (focusLastTodo && todoTextElements.length > 0) {
          const lastTxt = todoTextElements[todoTextElements.length - 1];
          setTimeout(() => {
            if (lastTxt && lastTxt.ondblclick) lastTxt.ondblclick();
          }, 20);
        }
      }

      function closeNotePopup() {
        const popup = document.getElementById("note-popup");
        popup.style.display = "none";
        popup.classList.remove("note-popup-open");
        notePopupTarget = null;
        // v0.5.6: reset frame-popup tracking
        notePopupFrameRef = null;
      }

      // ==================== SELECTION MODAL ====================
      function showSelectionModal(title, items, onConfirm) {
        const overlay = document.createElement("div");
        overlay.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:5000;display:flex;align-items:center;justify-content:center;";
        overlay.onmousedown = (e) => e.stopPropagation();

        const modal = document.createElement("div");
        const isLight = state.theme === "light";
        modal.style.cssText = `width:320px;max-height:400px;background:${isLight ? '#fff' : '#1e2a4a'};border:1px solid ${isLight ? '#ccc' : '#444'};border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.3);color:${isLight ? '#000' : '#e0e0e0'};font-family:sans-serif;font-size:12px;display:flex;flex-direction:column;`;

        const header = document.createElement("div");
        header.style.cssText = "padding:12px 16px;font-weight:bold;font-size:14px;border-bottom:1px solid " + (isLight ? '#ddd' : '#333');
        header.textContent = title;
        modal.appendChild(header);

        const list = document.createElement("div");
        list.style.cssText = "padding:8px 16px;overflow-y:auto;flex:1;max-height:250px;";

        items.forEach(item => {
          const label = document.createElement("label");
          label.style.cssText = "display:flex;align-items:center;gap:8px;padding:4px 0;cursor:pointer;";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !!item.checked;
          cb.value = item.id;
          const span = document.createElement("span");
          span.textContent = item.label;
          label.appendChild(cb);
          label.appendChild(span);
          list.appendChild(label);
        });
        modal.appendChild(list);

        const footer = document.createElement("div");
        footer.style.cssText = "padding:12px 16px;display:flex;justify-content:flex-end;gap:8px;border-top:1px solid " + (isLight ? '#ddd' : '#333');

        const cancelBtn = document.createElement("button");
        cancelBtn.textContent = "Отмена";
        cancelBtn.style.cssText = `padding:6px 16px;border:1px solid ${isLight ? '#ccc' : '#555'};background:transparent;color:${isLight ? '#000' : '#e0e0e0'};border-radius:4px;cursor:pointer;font-size:12px;`;
        cancelBtn.onclick = () => overlay.remove();
        footer.appendChild(cancelBtn);

        const confirmBtn = document.createElement("button");
        confirmBtn.textContent = "Выбрать";
        confirmBtn.style.cssText = "padding:6px 16px;border:none;background:#4d96ff;color:#fff;border-radius:4px;cursor:pointer;font-size:12px;";
        confirmBtn.onclick = () => {
          const selected = Array.from(list.querySelectorAll("input:checked")).map(cb => cb.value);
          onConfirm(selected);
          overlay.remove();
        };
        footer.appendChild(confirmBtn);
        modal.appendChild(footer);

        overlay.appendChild(modal);
        overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
        document.body.appendChild(overlay);
      }

      // ==================== NEW NODE FROM CONNECTION MODAL ====================
      // v0.5.7: scopeFrame (optional) — when set, the new block is created
      // inside THAT scheme (a frame of an assembly) at scheme coordinates
      // v0.5.11: generalized “настройки нового блока”. Используется двумя
      // потоками: (1) сброс блока от порта связи (sourceId — создаётся связь
      // с необязательной подписью) и (2) drag из верхней левой панели
      // (noConnection — форма предвыбрана, поле «Примечание связи» скрыто,
      // связь не создаётся).
      function showNewNodeModal(dropX, dropY, opts) {
        opts = opts || {};
        const sourceId = opts.sourceId || null;
        const scopeFrame = opts.scopeFrame || null;
        const noConnection = !sourceId;
        const presetShape = opts.presetShape || null;
        const w = ws();
        const isLight = state.theme === "light";
        const bgColor = isLight ? '#fff' : '#1e2a4a';
        const textColor = isLight ? '#000' : '#e0e0e0';
        const borderColor = isLight ? '#ccc' : '#444';
        const inputBg = isLight ? '#fff' : '#2a2a3e';

        const overlay = document.createElement("div");
        overlay.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:5000;display:flex;align-items:center;justify-content:center;";
        overlay.onmousedown = (e) => e.stopPropagation();

        const modal = document.createElement("div");
        modal.style.cssText = `width:360px;background:${bgColor};border:1px solid ${borderColor};border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.3);color:${textColor};font-family:sans-serif;font-size:12px;padding:20px;`;

        const title = document.createElement("h3");
        title.textContent = "Новый блок";
        title.style.cssText = "margin:0 0 16px 0;font-size:15px;color:" + (isLight ? '#2e6fd9' : '#8ab4f8');
        modal.appendChild(title);

        // Shape selection — v0.5.7: thumbnail buttons instead of a dropdown;
        // the last used shape is remembered between dialogs of this type
        const SHAPE_LIST = [
          { v: "rect", l: "Прямоугольник" },
          { v: "rnd", l: "Скруглённый" },
          { v: "dia", l: "Ромб" },
          { v: "cir", l: "Круг" },
          { v: "sta", l: "Стадиум" },
          { v: "hex", l: "Шестиугольник" },
          { v: "par", l: "Параллелограмм" },
          { v: "note", l: "Заметка" },
        ];
        const SHAPE_PREVIEWS = {
          rect: '<rect x="3" y="6" width="28" height="16" rx="1" />',
          rnd: '<rect x="3" y="6" width="28" height="16" rx="6" />',
          dia: '<polygon points="17,3 31,14 17,25 3,14" />',
          cir: '<circle cx="17" cy="14" r="11" />',
          sta: '<rect x="3" y="7" width="28" height="14" rx="7" />',
          hex: '<polygon points="10,6 24,6 31,14 24,22 10,22 3,14" />',
          par: '<polygon points="8,6 31,6 26,22 3,22" />',
          note: '<path d="M7,5 h15 l6,6 v12 h-21 z M22,5 v6 h6" />',
        };
        let savedShape = null;
        try { savedShape = window.vpStorage.get("vp_last_block_shape"); } catch (err) {}
        if (!SHAPE_LIST.some((s) => s.v === savedShape)) savedShape = null;
        // v0.5.11: форма, вытянутая из панели, уже выбрана
        let selectedShape =
          presetShape && SHAPE_LIST.some((s) => s.v === presetShape)
            ? presetShape
            : savedShape || "rect";

        // v0.5.11: переключатель включения блока в диаграмму Ганта.
        // По умолчанию — прошлое использованное значение; если прошлого
        // значения нет — чекбокс выбранной формы в верхнем левом меню
        // (следует за сменой формы, пока пользователь не тронул переключатель).
        let lastInGantt = null;
        try {
          const _lg = window.vpStorage.get("vp_last_in_gantt");
          if (_lg === "1") lastInGantt = true;
          else if (_lg === "0") lastInGantt = false;
        } catch (err) {}
        let ganttTouched = false;
        let ganttCheck = null;
        const defInGanttFor = (sh) => {
          const cb = document.getElementById("gantt-def-" + sh);
          return cb ? cb.checked : true;
        };
        // v0.5.11: черновик значений аргументов схемы/сборки для нового блока.
        // renderNodeArgsEditor пишет в target.args, поэтому передаём обёртку —
        // sanitizeArgsDraft(argsDraft) затем заберёт значения при создании
        const argsDraft = {};
        const argsDraftTarget = { args: argsDraft };

        const shapeLabel = document.createElement("label");
        shapeLabel.textContent = "Форма:";
        shapeLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(shapeLabel);

        const shapeGrid = document.createElement("div");
        shapeGrid.style.cssText = "display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:12px;";
        const shapeBtns = {};
        SHAPE_LIST.forEach((s) => {
          const b = document.createElement("div");
          b.className = "nn-shape-btn" + (s.v === selectedShape ? " selected" : "");
          b.title = s.l;
          b.innerHTML =
            '<svg width="34" height="28" viewBox="0 0 34 28"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">' +
            (SHAPE_PREVIEWS[s.v] || SHAPE_PREVIEWS.rect) +
            "</g></svg>";
          b.onclick = () => {
            selectedShape = s.v;
            Object.values(shapeBtns).forEach((el) => el.classList.remove("selected"));
            b.classList.add("selected");
            // v0.5.11: пока переключатель Ганта не тронут и прошлого значения
            // нет — он следует за чекбоксом выбранной формы из панели
            if (ganttCheck && !ganttTouched && lastInGantt === null) {
              ganttCheck.checked = defInGanttFor(selectedShape);
            }
          };
          shapeBtns[s.v] = b;
          shapeGrid.appendChild(b);
        });
        modal.appendChild(shapeGrid);

        // Name
        const nameLabel = document.createElement("label");
        nameLabel.textContent = "Название:";
        nameLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(nameLabel);

        const nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.value = "Новый блок";
        nameInput.style.cssText = `width:100%;background:${inputBg};color:${textColor};border:1px solid ${borderColor};padding:4px 6px;border-radius:3px;font-size:12px;margin-bottom:12px;`;
        modal.appendChild(nameInput);

        // Note
        const noteLabel = document.createElement("label");
        noteLabel.textContent = "Примечание:";
        noteLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(noteLabel);

        const noteInput = document.createElement("textarea");
        noteInput.style.cssText = `width:100%;min-height:50px;background:${inputBg};color:${textColor};border:1px solid ${borderColor};padding:4px 6px;border-radius:3px;font-size:12px;margin-bottom:12px;resize:vertical;font-family:inherit;`;
        modal.appendChild(noteInput);

        // v0.5.7: connection note (edge label) — same field as
        // "Примечание связи" in the edge properties panel.
        // v0.5.11: в drag-потоке из панели у блока ещё нет связи — поле скрыто
        let edgeNoteInput = null;
        if (!noConnection) {
          const edgeLabelLabel = document.createElement("label");
          edgeLabelLabel.textContent = "Примечание связи:";
          edgeLabelLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
          modal.appendChild(edgeLabelLabel);

          edgeNoteInput = document.createElement("input");
          edgeNoteInput.type = "text";
          edgeNoteInput.style.cssText = `width:100%;background:${inputBg};color:${textColor};border:1px solid ${borderColor};padding:4px 6px;border-radius:3px;font-size:12px;margin-bottom:12px;`;
          edgeNoteInput.title = "Текст на линии связи (то же поле, что \"Примечание связи\" в свойствах связи)";
          modal.appendChild(edgeNoteInput);
        }

        // Todos - interactive to-do list editor
        const todoLabel = document.createElement("label");
        todoLabel.textContent = "Задачи:";
        todoLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(todoLabel);

        const todoListEl = document.createElement("div");
        todoListEl.style.cssText = "margin-bottom:4px;";
        const modalTodos = [];

        function renderModalTodos() {
          todoListEl.innerHTML = "";
          modalTodos.forEach((todo, i) => {
            const row = document.createElement("div");
            row.style.cssText = `display:flex;align-items:center;gap:4px;margin:3px 0;`;

            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = todo.done;
            cb.style.cssText = "cursor:pointer;width:auto;flex-shrink:0;margin:0;";
            cb.onchange = () => { modalTodos[i].done = cb.checked; };
            row.appendChild(cb);

            const txt = document.createElement("input");
            txt.type = "text";
            txt.value = todo.text;
            txt.style.cssText = `flex:1;background:${inputBg};color:${textColor};border:1px solid ${borderColor};padding:2px 4px;border-radius:2px;font-size:11px;`;
            txt.oninput = () => { modalTodos[i].text = txt.value; };
            row.appendChild(txt);

            const delBtn = document.createElement("button");
            delBtn.textContent = "×";
            delBtn.style.cssText = "background:none;border:none;color:#ff4444;cursor:pointer;font-size:14px;padding:0 2px;line-height:1;";
            delBtn.onclick = () => { modalTodos.splice(i, 1); renderModalTodos(); };
            row.appendChild(delBtn);

            todoListEl.appendChild(row);
          });
        }
        modal.appendChild(todoListEl);

        const addTodoBtn = document.createElement("button");
        addTodoBtn.textContent = "+ Задача";
        addTodoBtn.style.cssText = `background:${isLight ? '#e8ecf1' : '#0f3460'};color:${isLight ? '#475467' : '#aaa'};border:1px solid ${borderColor};padding:2px 8px;border-radius:3px;cursor:pointer;font-size:11px;margin-bottom:12px;`;
        addTodoBtn.onmouseenter = () => { addTodoBtn.style.background = isLight ? '#d4e4ff' : '#1a4a8a'; addTodoBtn.style.color = isLight ? '#2e6fd9' : '#e0e0e0'; };
        addTodoBtn.onmouseleave = () => { addTodoBtn.style.background = isLight ? '#e8ecf1' : '#0f3460'; addTodoBtn.style.color = isLight ? '#475467' : '#aaa'; };
        addTodoBtn.onclick = () => {
          modalTodos.push({ text: "", done: false, priority: false });
          renderModalTodos();
          // Focus the newly added input
          const inputs = todoListEl.querySelectorAll("input[type='text']");
          if (inputs.length > 0) inputs[inputs.length - 1].focus();
        };
        modal.appendChild(addTodoBtn);

        // Color selection
        const colorLabel = document.createElement("label");
        colorLabel.textContent = "Цвет:";
        colorLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(colorLabel);

        const colorDiv = document.createElement("div");
        colorDiv.style.cssText = "display:flex;gap:6px;margin-bottom:12px;";
        let selectedColor = null;

        const noColorBtn = document.createElement("div");
        noColorBtn.style.cssText = `width:24px;height:24px;border-radius:50%;border:2px solid ${isLight ? '#000' : '#fff'};background:${isLight ? '#ddd' : '#333'};cursor:pointer;`;
        noColorBtn.title = "Без цвета";
        noColorBtn.onclick = () => {
          selectedColor = null;
          Array.from(colorDiv.children).forEach(c => c.style.borderColor = 'transparent');
          noColorBtn.style.borderColor = isLight ? '#000' : '#fff';
        };
        colorDiv.appendChild(noColorBtn);

        COLOR_NAMES.forEach(colorName => {
          const c = COLOR_MAP[colorName];
          const cBtn = document.createElement("div");
          cBtn.style.cssText = `width:24px;height:24px;border-radius:50%;border:2px solid transparent;background:${c};cursor:pointer;`;
          cBtn.onclick = () => {
            selectedColor = colorName;
            Array.from(colorDiv.children).forEach(ch => ch.style.borderColor = 'transparent');
            cBtn.style.borderColor = isLight ? '#000' : '#fff';
          };
          colorDiv.appendChild(cBtn);
        });
        modal.appendChild(colorDiv);

        // === v0.5.11: GANTT INCLUSION TOGGLE (Task 8) ===
        ganttCheck = document.createElement("input");
        ganttCheck.type = "checkbox";
        ganttCheck.id = "nn-in-gantt-check";
        ganttCheck.checked =
          lastInGantt !== null ? lastInGantt : defInGanttFor(selectedShape);
        ganttCheck.onchange = () => {
          ganttTouched = true;
          syncGanttFields();
        };
        const ganttRowEl = document.createElement("div");
        ganttRowEl.style.cssText =
          "display:flex;align-items:center;gap:6px;margin-bottom:10px;";
        const ganttCheckLabel = document.createElement("label");
        ganttCheckLabel.htmlFor = "nn-in-gantt-check";
        ganttCheckLabel.textContent = "В диаграмму Ганта";
        ganttCheckLabel.style.cssText =
          "font-size:11px;color:" +
          (isLight ? "#666" : "#aaa") +
          ";cursor:pointer;user-select:none;";
        ganttCheckLabel.title =
          "Добавлять этот блок в диаграмму Ганта. По умолчанию — прошлое использованное значение; если его нет — чекбокс выбранной формы в верхнем левом меню.";
        ganttRowEl.appendChild(ganttCheck);
        ganttRowEl.appendChild(ganttCheckLabel);
        modal.appendChild(ganttRowEl);

        // === v0.5.11: ARGUMENTS OF THE SCHEME/ASSEMBLY (Task 7) ===
        const argsLabelEl = document.createElement("label");
        argsLabelEl.textContent = "Аргументы:";
        argsLabelEl.style.cssText =
          "display:block;font-size:11px;margin-bottom:4px;color:" +
          (isLight ? "#666" : "#aaa") +
          ";";
        argsLabelEl.title =
          "Аргументы, добавленные в текущую схему/сборку (правая панель без выделения). Используются фильтром показа блоков.";
        modal.appendChild(argsLabelEl);
        const argsBox = document.createElement("div");
        argsBox.style.cssText =
          "margin-bottom:12px;border:1px solid " + borderColor + ";border-radius:4px;padding:6px;";
        modal.appendChild(argsBox);
        renderNodeArgsEditor(argsBox, argsDraftTarget, () => {});

        // Gantt dates
        const ganttLabel = document.createElement("label");
        ganttLabel.textContent = "Начало (дней от старта):";
        ganttLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(ganttLabel);

        const ganttStartInput = document.createElement("input");
        ganttStartInput.type = "number";
        ganttStartInput.value = "0";
        ganttStartInput.style.cssText = `width:100%;background:${inputBg};color:${textColor};border:1px solid ${borderColor};padding:4px 6px;border-radius:3px;font-size:12px;margin-bottom:8px;`;
        modal.appendChild(ganttStartInput);

        const ganttDurLabel = document.createElement("label");
        ganttDurLabel.textContent = "Длительность (дней):";
        ganttDurLabel.style.cssText = "display:block;font-size:11px;margin-bottom:4px;color:" + (isLight ? '#666' : '#aaa');
        modal.appendChild(ganttDurLabel);

        const ganttDurInput = document.createElement("input");
        ganttDurInput.type = "number";
        ganttDurInput.value = "3";
        ganttDurInput.style.cssText = `width:100%;background:${inputBg};color:${textColor};border:1px solid ${borderColor};padding:4px 6px;border-radius:3px;font-size:12px;margin-bottom:16px;`;
        modal.appendChild(ganttDurInput);

        // v0.5.11: при выключенном переключателе Ганта поля сроков неактивны
        const syncGanttFields = () => {
          [
            [ganttStartInput, ganttLabel],
            [ganttDurInput, ganttDurLabel],
          ].forEach(([inp, lbl]) => {
            if (inp) inp.disabled = !ganttCheck.checked;
            if (lbl) lbl.style.opacity = ganttCheck.checked ? "1" : "0.45";
            if (inp) inp.style.opacity = ganttCheck.checked ? "1" : "0.45";
          });
        };
        syncGanttFields();

        // Buttons
        const btnDiv = document.createElement("div");
        btnDiv.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";

        const cancelBtn = document.createElement("button");
        cancelBtn.textContent = "Отмена";
        cancelBtn.style.cssText = `padding:6px 16px;border:1px solid ${borderColor};background:transparent;color:${textColor};border-radius:4px;cursor:pointer;font-size:12px;`;
        cancelBtn.onclick = () => overlay.remove();
        btnDiv.appendChild(cancelBtn);

        const createBtn = document.createElement("button");
        createBtn.textContent = "Создать";
        createBtn.style.cssText = "padding:6px 16px;border:none;background:#4d96ff;color:#fff;border-radius:4px;cursor:pointer;font-size:12px;";
        createBtn.onclick = () => {
          const shape = selectedShape;
          // v0.5.11: включает/выключает Гант переключатель в самом окне
          // (Task 8), а не чекбокс панели; выбор запоминается как «прошлое
          // значение» для следующих меню создания
          const inGantt = ganttCheck ? ganttCheck.checked : true;
          try {
            window.vpStorage.set("vp_last_in_gantt", inGantt ? "1" : "0");
          } catch (err) {}

          const todos = modalTodos.filter(t => t.text.trim()).map(t => ({ text: t.text.trim(), done: t.done, priority: t.priority || false }));

          // v0.5.7: scope-aware — a new block connected from a frame block
          // is created inside THAT scheme (frame.data) at scheme coords
          const scope = scopeFrame && scopeFrame.data ? { frame: scopeFrame, data: scopeFrame.data } : null;
          const data = scope ? scope.data : w;

          const newNode = createDefaultNode(shape, dropX, dropY, inGantt);
          newNode.id = scope ? nextScopedSchemeId(data, "n") : "n" + w.nextId++;
          newNode.name = nameInput.value.trim() || "Новый блок";
          newNode.fill = selectedColor || null;
          newNode.note = noteInput.value;
          newNode.todos = todos;
          newNode.ganttStart = parseInt(ganttStartInput.value) || 0;
          newNode.ganttDuration = parseInt(ganttDurInput.value) || 3;
          // v0.5.11: значения аргументов, заданные в окне создания
          newNode.args = sanitizeArgsDraft(argsDraft);
          // v0.5.7: one color for block and Gantt bar — no separate ganttColor
          data.nodes.push(newNode);
          if (scope && scope.frame) {
            scope.frame.unsaved = true;
            normalizeFrameGeometry(scope.frame);
          }
          // v0.5.11: drag из панели не создаёт связь
          if (!noConnection) {
            const srcRef = scope
              ? (scope.data.nodes || []).find((n) => n.id === sourceId)
              : null;
            const newEdge = addEdge(sourceId, newNode.id, srcRef, newNode);
            // v0.5.7: the connection note entered in the modal
            if (newEdge && edgeNoteInput && edgeNoteInput.value.trim()) {
              newEdge.label = edgeNoteInput.value;
            }
          }
          // v0.5.7: remember the chosen shape for the next new-block dialog
          try { window.vpStorage.set("vp_last_block_shape", shape); } catch (err) {}
          // v0.6.4: значок «Новый блок» в свёрнутом тулбаре следует за формой
          if (typeof updateMiniShapeButton === "function") updateMiniShapeButton();
          // Check if the drop position is inside a subgraph - if so, add the new node to it
          const sgList = scope ? scope.data.subgraphs || [] : w.subgraphs;
          for (const sg of sgList) {
            if (sg.collapsed) continue;
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            sg.nodeIds.forEach(nid => {
              const n = getNodeById(nid);
              if (!n) return;
              const b = getNodeBounds(n);
              minX = Math.min(minX, b.x);
              minY = Math.min(minY, b.y);
              maxX = Math.max(maxX, b.x + b.w);
              maxY = Math.max(maxY, b.y + b.h);
            });
            if (minX === Infinity) continue;
            const pad = 30;
            if (dropX >= minX - pad && dropX <= maxX + pad && dropY >= minY - pad - 25 && dropY <= maxY + pad) {
              addNodeToSubgraph(newNode.id, sg.id, newNode);
              break;
            }
          }
          markUnsaved();
          renderGraph();
          renderGantt();
          selectSingleNode(newNode.id, newNode);
          // v0.5.14: колбэк для жеста привязки — блок добавляется в
          // паттерновую группу ПОСЛЕ фактического создания через окно
          // настроек (настройки вида обычного создания блока).
          if (typeof opts.onCreated === "function") {
            try { opts.onCreated(newNode, { data: data, scopeFrame: scopeFrame }); } catch (err) { /* не мешаем созданию */ }
          }
          overlay.remove();
        };
        btnDiv.appendChild(createBtn);
        modal.appendChild(btnDiv);

        overlay.appendChild(modal);
        overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
        document.body.appendChild(overlay);
        setTimeout(() => { nameInput.focus(); nameInput.select(); }, 50);
      }

      // v0.5.11: old signature kept — the port-drop flow of v0.5.7
      function showNewNodeFromConnectionModal(sourceId, dropX, dropY, scopeFrame) {
        showNewNodeModal(dropX, dropY, { sourceId: sourceId, scopeFrame: scopeFrame });
      }
      // v0.5.14: окно настроек нового блока доступно движку раскладки
      // (жест привязки открывает его при постановке блока в группу)
      window.showNewNodeModal = showNewNodeModal;

      // ==================== v0.5.11: WORKSPACE ARGUMENTS ====================
      // Кастомные аргументы схемы/сборки для фильтрации показа блоков.
      // Определения аргументов хранятся в файле сохранения в отдельной
      // области (w.arguments): { id, name, type: bool|num|text,
      // useVariants, variants: [] }. Значения конкретных блоков — в
      // node.args: { [argId]: value }.
      const ARG_TYPES = ["bool", "num", "text"];
      const ARG_TYPE_LABELS = {
        bool: "Логический",
        num: "Числовой",
        text: "Текстовый",
      };

      function generateArgId() {
        return (
          "arg_" +
          Date.now().toString(36) +
          "_" +
          Math.random().toString(36).slice(2, 8)
        );
      }

      function getWsArguments() {
        const w = ws();
        if (!w) return [];
        if (!Array.isArray(w.arguments)) w.arguments = [];
        return w.arguments;
      }

      function getArgById(argId) {
        return getWsArguments().find((a) => a.id === argId) || null;
      }

      // Валидация списка аргументов из файла сохранения (пропускает битые
      // записи, дополняет недостающие поля — обратная совместимость не нужна,
      // но файл мог быть отредактирован вручную)
      function normalizeWorkspaceArguments(arr) {
        if (!Array.isArray(arr)) return [];
        const out = [];
        arr.forEach((a) => {
          if (!a || typeof a !== "object") return;
          const name = String(a.name || "").trim();
          if (!name) return;
          const type = ARG_TYPES.indexOf(a.type) >= 0 ? a.type : "text";
          const arg = {
            id: String(a.id || generateArgId()),
            name: name,
            type: type,
            useVariants: a.useVariants === true && type !== "bool",
            variants: [],
          };
          if (Array.isArray(a.variants)) {
            arg.variants = a.variants
              .map((v) => String(v))
              .filter((v) => v.length > 0);
          }
          if (arg.useVariants && arg.variants.length === 0) {
            arg.useVariants = false;
          }
          out.push(arg);
        });
        return out;
      }

      // Парсер числовых значений аргументов: разделители «.» и «,» приводятся
      // к единому виду, пробелы и полупробелы (тонкие/неразрывные, разделители
      // по три знака) и апострофы удаляются. Возвращает число или null.
      function parseNumericArgValue(raw) {
        if (typeof raw === "number") return isFinite(raw) ? raw : null;
        if (typeof raw === "boolean" || raw === null || raw === undefined)
          return null;
        let s = String(raw).trim();
        if (!s) return null;
        s = s.replace(/[\s\u00A0\u2000-\u200A\u202F\u205F\u3000']/g, "");
        s = s.replace(/,/g, ".");
        if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
        const v = parseFloat(s);
        return isFinite(v) ? v : null;
      }

      // Приводит черновик значений (окно создания блока) к сохраняемому виду:
      // пустые значения выбрасываются, числа проходят парсер
      function sanitizeArgsDraft(draft) {
        const out = {};
        const args = getWsArguments();
        args.forEach((arg) => {
          if (!(arg.id in draft)) return;
          const v = draft[arg.id];
          if (v === undefined || v === null || v === "") return;
          if (arg.type === "bool") {
            if (v === true) out[arg.id] = true;
            return;
          }
          if (arg.type === "num" && !arg.useVariants) {
            const n = parseNumericArgValue(v);
            if (n !== null) out[arg.id] = n;
            return;
          }
          out[arg.id] = String(v);
        });
        return out;
      }

      // Универсальный контрол значения аргумента: булевый — переключатель,
      // числовой — поле с проверкой и парсингом «1 234,5» → 1234.5,
      // текстовый — поле или выпадающий список вариантов
      function buildArgValueControl(arg, value, setValue) {
        const mk = (t, css) => {
          const el = document.createElement(t);
          if (css) el.style.cssText = css;
          return el;
        };
        const inputCss =
          "flex:1;min-width:0;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);padding:2px 5px;border-radius:3px;font-size:11px;";

        if (arg.type === "bool") {
          const wrap = mk("label", "display:inline-flex;align-items:center;gap:5px;cursor:pointer;flex:1;min-width:0;");
          const cb = mk("input");
          cb.type = "checkbox";
          cb.checked = value === true;
          cb.style.cssText = "cursor:pointer;width:auto;margin:0;";
          cb.title = "Значение логического аргумента «" + arg.name + "»";
          cb.addEventListener("change", () => setValue(cb.checked));
          wrap.appendChild(cb);
          const state = mk("span", "font-size:10px;color:var(--text-muted);");
          const syncState = () => {
            state.textContent = cb.checked ? "да" : "нет";
          };
          cb.addEventListener("change", syncState);
          syncState();
          wrap.appendChild(state);
          return wrap;
        }

        // Выбор из списка вариантов (для числовых и текстовых)
        if (arg.useVariants && arg.variants.length > 0) {
          const sel = mk("select", inputCss + "cursor:pointer;");
          sel.title = "Значение аргумента «" + arg.name + "» (варианты)";
          const emptyOpt = mk("option");
          emptyOpt.value = "";
          emptyOpt.textContent = "— не задано —";
          sel.appendChild(emptyOpt);
          arg.variants.forEach((v) => {
            const opt = mk("option");
            opt.value = v;
            opt.textContent = v;
            sel.appendChild(opt);
          });
          sel.value = value !== undefined && value !== null ? String(value) : "";
          if (sel.value !== "" && !arg.variants.some((v) => v === String(value))) {
            // сохранённое значение больше не входит в варианты
            sel.value = "";
          }
          sel.addEventListener("change", () => {
            if (sel.value === "") setValue(undefined);
            else setValue(sel.value);
          });
          return sel;
        }

        const inp = mk("input", inputCss);
        inp.type = "text";
        inp.value =
          value === undefined || value === null ? "" : String(value);
        inp.placeholder =
          arg.type === "num" ? "число (например 1 234,5)" : "значение";
        inp.title = "Значение аргумента «" + arg.name + "»";
        inp.addEventListener("change", () => {
          const raw = inp.value;
          if (raw.trim() === "") {
            inp.style.borderColor = "";
            setValue(undefined);
            return;
          }
          if (arg.type === "num") {
            const n = parseNumericArgValue(raw);
            if (n === null) {
              // допустимы только числовые значения
              inp.style.borderColor = "#e5484d";
              inp.title =
                "Допустимы только числа. Разделители «.» и «,» равнозначны, пробелы удаляются";
              return;
            }
            inp.style.borderColor = "";
            inp.value = String(n).replace(".", ",");
            setValue(n);
          } else {
            inp.style.borderColor = "";
            setValue(raw);
          }
        });
        return inp;
      }

      // Редактор значений аргументов для ОДНОГО блока. target — живой блок
      // (значения пишутся сразу в node.args) или черновик {} окна создания.
      function renderNodeArgsEditor(container, target, onChanged) {
        if (!container) return;
        const args = getWsArguments();
        container.innerHTML = "";
        if (!target.args) target.args = {};
        if (!args.length) {
          const empty = document.createElement("div");
          empty.style.cssText = "font-size:11px;color:var(--text-muted);";
          empty.textContent =
            "Аргументов пока нет — добавьте их в правой панели (сбросить выделение) → раздел «Аргументы».";
          container.appendChild(empty);
          return;
        }
        args.forEach((arg) => {
          const row = document.createElement("div");
          row.style.cssText = "display:flex;align-items:center;gap:6px;margin:3px 0;";
          const lbl = document.createElement("span");
          lbl.textContent = arg.name;
          lbl.title =
            ARG_TYPE_LABELS[arg.type] +
            (arg.useVariants ? " · выбор из списка вариантов" : "");
          lbl.style.cssText =
            "font-size:11px;color:var(--text-secondary);min-width:84px;max-width:120px;flex-shrink:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
          row.appendChild(lbl);
          const control = buildArgValueControl(
            arg,
            target.args[arg.id],
            (v) => {
              if (v === undefined) delete target.args[arg.id];
              else target.args[arg.id] = v;
              markUnsaved();
              if (onChanged) onChanged(v);
            },
          );
          row.appendChild(control);
          container.appendChild(row);
        });
      }

      // Редактор ОПРЕДЕЛЕНИЯ одного аргумента (имя, тип, варианты) —
      // используется менеджером аргументов в правой панели.
      // onLiveEdit — «лёгкое» сохранение без перерисовки менеджера, чтобы
      // редактор не закрывался при каждом изменении; onDone — закрыть редактор
      function buildArgumentEditorRow(arg, onDone, onLiveEdit) {
        const lightSave = () => {
          markUnsaved();
          saveState();
          renderGraph(); // v0.6.1: обновить подписи значений аргументов над блоками
          applyFilterGhosts();
          if (onLiveEdit) onLiveEdit();
        };
        const wrap = document.createElement("div");
        wrap.style.cssText =
          "border:1px solid var(--border-hover);border-radius:4px;padding:6px;margin-bottom:4px;display:flex;flex-direction:column;gap:5px;background:var(--bg-tertiary);";

        // v0.5.12: поле названия — отдельной строкой на всю ширину (раньше
        // select типа с width:100% отжимал у него всё место, оставляя
        // несколько пикселей)
        const nameInp = document.createElement("input");
        nameInp.type = "text";
        nameInp.value = arg.name;
        nameInp.placeholder = "Название аргумента";
        nameInp.style.cssText =
          "display:block;width:100%;box-sizing:border-box;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);padding:2px 5px;border-radius:3px;font-size:11px;";
        nameInp.addEventListener("input", () => {
          const v = nameInp.value.trim();
          if (v) {
            arg.name = v;
            lightSave();
          }
        });
        wrap.appendChild(nameInp);

        // строка управления: тип + завершение редактирования
        const ctlRow = document.createElement("div");
        ctlRow.style.cssText = "display:flex;align-items:center;gap:5px;";

        const typeSel = document.createElement("select");
        typeSel.style.cssText =
          "flex:1;min-width:0;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);border-radius:3px;font-size:11px;padding:2px;cursor:pointer;";
        ARG_TYPES.forEach((t) => {
          const opt = document.createElement("option");
          opt.value = t;
          opt.textContent = ARG_TYPE_LABELS[t];
          typeSel.appendChild(opt);
        });
        typeSel.value = arg.type;
        typeSel.addEventListener("change", () => {
          arg.type = typeSel.value;
          if (arg.type === "bool") arg.useVariants = false;
          else if (!arg.variants.length) arg.useVariants = false;
          lightSave();
          rebuildVariants();
        });
        ctlRow.appendChild(typeSel);

        const doneBtn = document.createElement("button");
        doneBtn.textContent = "✓";
        doneBtn.title = "Завершить редактирование аргумента";
        doneBtn.style.cssText =
          "flex-shrink:0;background:var(--accent-bg);color:var(--text-primary);border:1px solid var(--border-color);border-radius:3px;cursor:pointer;font-size:11px;padding:2px 8px;";
        doneBtn.onclick = () => {
          if (onDone) onDone();
        };
        ctlRow.appendChild(doneBtn);
        wrap.appendChild(ctlRow);

        // Выбор из списка вариантов (только числовой/текстовый)
        const variantsWrap = document.createElement("div");
        const rebuildVariants = () => {
          variantsWrap.innerHTML = "";
          if (arg.type === "bool") {
            const hint = document.createElement("div");
            hint.style.cssText = "font-size:10px;color:var(--text-muted);";
            hint.textContent = "У логического аргумента значение — переключатель да/нет";
            variantsWrap.appendChild(hint);
            return;
          }
          const cbRow = document.createElement("label");
          cbRow.style.cssText =
            "display:flex;align-items:center;gap:5px;font-size:11px;color:var(--text-secondary);cursor:pointer;user-select:none;";
          const varCb = document.createElement("input");
          varCb.type = "checkbox";
          varCb.checked = !!arg.useVariants;
          varCb.style.cssText = "cursor:pointer;width:auto;margin:0;";
          varCb.title = "Значение аргумента выбирается из списка вариантов вместо свободного ввода";
          varCb.addEventListener("change", () => {
            arg.useVariants = varCb.checked;
            if (arg.useVariants && arg.variants.length === 0) {
              arg.variants.push("");
            }
            lightSave();
            rebuildVariants();
          });
          const cbLbl = document.createElement("span");
          cbLbl.textContent = "Выбор из списка вариантов";
          cbRow.appendChild(varCb);
          cbRow.appendChild(cbLbl);
          variantsWrap.appendChild(cbRow);

          if (arg.useVariants) {
            arg.variants.forEach((v, vi) => {
              const vRow = document.createElement("div");
              vRow.style.cssText = "display:flex;align-items:center;gap:4px;margin-top:3px;";
              const vInp = document.createElement("input");
              vInp.type = "text";
              vInp.value = v;
              vInp.placeholder = arg.type === "num" ? "число" : "значение";
              vInp.style.cssText =
                "flex:1;min-width:0;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);padding:2px 5px;border-radius:3px;font-size:11px;";
              vInp.addEventListener("change", () => {
                let val = vInp.value.trim();
                if (arg.type === "num") {
                  const n = parseNumericArgValue(val);
                  if (n === null && val !== "") {
                    vInp.style.borderColor = "#e5484d";
                    return;
                  }
                  vInp.style.borderColor = "";
                  if (val !== "") val = String(n);
                }
                arg.variants[vi] = val;
                lightSave();
              });
              const vDel = document.createElement("button");
              vDel.textContent = "✕";
              vDel.title = "Удалить вариант";
              vDel.style.cssText =
                "background:none;border:none;color:var(--text-muted);cursor:pointer;font-size:12px;padding:0 3px;";
              vDel.onclick = () => {
                arg.variants.splice(vi, 1);
                if (arg.variants.length === 0) arg.useVariants = false;
                lightSave();
                rebuildVariants();
              };
              vRow.appendChild(vInp);
              vRow.appendChild(vDel);
              variantsWrap.appendChild(vRow);
            });
            const vAdd = document.createElement("button");
            vAdd.textContent = "+ значение";
            vAdd.style.cssText =
              "margin-top:3px;background:var(--accent-bg);color:var(--text-primary);border:1px solid var(--border-color);border-radius:3px;cursor:pointer;font-size:10px;padding:2px 8px;";
            vAdd.onclick = () => {
              arg.variants.push("");
              rebuildVariants();
            };
            variantsWrap.appendChild(vAdd);
          }
        };
        wrap.appendChild(variantsWrap);
        rebuildVariants();

        return wrap;
      }

      // Менеджер аргументов схемы/сборки в правой панели (когда не выделено
      // ни одного блока): список всех аргументов + добавление/правка/удаление
      let _autoOpenArgId = null;

      function renderArgumentsManager(container) {
        if (!container) return;
        const args = getWsArguments();
        container.innerHTML = "";

        if (!args.length) {
          const empty = document.createElement("div");
          empty.style.cssText = "font-size:11px;color:var(--text-muted);margin-bottom:6px;";
          empty.textContent =
            "Аргументов нет. Аргумент задаётся для фильтрации показа блоков: у блоков выбирается его значение, а фильтр (воронка у поиска) скрывает/показывает блоки по условиям.";
          container.appendChild(empty);
        }

        args.forEach((arg) => {
          const row = document.createElement("div");
          row.className = "arg-manager-row";
          row.style.cssText =
            "border:1px solid var(--border-color);border-radius:4px;padding:4px 6px;margin-bottom:4px;";
          const head = document.createElement("div");
          head.style.cssText = "display:flex;align-items:center;gap:6px;";
          const name = document.createElement("span");
          name.textContent = arg.name;
          name.style.cssText =
            "flex:1;min-width:0;font-size:12px;font-weight:bold;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
          head.appendChild(name);
          const typeChip = document.createElement("span");
          typeChip.textContent = ARG_TYPE_LABELS[arg.type];
          typeChip.title = arg.useVariants
            ? "Выбор из списка вариантов: " + arg.variants.join(", ")
            : ARG_TYPE_LABELS[arg.type];
          typeChip.style.cssText =
            "font-size:10px;color:var(--text-muted);border:1px solid var(--border-color);border-radius:8px;padding:0 6px;white-space:nowrap;";
          head.appendChild(typeChip);
          // v0.6.1: «глаз» — показ значения этого аргумента текстом над
          // блоками на схеме. Замещающий: активен максимум один аргумент,
          // синхронизирован с чекбоксом «Отображать значения аргумента в
          // схеме» в меню фильтра (воронка у поиска)
          const eyeActive =
            filterState.argDisplay &&
            filterState.argDisplay.enabled &&
            filterState.argDisplay.argId === arg.id;
          const eyeBtn = document.createElement("button");
          eyeBtn.textContent = "👁";
          eyeBtn.title = eyeActive
            ? "Скрыть значение аргумента над блоками"
            : "Показывать значение аргумента текстом над блоками на схеме (замещает ранее выбранный глаз)";
          eyeBtn.style.cssText =
            "background:none;border:none;cursor:pointer;font-size:13px;padding:0 2px;line-height:1;" +
            (eyeActive
              ? "color:var(--accent);opacity:1;"
              : "color:var(--text-muted);opacity:0.55;");
          eyeBtn.onclick = () => {
            const ad = filterState.argDisplay;
            const isActive =
              ad && ad.enabled && ad.argId === arg.id;
            setArgValueDisplay(!isActive, arg.id);
          };
          head.appendChild(eyeBtn);
          const editBtn = document.createElement("button");
          editBtn.textContent = "✎";
          editBtn.title = "Редактировать аргумент (имя, тип, варианты)";
          editBtn.style.cssText =
            "background:none;border:none;color:var(--text-secondary);cursor:pointer;font-size:12px;padding:0 2px;";
          const delBtn = document.createElement("button");
          delBtn.textContent = "✕";
          delBtn.title = "Удалить аргумент (значения у блоков тоже будут удалены)";
          delBtn.style.cssText =
            "background:none;border:none;color:#ff6b6b;cursor:pointer;font-size:12px;padding:0 2px;";
          head.appendChild(editBtn);
          head.appendChild(delBtn);
          row.appendChild(head);

          const editorSlot = document.createElement("div");
          row.appendChild(editorSlot);

          const openEditor = () => {
            editorSlot.innerHTML = "";
            editorSlot.appendChild(
              buildArgumentEditorRow(
                arg,
                () => {
                  editorSlot.innerHTML = "";
                },
                () => {
                  // живое обновление строки без пересоздания редактора
                  name.textContent = arg.name;
                  typeChip.textContent = ARG_TYPE_LABELS[arg.type];
                  typeChip.title = arg.useVariants
                    ? "Выбор из списка вариантов: " + arg.variants.filter(Boolean).join(", ")
                    : ARG_TYPE_LABELS[arg.type];
                },
              ),
            );
          };
          if (_autoOpenArgId === arg.id) {
            _autoOpenArgId = null;
            openEditor();
          }
          editBtn.onclick = () => {
            if (editorSlot.firstChild) {
              editorSlot.innerHTML = "";
            } else {
              openEditor();
            }
          };
          delBtn.onclick = () => {
            const doDelete = () => deleteWorkspaceArgument(arg.id);
            if (typeof window.vpCloseWarning === "function") {
              window
                .vpCloseWarning({
                  title: "Удалить аргумент?",
                  text:
                    'Аргумент "' +
                    arg.name +
                    '" будет удалён из схемы/сборки, а его значения — из всех блоков.',
                  confirmText: "Удалить",
                })
                .then((ok) => {
                  if (ok) doDelete();
                });
            } else {
              doDelete();
            }
          };
          container.appendChild(row);
        });

        const addBtn = document.createElement("button");
        addBtn.textContent = "+ Добавить аргумент";
        addBtn.title = "Добавить новый аргумент схемы/сборки (булевый, числовой или текстовый)";
        addBtn.style.cssText =
          "background:var(--accent-bg);color:var(--text-primary);border:1px solid var(--border-color);border-radius:4px;cursor:pointer;font-size:11px;padding:3px 10px;";
        addBtn.onclick = () => {
          const arg = {
            id: generateArgId(),
            name: "Новый аргумент",
            type: "text",
            useVariants: false,
            variants: [],
          };
          getWsArguments().push(arg);
          // argsChanged() перерисует менеджер; у нового аргумента сразу
          // откроется редактор — помечаем его для авто-раскрытия
          _autoOpenArgId = arg.id;
          argsChanged();
        };
        container.appendChild(addBtn);
      }

      function deleteWorkspaceArgument(argId) {
        const w = ws();
        if (!w) return;
        w.arguments = (w.arguments || []).filter((a) => a.id !== argId);
        // удалить значения из всех блоков корня и всех вложенных схем
        const clean = (data) => {
          if (!data || !Array.isArray(data.nodes)) return;
          data.nodes.forEach((n) => {
            if (n.args && argId in n.args) delete n.args[argId];
          });
          (data.frames || []).forEach((fr) => clean(fr.data));
        };
        clean(w);
        // v0.5.11: правило фильтра по удалённому аргументу выключается
        ["rule1", "rule2"].forEach((k) => {
          if (filterState[k] && filterState[k].kind === "arg" && filterState[k].argId === argId) {
            filterState[k] = null;
          }
        });
        argsChanged();
      }

      // Общая реакция на изменение НАБОРА аргументов: пересохранить,
      // перерисовать менеджер/панель и пересчитать призраков фильтра.
      // v0.6.1: renderGraph — подписи значений аргументов над блоками и
      // выключение показа значений удалённого аргумента
      function argsChanged() {
        markUnsaved();
        saveState();
        document.querySelectorAll(".args-manager-list").forEach((mgr) => {
          renderArgumentsManager(mgr);
        });
        renderGraph();
        applyFilterGhosts();
      }

      // ==================== v0.5.11: BLOCK FILTER (funnel) ====================
      // Фильтр показа блоков схемы/сборки: до двух правил (дата выполнения по
      // Ганту или аргумент) с режимом «показывать только совпадения» (по
      // умолчанию) / «скрывать совпадения» и сочетанием «оба true» / «одно из
      // двух» (по умолчанию — оба). Скрытые блоки становятся «призраками» —
      // радикально теряют яркость, сохраняя остаточные следы цветовой
      // маркировки. Состояние фильтра — сеансовое (в файл не пишется).
      let filterState = {
        mode: "show", // "show" | "hide"
        // v0.6.1: включены ли условия скрытия/показа блоков. Отключается,
        // когда фильтр нужен только для отображения значений аргументов
        rulesEnabled: true,
        rule1: null,
        rule2: null,
        combine: "and", // "and" | "or"
        // v0.6.1: показ значения аргумента текстом над блоками (замещающий
        // режим — одновременно отображается только один аргумент); синхро-
        // низуется с «глазом» в панели свойств и чекбоксом в меню фильтра
        argDisplay: { enabled: false, argId: null },
      };

      function activeFilterRules() {
        return [filterState.rule1, filterState.rule2].filter(Boolean);
      }

      // v0.5.11: правила, ссылающиеся на удалённый аргумент или на аргумент
      // другой вкладки, тихо выключаются (иначе «показывать только совпадения»
      // сделало бы призраками вообще все блоки)
      function sanitizeFilterRules() {
        ["rule1", "rule2"].forEach((k) => {
          const r = filterState[k];
          if (r && r.kind === "arg" && !getArgById(r.argId)) {
            filterState[k] = null;
          }
        });
      }

      // v0.6.1: показ значения аргумента выключается, если аргумент удалён
      // или принадлежит другой вкладке
      function sanitizeArgDisplay() {
        const ad = filterState.argDisplay;
        if (ad && ad.enabled && !getArgById(ad.argId)) {
          ad.enabled = false;
          ad.argId = null;
          return true;
        }
        return false;
      }

      // v0.6.1: единая точка включения показа значений аргумента —
      // синхронизирует меню фильтра, «глаз» в панели свойств и отрисовку
      function setArgValueDisplay(enabled, argId) {
        const ad = filterState.argDisplay;
        const args = getWsArguments();
        if (enabled && (!argId || !getArgById(argId))) {
          if (!args.length) return;
          argId = args[0].id;
        }
        ad.enabled = !!enabled;
        ad.argId = enabled ? argId : null;
        // отрисовка подписей значений над блоками (внутри — applyFilterGhosts)
        renderGraph();
        rebuildFilterPanel();
        document.querySelectorAll(".args-manager-list").forEach((mgr) => {
          renderArgumentsManager(mgr);
        });
        saveState();
      }

      // v0.6.1: фильтр «активен», когда либо включён показ значений
      // аргумента, либо условия скрытия/показа с включённым чекбоксом
      function isFilterActive() {
        if (filterState.argDisplay && filterState.argDisplay.enabled) return true;
        return (
          filterState.rulesEnabled !== false &&
          activeFilterRules().length > 0
        );
      }

      function todayIsoDate() {
        const d = new Date();
        return (
          d.getFullYear() +
          "-" +
          String(d.getMonth() + 1).padStart(2, "0") +
          "-" +
          String(d.getDate()).padStart(2, "0")
        );
      }

      // Дата выполнения задачи = день окончания полосы Ганта
      // (начало Ганта + ganttStart + ganttDuration − 1)
      function nodeDueDate(node) {
        const w = ws();
        const gc = (w && w.ganttConfig) || {};
        if (!gc.startDate) return null;
        const due = new Date(gc.startDate + "T00:00:00");
        if (isNaN(due.getTime())) return null;
        const day =
          (Number(node.ganttStart) || 0) + (Number(node.ganttDuration) || 3);
        due.setDate(due.getDate() + day - 1);
        return due;
      }

      // Подпадает ли блок под одно правило фильтра
      function nodeMatchesFilterRule(node, rule) {
        if (!node || !rule) return false;
        const w = ws();
        if (!w) return false;

        if (rule.kind === "due") {
          // фильтрация на основе диаграмм Ганта; заметки и блоки без Ганта
          // не имеют даты выполнения и не подпадают
          if (node.shape === "note" || node.inGantt === false) return false;
          const due = nodeDueDate(node);
          if (!due) return false;
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          if (rule.op === "overdue") return due.getTime() < today.getTime();
          if (!rule.date) return false;
          const cmp = new Date(rule.date + "T00:00:00");
          if (isNaN(cmp.getTime())) return false;
          if (rule.op === "before") return due.getTime() < cmp.getTime();
          if (rule.op === "on") return due.getTime() === cmp.getTime();
          if (rule.op === "after") return due.getTime() > cmp.getTime();
          return false;
        }

        // v0.6.0b: спец-фильтр согласования действий нейросети (3 состояния)
        if (rule.kind === "coord") {
          const states = Array.isArray(rule.states) && rule.states.length ? rule.states : ["pending"];
          const st = node.coordination || null;
          if (!st) return false;
          if (states.indexOf("any") >= 0) return true;
          return states.indexOf(st) >= 0;
        }

        const arg = getArgById(rule.argId);
        if (!arg) return false;
        const has = node.args && rule.argId in node.args;
        const v = has ? node.args[rule.argId] : undefined;

        if (arg.type === "bool") {
          // для булевого достаточно выбрать аргумент: совпадение = «да»
          return v === true;
        }

        if (arg.type === "num") {
          const nv = parseNumericArgValue(v);
          if (nv === null) return false;
          const a = parseNumericArgValue(rule.valRaw);
          const b = parseNumericArgValue(rule.val2Raw);
          if (rule.op === "range") {
            if (a === null || b === null) return false;
            return nv >= Math.min(a, b) && nv <= Math.max(a, b);
          }
          if (a === null) return false;
          if (rule.op === "lt") return nv < a;
          if (rule.op === "gt") return nv > a;
          return Math.abs(nv - a) < 1e-9; // eq
        }

        // текстовый: совпадение по выбранным значениям (чекбоксы)
        if (!Array.isArray(rule.values) || rule.values.length === 0)
          return false;
        if (v === undefined || v === null || v === "") return false;
        return rule.values.indexOf(String(v)) !== -1;
      }

      // Все значения текстового аргумента, реально выставленные у блоков
      // (если у аргумента нет своего списка вариантов)
      function collectTextArgValues(argId) {
        const set = new Set();
        const visit = (data) => {
          if (!data || !Array.isArray(data.nodes)) return;
          data.nodes.forEach((n) => {
            if (
              n.args &&
              argId in n.args &&
              n.args[argId] !== undefined &&
              n.args[argId] !== null &&
              n.args[argId] !== ""
            ) {
              set.add(String(n.args[argId]));
            }
          });
          (data.frames || []).forEach((fr) => visit(fr.data));
        };
        visit(ws());
        return Array.from(set);
      }

      // Множество node-объектов, которые фильтр делает призраками
      function getFilterHiddenNodeSet() {
        const hidden = new Set();
        sanitizeFilterRules();
        // v0.6.1: условия отключены чекбоксом — призраков нет (фильтр может
        // при этом продолжать отображать значения аргументов)
        if (!filterState.rulesEnabled) return hidden;
        if (!isFilterActive()) return hidden;
        const rules = activeFilterRules();
        // v0.6.1: активным может быть ТОЛЬКО показ значений аргумента
        // (правил нет) — тогда блоки не скрываются вовсе
        if (rules.length === 0) return hidden;
        const matchNode = (node) => {
          if (rules.length === 1) return nodeMatchesFilterRule(node, rules[0]);
          const m1 = nodeMatchesFilterRule(node, rules[0]);
          const m2 = nodeMatchesFilterRule(node, rules[1]);
          return filterState.combine === "or" ? m1 || m2 : m1 && m2;
        };
        const visit = (data) => {
          if (!data || !Array.isArray(data.nodes)) return;
          data.nodes.forEach((n) => {
            const m = matchNode(n);
            if (filterState.mode === "show") {
              if (!m) hidden.add(n);
            } else if (m) {
              hidden.add(n);
            }
          });
          (data.frames || []).forEach((fr) => visit(fr.data));
        };
        visit(ws());
        return hidden;
      }

      // Resolve endpoints of a drawn edge (root edges, frame scheme edges,
      // cross-scheme links — including links of nested assemblies)
      function resolveEdgeEndpointNodes(edgeId) {
        const w = ws();
        if (!w) return null;
        const findInData = (data, ownerFrame) => {
          if (!data) return null;
          const resolveIn = (d) => (id) =>
            (d.nodes || []).find((n) => n.id === id) || null;
          const e = (data.edges || []).find((x) => x.id === edgeId);
          if (e) {
            const res = ownerFrame
              ? resolveIn(data)
              : (id) => getNodeById(id);
            return [res(e.from), res(e.to)];
          }
          for (const fr of data.frames || []) {
            const r = findInData(fr.data, fr);
            if (r) return r;
          }
          const link = (data.links || []).find((x) => x.id === edgeId);
          if (link) {
            const resolveRef = (ref) => {
              if (!ref) return null;
              if (ref.node)
                return ownerFrame
                  ? resolveIn(data)(ref.node)
                  : getNodeById(ref.node);
              const fr = asmFindFrameInData(data, ref.frame);
              if (fr && fr.data)
                return (
                  (fr.data.nodes || []).find((n) => n.id === ref.block) || null
                );
              return null;
            };
            return [resolveRef(link.from), resolveRef(link.to)];
          }
          return null;
        };
        return findInData(w, null);
      }

      // Применяет призраков фильтра к отрисованным блокам и связям
      function applyFilterGhosts() {
        const svg = document.getElementById("graph-svg");
        sanitizeArgDisplay();
        const hidden = getFilterHiddenNodeSet();
        // v0.6.1: воронка «вжата», когда включён и показ значений аргумента
        const active =
          hidden.size > 0 ||
          !!(filterState.argDisplay && filterState.argDisplay.enabled);
        const btn = document.getElementById("filter-toggle");
        if (btn) btn.classList.toggle("active", active);
        updateFilterCount();
        if (!svg) return;
        svg.querySelectorAll(".node-group").forEach((g) => {
          const nodeId = g.getAttribute("data-node-id");
          let node = null;
          if (nodeId) {
            const frEl = g.closest("[data-frame-id]");
            if (frEl) {
              const fr = getFrameById(frEl.getAttribute("data-frame-id"));
              node =
                fr && fr.data && fr.data.nodes
                  ? fr.data.nodes.find((n) => n.id === nodeId) || null
                  : null;
            } else {
              node = getNodeById(nodeId);
            }
          }
          g.classList.toggle(
            "filter-ghost",
            !!(node && hidden.has(node)),
          );
        });
        // связи, у которых хотя бы один конец скрыт, гаснут тем же образом
        svg.querySelectorAll(".edge-group[data-edge-id]").forEach((eg) => {
          const ends = resolveEdgeEndpointNodes(eg.getAttribute("data-edge-id"));
          const ghosted =
            !!ends &&
            ends.some(
              (n) => n && hidden.has(n),
            );
          eg.classList.toggle("edge-ghost", ghosted);
        });
      }

      function updateFilterCount() {
        const el = document.getElementById("filter-count");
        if (!el) return;
        sanitizeFilterRules();
        sanitizeArgDisplay();
        const ad = filterState.argDisplay;
        if (!isFilterActive()) {
          el.textContent = "";
          return;
        }
        // v0.6.1: без активных условий показываем, что фильтр отображает
        // значения аргумента (сам он блоки не скрывает)
        const rules =
          filterState.rulesEnabled !== false ? activeFilterRules() : [];
        if (!rules.length && ad.enabled) {
          const arg = getArgById(ad.argId);
          el.textContent = arg
            ? "Отображается: " + arg.name
            : "Отображается значение аргумента";
          return;
        }
        let total = 0;
        let matched = 0;
        const visit = (data) => {
          if (!data || !Array.isArray(data.nodes)) return;
          data.nodes.forEach((n) => {
            total++;
            const m =
              rules.length === 1
                ? nodeMatchesFilterRule(n, rules[0])
                : rules.length === 2
                  ? filterState.combine === "or"
                    ? nodeMatchesFilterRule(n, rules[0]) ||
                      nodeMatchesFilterRule(n, rules[1])
                    : nodeMatchesFilterRule(n, rules[0]) &&
                      nodeMatchesFilterRule(n, rules[1])
                  : false;
            if (m) matched++;
          });
          (data.frames || []).forEach((fr) => visit(fr.data));
        };
        visit(ws());
        const countText =
          filterState.mode === "show"
            ? "Совпадает: " + matched + " из " + total
            : "Скроется: " + matched + " из " + total;
        el.textContent = ad.enabled
          ? countText + "  ·  Отображается: " +
            ((getArgById(ad.argId) || {}).name || "аргумент")
          : countText;
      }

      // ---------- filter panel UI ----------
      const FILTER_CSS_BTN =
        "background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);border-radius:3px;font-size:11px;padding:2px 4px;cursor:pointer;";
      const FILTER_CSS_INP =
        "flex:1;min-width:0;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);border-radius:3px;font-size:11px;padding:2px 4px;outline:none;";

      function buildFilterRuleRow(container, rule, setRule) {
        if (!container) return;
        container.innerHTML = "";
        const args = getWsArguments();

        const typeRow = document.createElement("div");
        typeRow.style.cssText = "display:flex;align-items:center;gap:5px;";
        const numLbl = document.createElement("span");
        numLbl.style.cssText = "color:var(--text-muted);white-space:nowrap;";
        numLbl.textContent = container.id === "filter-rule1" ? "Условие 1:" : "Условие 2:";
        typeRow.appendChild(numLbl);

        const sel = document.createElement("select");
        sel.style.cssText =
          FILTER_CSS_BTN + "flex:1;min-width:0;width:auto;max-width:200px;overflow:hidden;text-overflow:ellipsis;";
        const optNone = document.createElement("option");
        optNone.value = "";
        optNone.textContent = "Нет";
        sel.appendChild(optNone);
        const optDue = document.createElement("option");
        optDue.value = "__due__";
        optDue.textContent = "Дата выполнения (Гант)";
        sel.appendChild(optDue);
        args.forEach((a) => {
          const opt = document.createElement("option");
          opt.value = a.id;
          opt.textContent = a.name + " (" + ARG_TYPE_LABELS[a.type] + ")";
          sel.appendChild(opt);
        });
        // v0.6.0b: спец-фильтр согласования виден, только если нейросеть
        // уже активировала его (есть блоки с состоянием согласования)
        const anyCoord = (function () {
          let found = false;
          const visit = (data) => {
            if (!data || found) return;
            (data.nodes || []).forEach((n) => { if (n.coordination) found = true; });
            (data.frames || []).forEach((fr) => visit(fr.data));
          };
          visit(ws());
          return found;
        })();
        if (anyCoord) {
          const optCoord = document.createElement("option");
          optCoord.value = "__coord__";
          optCoord.textContent = "Согласование (нейросеть)";
          sel.appendChild(optCoord);
        }
        sel.value = rule
          ? rule.kind === "due"
            ? "__due__"
            : rule.kind === "coord"
              ? "__coord__"
              : rule.argId
          : "";
        sel.onchange = () => {
          if (!sel.value) {
            setRule(null);
          } else if (sel.value === "__due__") {
            setRule({ kind: "due", op: "overdue", date: todayIsoDate() });
          } else if (sel.value === "__coord__") {
            setRule({ kind: "coord", states: ["pending"] });
          } else {
            setRule({ kind: "arg", argId: sel.value, op: "eq", valRaw: "", val2Raw: "", values: [] });
          }
          rebuildFilterPanel();
          applyFilterGhosts();
        };
        typeRow.appendChild(sel);
        container.appendChild(typeRow);

        if (!rule) return;

        // --- controls of the chosen rule ---
        const ctrlRow = document.createElement("div");
        ctrlRow.style.cssText = "display:flex;align-items:center;gap:5px;flex-wrap:wrap;";

        if (rule.kind === "due") {
          const opSel = document.createElement("select");
          opSel.style.cssText = FILTER_CSS_BTN + "width:auto;";
          [
            ["overdue", "Просрочено"],
            ["before", "До даты"],
            ["on", "На дату"],
            ["after", "После даты"],
          ].forEach(([v, l]) => {
            const o = document.createElement("option");
            o.value = v;
            o.textContent = l;
            opSel.appendChild(o);
          });
          opSel.value = rule.op || "overdue";
          opSel.onchange = () => {
            rule.op = opSel.value;
            rebuildFilterPanel();
            applyFilterGhosts();
          };
          ctrlRow.appendChild(opSel);

          if (rule.op !== "overdue") {
            const dateInp = document.createElement("input");
            dateInp.type = "date";
            dateInp.value = rule.date || todayIsoDate();
            dateInp.style.cssText = FILTER_CSS_INP + "width:auto;";
            dateInp.title = "Дата выполнения задачи (день окончания полосы Ганта)";
            dateInp.onchange = () => {
              rule.date = dateInp.value;
              applyFilterGhosts();
            };
            ctrlRow.appendChild(dateInp);
          } else {
            const hint = document.createElement("span");
            hint.style.cssText = "color:var(--text-muted);";
            hint.textContent = "— дата окончания уже прошла";
            ctrlRow.appendChild(hint);
          }
          container.appendChild(ctrlRow);
          return;
        }

        // v0.6.0b: контролы состояния согласования (NULL/1/0)
        if (rule.kind === "coord") {
          const states = Array.isArray(rule.states) ? rule.states : ["pending"];
          const coordDefs = [
            ["pending", "Ожидают ответа (NULL)"],
            ["approved", "Одобрено (1)"],
            ["rejected", "Отклонено (0)"],
            ["any", "Любое состояние"],
          ];
          coordDefs.forEach(([v, l]) => {
            const lbl = document.createElement("label");
            lbl.style.cssText = "display:flex;align-items:center;gap:4px;color:var(--text-secondary);";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = states.indexOf(v) >= 0;
            cb.onchange = () => {
              const set = new Set(rule.states || []);
              if (cb.checked) set.add(v); else set.delete(v);
              rule.states = Array.from(set);
              applyFilterGhosts();
              updateFilterCount();
            };
            lbl.appendChild(cb);
            lbl.appendChild(document.createTextNode(l));
            ctrlRow.appendChild(lbl);
          });
          container.appendChild(ctrlRow);
          return;
        }

        const arg = getArgById(rule.argId);
        if (!arg) return;

        if (arg.type === "bool") {
          const hint = document.createElement("span");
          hint.style.cssText = "color:var(--text-muted);";
          hint.textContent =
            "Совпадают блоки, у которых «" + arg.name + "» = да (включён)";
          ctrlRow.appendChild(hint);
          container.appendChild(ctrlRow);
          return;
        }

        if (arg.type === "num") {
          const opSel = document.createElement("select");
          opSel.style.cssText = FILTER_CSS_BTN + "width:auto;";
          [
            ["lt", "<"],
            ["eq", "="],
            ["gt", ">"],
            ["range", "диапазон"],
          ].forEach(([v, l]) => {
            const o = document.createElement("option");
            o.value = v;
            o.textContent = l;
            opSel.appendChild(o);
          });
          opSel.value = rule.op || "eq";
          opSel.onchange = () => {
            rule.op = opSel.value;
            rebuildFilterPanel();
            applyFilterGhosts();
          };
          ctrlRow.appendChild(opSel);

          const mkNum = (key, placeholder) => {
            const inp = document.createElement("input");
            inp.type = "text";
            inp.value = rule[key] || "";
            inp.placeholder = placeholder;
            inp.style.cssText = FILTER_CSS_INP + "max-width:110px;";
            inp.title =
              "Числовое значение. Разделители «.» и «,» равнозначны, пробелы удаляются";
            inp.onchange = () => {
              rule[key] = inp.value.trim();
              if (
                parseNumericArgValue(rule[key]) === null &&
                rule[key] !== ""
              ) {
                inp.style.borderColor = "#e5484d";
              } else {
                inp.style.borderColor = "";
                applyFilterGhosts();
              }
            };
            ctrlRow.appendChild(inp);
          };
          mkNum("valRaw", "значение");
          if (opSel.value === "range") mkNum("val2Raw", "по");
          container.appendChild(ctrlRow);
          return;
        }

        // text: выпадающий список значений с чекбоксами
        const toggleBtn = document.createElement("button");
        const opts =
          arg.useVariants && arg.variants.length
            ? arg.variants.map(String)
            : collectTextArgValues(arg.id);
        const chosen = Array.isArray(rule.values) ? rule.values : [];
        toggleBtn.textContent =
          "Значения (" + chosen.length + "/" + opts.length + ")";
        toggleBtn.title =
          arg.useVariants
            ? "Варианты, заданные у аргумента"
            : "Все значения этого аргумента, встречающиеся у блоков";
        toggleBtn.style.cssText = FILTER_CSS_BTN + "width:auto;";
        ctrlRow.appendChild(toggleBtn);
        if (!opts.length) {
          const hint = document.createElement("span");
          hint.style.cssText = "color:var(--text-muted);";
          hint.textContent = "— значений нет (ни у одного блока)";
          ctrlRow.appendChild(hint);
        }
        container.appendChild(ctrlRow);

        const list = document.createElement("div");
        list.style.cssText =
          "display:none;flex-direction:column;gap:2px;max-height:140px;overflow-y:auto;border:1px solid var(--border-color);border-radius:3px;padding:4px;margin-top:4px;";
        opts.forEach((val) => {
          const rowEl = document.createElement("label");
          rowEl.style.cssText =
            "display:flex;align-items:center;gap:5px;cursor:pointer;font-size:11px;color:var(--text-secondary);";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = chosen.indexOf(val) !== -1;
          cb.style.cssText = "cursor:pointer;width:auto;margin:0;";
          cb.onchange = () => {
            const i = rule.values.indexOf(val);
            if (cb.checked && i === -1) rule.values.push(val);
            if (!cb.checked && i !== -1) rule.values.splice(i, 1);
            toggleBtn.textContent =
              "Значения (" + rule.values.length + "/" + opts.length + ")";
            applyFilterGhosts();
          };
          const txt = document.createElement("span");
          txt.textContent = val;
          rowEl.appendChild(cb);
          rowEl.appendChild(txt);
          list.appendChild(rowEl);
        });
        toggleBtn.onclick = () => {
          list.style.display = list.style.display === "none" ? "flex" : "none";
        };
        container.appendChild(list);
      }

      function rebuildFilterPanel() {
        const r1 = document.getElementById("filter-rule1");
        const r2 = document.getElementById("filter-rule2");
        const combineRow = document.getElementById("filter-combine-row");
        if (r1) buildFilterRuleRow(r1, filterState.rule1, (v) => { filterState.rule1 = v; });
        if (r2) buildFilterRuleRow(r2, filterState.rule2, (v) => { filterState.rule2 = v; });
        if (combineRow) {
          combineRow.style.display =
            filterState.rule1 && filterState.rule2 ? "flex" : "none";
          combineRow
            .querySelectorAll('input[name="filter-combine"]')
            .forEach((rad) => {
              rad.checked = rad.value === filterState.combine;
            });
        }
        // v0.6.1: синхронизация чекбокса условий, чекбокса/выпадающего
        // списка показа значений аргумента и приглушения секции условий
        const rulesCb = document.getElementById("filter-rules-enabled");
        if (rulesCb) rulesCb.checked = filterState.rulesEnabled !== false;
        const argCb = document.getElementById("filter-arg-display-cb");
        const argRow = document.getElementById("filter-arg-display-row");
        const argSel = document.getElementById("filter-arg-display-select");
        if (argCb && argRow && argSel) {
          const args = getWsArguments();
          const ad = filterState.argDisplay;
          if (ad.enabled && !getArgById(ad.argId)) {
            ad.enabled = false;
            ad.argId = null;
          }
          argCb.checked = !!ad.enabled;
          argCb.disabled = args.length === 0;
          argCb.title = args.length
            ? "Показывать значение выбранного аргумента текстом над каждым блоком"
            : "Аргументов нет — добавьте их в правой панели свойств → «Аргументы»";
          argRow.style.display = ad.enabled ? "flex" : "none";
          argSel.innerHTML = "";
          args.forEach((a) => {
            const o = document.createElement("option");
            o.value = a.id;
            o.textContent = a.name;
            argSel.appendChild(o);
          });
          if (args.length) {
            if (!ad.argId || !getArgById(ad.argId)) ad.argId = args[0].id;
            argSel.value = ad.argId;
          }
        }
        updateFilterModeButtons();
      }

      // v0.5.12: режим фильтра — переключатель «Показывать/Скрывать» с
      // подписями по сторонам (как «Граф/Канбан» в шапке);
      // v0.6.1: при выключенном чекбоксе условий секция приглушается
      function updateFilterModeButtons() {
        const sw = document.getElementById("filter-mode-switch");
        if (sw) sw.classList.toggle("is-kanban", filterState.mode === "hide");
        document
          .querySelectorAll("#filter-mode-row .switcher-label")
          .forEach((lbl) => {
            lbl.classList.toggle(
              "active",
              lbl.getAttribute("data-mode") === filterState.mode,
            );
          });
        const rulesOn = filterState.rulesEnabled !== false;
        ["filter-rule1", "filter-rule2", "filter-combine-row"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.style.opacity = rulesOn ? "" : "0.45";
        });
        ["filter-mode-switch", "filter-rule1", "filter-rule2"].forEach((id) => {
          const el = document.getElementById(id);
          if (el && el.style) el.style.pointerEvents = rulesOn ? "" : "none";
        });
        document
          .querySelectorAll("#filter-mode-row .switcher-label")
          .forEach((lbl) => {
            lbl.style.opacity = rulesOn ? "" : "0.45";
          });
      }

      function resetBlockFilter() {
        filterState.rule1 = null;
        filterState.rule2 = null;
        filterState.combine = "and";
        filterState.mode = "show";
        filterState.rulesEnabled = true;
        filterState.argDisplay = { enabled: false, argId: null };
        rebuildFilterPanel();
        renderGraph(); // убрать подписи значений аргументов над блоками
        document.querySelectorAll(".args-manager-list").forEach((mgr) => {
          renderArgumentsManager(mgr);
        });
        applyFilterGhosts();
      }

      function setupFilter() {
        const btn = document.getElementById("filter-toggle");
        const panel = document.getElementById("filter-panel");
        if (!btn || !panel) return;

        btn.addEventListener("mousedown", (e) => e.stopPropagation());
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const isOpen = panel.style.display === "flex";
          if (isOpen) {
            panel.style.display = "none";
          } else {
            panel.style.display = "flex";
            rebuildFilterPanel();
          }
        });

        // v0.5.12: подписи и переключатель режима фильтра
        const modeRow = document.getElementById("filter-mode-row");
        if (modeRow) {
          modeRow.querySelectorAll(".switcher-label").forEach((lbl) => {
            lbl.onclick = () => {
              filterState.mode = lbl.getAttribute("data-mode") || "show";
              updateFilterModeButtons();
              applyFilterGhosts();
            };
          });
          const modeSwitch = document.getElementById("filter-mode-switch");
          if (modeSwitch)
            modeSwitch.onclick = () => {
              filterState.mode =
                filterState.mode === "show" ? "hide" : "show";
              updateFilterModeButtons();
              applyFilterGhosts();
            };
        }

        // v0.6.1: чекбокс включения условий скрытия/показа блоков
        const rulesCb = document.getElementById("filter-rules-enabled");
        if (rulesCb) {
          rulesCb.addEventListener("change", () => {
            filterState.rulesEnabled = !!rulesCb.checked;
            updateFilterModeButtons();
            applyFilterGhosts();
          });
        }

        // v0.6.1: чекбокс и выпадающий список показа значений аргумента
        // (синхронизированы с «глазом» в панели свойств через
        // setArgValueDisplay)
        const argCb = document.getElementById("filter-arg-display-cb");
        const argSel = document.getElementById("filter-arg-display-select");
        if (argCb) {
          argCb.addEventListener("change", () => {
            setArgValueDisplay(argCb.checked, filterState.argDisplay.argId);
          });
        }
        if (argSel) {
          argSel.addEventListener("change", () => {
            setArgValueDisplay(true, argSel.value);
          });
        }

        const resetBtn = document.getElementById("filter-reset-btn");
        if (resetBtn) resetBtn.onclick = resetBlockFilter;

        const combineRow = document.getElementById("filter-combine-row");
        if (combineRow) {
          combineRow
            .querySelectorAll('input[name="filter-combine"]')
            .forEach((rad) => {
              rad.addEventListener("change", () => {
                filterState.combine = rad.value;
                applyFilterGhosts();
              });
            });
        }

        // закрытие по клику мимо (фильтр при этом НЕ сбрасывается — воронка
        // остаётся «вжатой», пока фильтр активен)
        document.addEventListener("mousedown", (e) => {
          if (
            panel.style.display !== "none" &&
            !panel.contains(e.target) &&
            !btn.contains(e.target)
          ) {
            panel.style.display = "none";
          }
        });
      }

      // ==================== CONTEXT MENU ====================
      function showContextMenu(x, y, items) {
        const menu = document.getElementById("context-menu");
        menu.innerHTML = "";
        items.forEach((item) => {
          if (item === "sep") {
            const sep = document.createElement("div");
            sep.className = "ctx-sep";
            menu.appendChild(sep);
          } else {
            const el = document.createElement("div");
            el.className = "ctx-item";
            el.textContent = item.label;
            el.onclick = () => {
              menu.style.display = "none";
              item.action();
            };
            menu.appendChild(el);
          }
        });
        menu.style.display = "block";
        menu.style.left = Math.min(x, window.innerWidth - 200) + "px";
        menu.style.top = Math.min(y, window.innerHeight - 200) + "px";
      }

      // v0.5.7: scope-aware — the menu works for blocks of schemes inside
      // assembly frames too (targets, subgraphs and duplicate resolve in
      // the block's own scheme), plus assembly-specific items
      function showNodeContextMenu(x, y, node) {
        const w = ws();
        const scope = schemeScopeOfNodeObj(node);
        const data = scope ? scope.data : w;
        const isNote = node.shape === "note";
        const items = [
          { label: "✎ Редактировать", action: () => selectSingleNode(node.id, node) },
          { label: "🗑 Удалить", action: () => deleteNode(node.id, node) },
        ];
        if (!isNote) {
          items.push("sep");
          items.push({
            label: "🔗 Связать с...",
            action: () => {
              const targets = (data.nodes || []).filter((n) => n.id !== node.id && n.shape !== "note");
              showSelectionModal("Связать с", targets.map(n => ({ id: n.id, label: n.id + ": " + n.name })), (ids) => {
                ids.forEach(targetId => {
                  const tRef = (data.nodes || []).find((n) => n.id === targetId);
                  if (tRef) addEdge(node.id, targetId, node, tRef);
                });
              });
            },
          });
        }
        items.push("sep");

        if (node.subgraphId) {
          items.push({
            label: "⊟ Убрать из сабграфа",
            action: () => removeNodeFromSubgraph(node.id, node),
          });
        } else {
          const availSgs = data.subgraphs || [];
          if (availSgs.length > 0) {
            items.push({
              label: "⊞ Добавить в сабграф",
              action: () => {
                showSelectionModal("Выберите сабграф", availSgs.map(s => ({ id: s.id, label: s.id + ": " + s.name })), (ids) => {
                  ids.forEach(sgId => { if (getSubgraphById(sgId) || scope) addNodeToSubgraph(node.id, sgId, node); });
                });
              },
            });
          }
        }

        items.push("sep");
        items.push({
          label: "📎 Вложения...",
          action: () => {
            if (window.openAttachmentModal) {
              window.openAttachmentModal(node, null);
            }
          },
        });
        items.push("sep");
        items.push({
          label: "📋 Дублировать",
          action: () => {
            // v0.5.7: deep-enough clone (todos + attachments must not be
            // shared with the source block)
            const newNode = cloneBlockForCopy(node);
            newNode.id = scope && scope.frame
              ? nextScopedSchemeId(data, "n")
              : "n" + w.nextId++;
            newNode.name = node.name + " (копия)";
            newNode.x = node.x + 30;
            newNode.y = node.y + 30;
            newNode.subgraphId = null;
            // Remove deprecated fields if they exist
            delete newNode.w;
            delete newNode.h;
            delete newNode.textColor;
            delete newNode.highlightColors;
            data.nodes.push(newNode);
            if (scope && scope.frame) {
              scope.frame.unsaved = true;
              normalizeFrameGeometry(scope.frame);
            }
            markUnsaved();
            renderGraph();
            renderGantt();
            selectSingleNode(newNode.id, newNode);
          },
        });

        if (scope && scope.frame) {
          // assembly-specific extras for a block of an embedded scheme
          items.push("sep");
          items.push({
            label: "🔗 Копировать ссылку на блок",
            action: () => {
              const asmRef = getAssemblyRef();
              const url = buildBlockDeeplinkUrl(scope.frame.path, node.id, asmRef);
              navigator.clipboard.writeText(url).then(
                () => showToast("Ссылка на блок скопирована"),
                () => showToast("Не удалось скопировать ссылку"),
              );
            },
          });
          items.push({
            label: "✎ Открыть схему (редактировать файл)",
            action: () => openDetailFromFrame(scope.frame),
          });
        }

        showContextMenu(x, y, items);
      }

      // ============================================================
      // v0.5.4/v0.5.5: ASSEMBLY (*.gmemas) — a scheme-like file with
      // inserted scheme files ("frames"). v0.5.5 rework:
      //  - the assembly canvas also supports ROOT blocks exactly like
      //    a normal scheme (nodes/edges/subgraphs);
      //  - each frame keeps the FULL parsed content of its *.gmem /
      //    *.gmemas file (frame.data) and renders it exactly like the
      //    detail canvas; a frame can be collapsed into a single block;
      //  - frame header shows the unsaved star + save / save-as buttons
      //    and writes the *.gmem file itself;
      //  - nested assemblies (*.gmemas inside *.gmemas) are rendered
      //    recursively (matryoshka);
      //  - links connect SPECIFIC blocks (or root nodes) and are
      //    mirrored as mutual vplanner:// deeplink attachments;
      //  - dragging a block out of its frame "alienates" it: the block
      //    leaves the source file and its internal links become
      //    external links between the frames.
      // ============================================================
      const ASM_HDR = 26; // frame header height
      const ASM_PAD = 12; // padding inside frame
      const ASM_MIN_W = 240;

      let asmSelectedFrames = []; // frame ids
      // v0.5.7: asmSelectedBlock / asmLinkDrag / asmDragBlock removed —
      // blocks inside frames use the REAL scheme machinery now
      let asmDragFrame = null; // { id, lastX, lastY, moved }
      let asmAsmListenersBound = false;
      let deeplinkHighlight = null; // { id } - block flashed via vplanner://

      function asmBasename(p) {
        if (!p) return "";
        const parts = String(p).split(/[\\/]/);
        return parts[parts.length - 1] || "";
      }

      function asmClearSelection() {
        asmSelectedFrames = [];
        asmDragFrame = null;
      }

      function getFrameById(id) {
        const w = ws();
        return w && w.frames ? w.frames.find((f) => f.id === id) : null;
      }

      // ---------- v0.5.5: frame data model ----------
      // frame = { id, path, name, kind: "detail"|"assembly", x, y, w, h,
      //           readOnly, missing, collapsed, unsaved, data, _ox, _oy }
      // frame.data (detail)   = { nodes, edges, subgraphs }
      // frame.data (assembly) = { nodes, edges, subgraphs, frames, groups, links }
      function emptyFrameData() {
        // v0.5.13: layoutGroups — паттерновые привязки внутри схемы-фрейма
        return { nodes: [], edges: [], subgraphs: [], frames: [], groups: [], links: [], arguments: [], layoutGroups: [] };
      }

      // Bounds of a node in scheme coordinates (same rules as detail canvas)
      function asmNodeBounds(n) {
        if (n.shape === "note") {
          const nw = n.noteCollapsed ? NOTE_SPINE_W : (n.w || 160);
          const nh = n.noteCollapsed ? NOTE_SPINE_H : (n.h || 100);
          return { x: n.x, y: n.y, w: nw, h: nh, cx: n.x + nw / 2, cy: n.y + nh / 2 };
        }
        let hw = NODE_W / 2, hh = NODE_H / 2;
        if (n.shape === "cir") hw = hh = Math.max(NODE_W, NODE_H) / 2;
        return { x: n.x - hw, y: n.y - hh, w: hw * 2, h: hh * 2, cx: n.x, cy: n.y };
      }

      // Content bounds of a frame: union of nested frames and root nodes
      function frameContentBounds(fr) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        const consider = (x0, y0, x1, y1) => {
          if (x0 < minX) minX = x0;
          if (y0 < minY) minY = y0;
          if (x1 > maxX) maxX = x1;
          if (y1 > maxY) maxY = y1;
        };
        const d = fr.data;
        if (d && d.frames && d.frames.length) {
          d.frames.forEach((f) => {
            consider(f.x, f.y - ASM_HDR - 8, f.x + f.w, f.y + f.h);
          });
        }
        if (d && d.nodes && d.nodes.length) {
          d.nodes.forEach((n) => {
            const b = asmNodeBounds(n);
            consider(b.x, b.y, b.x + b.w, b.y + b.h);
          });
        }
        // v0.5.10: subgraph contours may protrude beyond the union of their
        // member nodes — an expanded subgraph adds a 30px pad plus a 25px
        // header on top, a collapsed one is a fixed 160x60 tile centered on
        // its first node. Without this the assembly frame could clip a
        // subgraph sticking out of the scheme.
        if (d && d.subgraphs && d.subgraphs.length) {
          d.subgraphs.forEach((sg) => {
            if (!sg.nodeIds || !sg.nodeIds.length) return;
            if (sg.collapsed) {
              const first = (d.nodes || []).find((x) => x.id === sg.nodeIds[0]);
              if (!first) return;
              // drawSchemeSubgraph: translate(first.x, first.y) + rect
              // (-80,-30 .. +80,+30) — same math regardless of node shape
              consider(first.x - 80, first.y - 30, first.x + 80, first.y + 30);
            } else {
              let sMinX = Infinity,
                sMinY = Infinity,
                sMaxX = -Infinity,
                sMaxY = -Infinity;
              sg.nodeIds.forEach((nid) => {
                const n = (d.nodes || []).find((x) => x.id === nid);
                if (!n) return;
                const b = asmNodeBounds(n);
                sMinX = Math.min(sMinX, b.x);
                sMinY = Math.min(sMinY, b.y);
                sMaxX = Math.max(sMaxX, b.x + b.w);
                sMaxY = Math.max(sMaxY, b.y + b.h);
              });
              if (sMinX === Infinity) return;
              // drawSchemeSubgraph: pad 30 on all sides + 25px label strip
              // above the member bounds
              consider(sMinX - 30, sMinY - 55, sMaxX + 30, sMaxY + 30);
            }
          });
        }
        if (minX === Infinity) {
          return { x: 0, y: 0, w: 200, h: 70 };
        }
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
      }

      // Compute frame geometry from content. The content offset (_ox/_oy)
      // is applied at render time, so the underlying file coordinates are
      // never mutated by the layout.
      function normalizeFrameGeometry(fr) {
        if (fr.collapsed) {
          fr._ox = 0;
          fr._oy = 0;
          fr.w = 200;
          fr.h = ASM_HDR + 44;
          return;
        }
        const b = frameContentBounds(fr);
        fr._ox = b.x;
        fr._oy = b.y;
        fr.w = Math.max(ASM_MIN_W, Math.round(b.w + 2 * ASM_PAD));
        fr.h = ASM_HDR + Math.round(b.h + 2 * ASM_PAD);
      }

      // Parse a scheme/assembly file content into frame.data
      function setFrameDataFromData(fr, data) {
        data = data || {};
        fr.kind = data.kind === "assembly" ? "assembly" : "detail";
        fr.collapsed = !!fr.collapsed && fr.kind === "assembly";
        const d = emptyFrameData();
        (Array.isArray(data.nodes) ? data.nodes : []).forEach((n) => {
          if (!n || (!n.id && !n.name)) return;
          d.nodes.push(normalizeNode({ ...n, id: n.id || undefined }));
        });
        let rawEdges = [];
        if (Array.isArray(data.connections)) rawEdges = data.connections;
        else if (Array.isArray(data.edges)) rawEdges = data.edges;
        d.edges = rawEdges.map((c, i) => {
          if (typeof c === "string") return connectionStringToEdge(c, i);
          return normalizeEdge({ ...c });
        });
        (Array.isArray(data.subgraphs) ? data.subgraphs : []).forEach((s) => {
          if (!s || !s.id) return;
          d.subgraphs.push(normalizeSubgraph({ ...s }));
        });
        // v0.5.11: свои аргументы файла схемы-фрейма сохраняются в данных фрейма
        d.arguments = normalizeWorkspaceArguments(data.arguments);
        // v0.5.13: группы раскладки внутри схемы-фрейма
        normalizeLayoutGroupsLocal(data);
        d.layoutGroups = Array.isArray(data.layoutGroups) ? data.layoutGroups : [];
        if (fr.kind === "assembly") {
          d.frames = (Array.isArray(data.frames) ? data.frames : []).map((f, i) => {
            const nf = {
              id: String(f.id || "f" + (i + 1)),
              path: String(f.path || ""),
              name: String(f.name || ""),
              kind: /\.gmemas$/i.test(String(f.path || "")) ? "assembly" : "detail",
              x: Number(f.x) || 0,
              y: Number(f.y) || 0,
              w: 0,
              h: 0,
              readOnly: false,
              missing: false,
              collapsed: !!f.collapsed,
              unsaved: false,
              data: null,
            };
            // Legacy v0.5.4 layout-only blocks
            if (f.blocks && f.blocks.length) {
              nf.data = emptyFrameData();
              f.blocks.forEach((b) => {
                if (!b) return;
                nf.data.nodes.push(normalizeNode({ id: b.id, name: b.name, x: Number(b.x) || 0, y: Number(b.y) || 0 }));
              });
            }
            normalizeFrameGeometry(nf);
            return nf;
          });
          d.groups = (Array.isArray(data.groups) ? data.groups : []).map((g, i) => ({
            id: String(g.id || "g" + (i + 1)),
            name: String(g.name || "Группа"),
            frameIds: (g.frameIds || []).map(String),
          }));
          d.links = (Array.isArray(data.links) ? data.links : []).map((l, i) => asmNormalizeLink({
            id: String((l && l.id) || "l" + (i + 1)),
            from: l && l.from ? { ...l.from } : {},
            to: l && l.to ? { ...l.to } : {},
            label: String((l && l.label) || ""),
          }));
        } else {
          d.frames = [];
          d.groups = [];
          d.links = [];
        }
        fr.data = d;
        normalizeFrameGeometry(fr);
      }

      function makeFrameFromData(path, data) {
        const fr = {
          id: "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          path: String(path || ""),
          name: asmBasename(path).replace(/\.(gmemas|gmem|json)$/i, ""),
          kind: "detail",
          x: 0,
          y: 0,
          w: 0,
          h: 0,
          readOnly: false,
          missing: false,
          collapsed: false,
          unsaved: false,
          data: null,
        };
        setFrameDataFromData(fr, data);
        return fr;
      }

      // Center a frame in the currently visible part of the canvas
      function asmCenterFrame(fr, centerPos) {
        const w = ws();
        const ga = document.getElementById("graph-area");
        const gt = w.graphTransform;
        if (centerPos && typeof centerPos.x === "number") {
          fr.x = Math.round(centerPos.x - fr.w / 2);
          fr.y = Math.round(centerPos.y - fr.h / 2);
          return;
        }
        if (!ga) {
          fr.x = 40 + w.frames.length * 30;
          fr.y = 40 + w.frames.length * 30;
          return;
        }
        const rect = ga.getBoundingClientRect();
        const cx = (rect.width / 2 - gt.x) / gt.scale;
        const cy = (rect.height / 2 - gt.y) / gt.scale;
        fr.x = Math.round(cx - fr.w / 2);
        fr.y = Math.round(cy - fr.h / 2);
      }

      // ==================== v0.5.8: unified link endpoints ====================
      // Cross-scheme links are rendered by the SAME edge primitive as normal
      // scheme connections (drawSchemeEdge). The primitive resolves endpoints
      // through ctx.getNode — for links each endpoint is a VIRTUAL node:
      //  - { node }         -> the assembly root block itself;
      //  - { frame, block } -> a copy of the frame block with ABSOLUTE
      //                        coordinates (frame origin + scheme coords);
      //  - { frame }        -> a virtual rectangle of the frame body
      //                        (carries _vpVirtualRect, see getNodeBounds).
      //
      // Absolute position of a scheme-local point of `fr` — fr may be nested
      // inside inserted assembly frames (matryoshka), so the parent frames'
      // content origins are accumulated along the ownership chain.
      function asmFrameContentAbs(fr, cx, cy) {
        const w = ws();
        let x = cx;
        let y = cy;
        const chain = [];
        const visit = (frames) => {
          for (const f of frames || []) {
            if (f === fr) return true;
            if (f.kind === "assembly" && f.data) {
              chain.push(f);
              if (visit(f.data.frames)) return true;
              chain.pop();
            }
          }
          return false;
        };
        visit(w.frames || []);
        for (const p of chain) {
          x += p.x + ASM_PAD - (p._ox || 0);
          y += p.y + ASM_HDR + ASM_PAD - (p._oy || 0);
        }
        x += fr.x + ASM_PAD - (fr._ox || 0);
        y += fr.y + ASM_HDR + ASM_PAD - (fr._oy || 0);
        return { x, y };
      }

      // Find a frame by id anywhere in the given assembly data (recursive —
      // covers frames of inserted assemblies)
      function asmFindFrameInData(data, frameId) {
        const visit = (frames) => {
          for (const fr of frames || []) {
            if (fr.id === frameId) return fr;
            if (fr.kind === "assembly" && fr.data) {
              const r = visit(fr.data.frames);
              if (r) return r;
            }
          }
          return null;
        };
        return visit(data && data.frames);
      }

      // Resolve a link endpoint into a node-like object for drawSchemeEdge.
      // ownerData — the assembly data owning the referenced frames
      // (the workspace root for top-level links, frame.data for nested).
      function asmLinkEndpointNode(ep, ownerData) {
        const data = ownerData || ws();
        if (!ep) return null;
        if (ep.node) {
          return (data.nodes || []).find((n) => n.id === ep.node) || null;
        }
        const fr = asmFindFrameInData(data, ep.frame);
        if (!fr) return null;
        if (ep.block) {
          let n =
            fr.data && fr.data.nodes
              ? fr.data.nodes.find((x) => x.id === ep.block)
              : null;
          if (!n) return null;
          // a block hidden in a collapsed subgraph: connect to the group
          // representative (same rule as normal scheme edges)
          if (n.subgraphId) {
            const sg = (fr.data.subgraphs || []).find((s) => s.id === n.subgraphId);
            if (sg && sg.collapsed) {
              const rep = (fr.data.nodes || []).find((x) => x.id === sg.nodeIds[0]);
              if (rep) n = rep;
            }
          }
          const abs = asmFrameContentAbs(fr, n.x, n.y);
          return Object.assign({}, n, { x: abs.x, y: abs.y });
        }
        // the frame as a whole (a link dropped on the frame body)
        const o = asmFrameContentAbs(fr, 0, 0);
        const cornerX = o.x - ASM_PAD + (fr._ox || 0);
        const cornerY = o.y - ASM_HDR - ASM_PAD + (fr._oy || 0);
        const collapsed = !!fr.collapsed;
        return {
          id: "fr-" + fr.id,
          name: fr.name,
          shape: "rect",
          x: cornerX + fr.w / 2,
          y: cornerY + (collapsed ? fr.h / 2 : ASM_HDR + (fr.h - ASM_HDR) / 2),
          _vpVirtualRect: {
            x: cornerX,
            y: collapsed ? cornerY : cornerY + ASM_HDR,
            w: fr.w,
            h: collapsed ? fr.h : fr.h - ASM_HDR,
          },
        };
      }

      // Does an assembly link endpoint reference this concrete block?
      // Resolved by the block's owning scope — duplicated ids between the
      // root and frame schemes stay unambiguous.
      function asmLinkEndpointTouches(ep, nodeObj) {
        if (!ep) return false;
        const scope = schemeScopeOfNodeObj(nodeObj);
        if (!scope) return false;
        if (scope.frame) return !!ep.frame && ep.frame === scope.frame.id && ep.block === nodeObj.id;
        return !!ep.node && ep.node === nodeObj.id;
      }

      // v0.5.8: normalize a cross-scheme link loaded from / written to a
      // .gmemas file. arrowEnd defaults to "arrow" (same as normal edges),
      // freeze/notePos are optional flags like on scheme connections.
      function asmNormalizeLink(l) {
        if (!l || typeof l !== "object") return l;
        if (l.arrowStart === undefined) l.arrowStart = "none";
        if (l.arrowEnd === undefined) l.arrowEnd = "arrow";
        l.freeze = l.freeze === true;
        if (
          l.notePos &&
          typeof l.notePos === "object" &&
          Number.isFinite(Number(l.notePos.t)) &&
          Number.isFinite(Number(l.notePos.dx)) &&
          Number.isFinite(Number(l.notePos.dy))
        ) {
          l.notePos = {
            t: Math.min(1, Math.max(0, Number(l.notePos.t))),
            dx: Number(l.notePos.dx),
            dy: Number(l.notePos.dy),
          };
        } else {
          delete l.notePos;
        }
        return l;
      }

      // Remove assembly links that referenced a just-deleted block
      // (frameId === null — a root block; otherwise a block of that frame)
      function asmPurgeLinksForBlock(blockId, frameId) {
        const w = ws();
        if (!w || w.kind !== "assembly" || !w.links) return;
        const hit = (ep) =>
          frameId == null
            ? ep && ep.node === blockId
            : ep && ep.frame === frameId && ep.block === blockId;
        w.links = w.links.filter((l) => !hit(l.from) && !hit(l.to));
      }

      // ---------- v0.5.8: cross-scheme links drawn by the EDGE ENGINE ----------
      // Assembly links (between blocks of different schemes / between the
      // root and schemes) are rendered by the very same drawSchemeEdge
      // primitive as normal scheme connections: arrows, the (positionable)
      // pencil note, the snowflake freeze button, hover reveal, selection
      // and the edge properties panel. No second simplified line renderer.
      function drawAsmLinks(ctx, links, edgesLayer, controlsLayer, ownerData) {
        const data = ownerData || ws();
        (links || []).forEach((l) => {
          if (!l || !l.from || !l.to) return;
          // validate endpoints (the same guards the old line renderer had)
          if (l.from.node && !(data.nodes || []).some((n) => n.id === l.from.node)) return;
          if (l.to.node && !(data.nodes || []).some((n) => n.id === l.to.node)) return;
          if (l.from.frame && !asmFindFrameInData(data, l.from.frame)) return;
          if (l.to.frame && !asmFindFrameInData(data, l.to.frame)) return;
          if (l.from.frame && l.from.block) {
            const f = asmFindFrameInData(data, l.from.frame);
            if (!f || !f.data || !(f.data.nodes || []).some((n) => n.id === l.from.block)) return;
          }
          if (l.to.frame && l.to.block) {
            const f = asmFindFrameInData(data, l.to.frame);
            if (!f || !f.data || !(f.data.nodes || []).some((n) => n.id === l.to.block)) return;
          }
          asmNormalizeLink(l);
          const nA = asmLinkEndpointNode(l.from, data);
          const nB = asmLinkEndpointNode(l.to, data);
          if (!nA || !nB) return;
          const isTop = data === ws();
          const linkCtx = Object.assign({}, ctx, {
            // endpoints resolve through the link's own endpoint objects
            getNode: (ref) => (ref === l.from ? nA : ref === l.to ? nB : null),
            getSubgraph: () => null,
            // v0.5.8: virtual link endpoints live in ABSOLUTE canvas
            // coordinates (even for links of nested assemblies), so the
            // pointer conversion must be absolute as well — a frame-relative
            // ctx.clientToGraph would corrupt note dragging
            clientToGraph: (ev) => getGraphPos(ev),
            // link ids never collide with edge ids ("l…" vs "e…")
            isEdgeSelected: (id) => selectedEdge === id,
            // selection refs keep the LINK object (identity-resolvable)
            edgeHitClick: (edge, e) => {
              if (isTop) asmSelectedFrames = [];
              selectEdge(edge.id, edge);
            },
            edgeHitContext: (edge, e) => {
              showContextMenu(e.clientX, e.clientY, [
                {
                  label: "🗑 Удалить связь" + (isTop ? " (и взаимные диплинки в файлах)" : ""),
                  action: () => asmDeleteLink(edge.id),
                },
              ]);
            },
            edgeLabelClick: (edge, e) => {
              if (isTop) asmSelectedFrames = [];
              selectEdge(edge.id, edge);
              const input = document.getElementById("edge-label-input");
              setTimeout(() => input && input.focus(), 50);
            },
            edgeLabelDblClick: (edge, e) => startInlineEditEdge(edge.id, edge),
          });
          drawSchemeEdge(linkCtx, l, edgesLayer, controlsLayer);
        });
      }

      // ---------- vplanner:// deeplink helpers ----------
      function buildBlockDeeplinkUrl(filePath, blockId, asmRef) {
        let url =
          "vplanner://open?file=" +
          encodeURIComponent(filePath) +
          "&block=" +
          encodeURIComponent(blockId);
        if (asmRef) url += "&asm=" + encodeURIComponent(asmRef);
        return url;
      }

      function getAssemblyRef() {
        const w = ws();
        const paths = window.vpWorkspacePaths || {};
        return paths[w.wsId] || w.name || "assembly";
      }

      // Write (or remove) a mutual deeplink attachment into a *.gmem file.
      // v0.5.5: also patches the in-memory frame data so a later
      // "save frame" does not lose the attachment.
      async function addOrRemoveAttachmentInFile(
        filePath,
        blockId,
        url,
        name,
        comment,
        remove,
      ) {
        const native = window.vpNative;
        if (!native || !filePath || !blockId) return false;
        const wr = await native.checkWritable(filePath);
        if (!wr || !wr.writable) {
          showToast(
            "⚠ Файл только для чтения — взаимная ссылка не записана: " +
              asmBasename(filePath),
            4500,
          );
          return false;
        }
        const res = await native.readTextFile(filePath);
        if (!res.ok) return false;
        let data;
        let vectorsDb = null;
        try {
          // v0.6.0b: файл может быть zip-архивом сохранения
          if (res.isZip && res.encoding === "base64" && window.VPFileFormat) {
            const bundle = await window.VPFileFormat.parseBundleBase64(res.content);
            data = bundle.scheme;
            vectorsDb = bundle.vectorsDb;
          } else {
            data = JSON.parse(res.content);
          }
        } catch (e) {
          return false;
        }
        const node = (data.nodes || []).find((n) => n && n.id === blockId);
        if (!node) return false;
        if (!Array.isArray(node.attachments)) node.attachments = [];
        if (remove) {
          const before = node.attachments.length;
          node.attachments = node.attachments.filter((a) => a.path !== url);
          if (node.attachments.length === before) return true;
        } else {
          if (node.attachments.some((a) => a.path === url)) return true;
          node.attachments.push({ name: name, path: url, comment: comment || "" });
        }
        // v0.6.0b: пишем обратно в том же формате (zip-архив с vectors.db)
        const write = await vpWriteSchemeFileData(filePath, data, vectorsDb);
        if (!write.ok) {
          showToast("Не удалось записать взаимную ссылку в " + asmBasename(filePath), 4000);
        }
        // Patch the in-memory frame data of the active workspace
        const w = ws();
        if (w && w.kind === "assembly" && w.frames) {
          const norm = (p) => String(p || "").toLowerCase();
          const fr = w.frames.find((f) => norm(f.path) === norm(filePath));
          if (fr && fr.data && fr.data.nodes) {
            const mem = fr.data.nodes.find((n) => n.id === blockId);
            if (mem) {
              if (!Array.isArray(mem.attachments)) mem.attachments = [];
              if (remove) {
                mem.attachments = mem.attachments.filter((a) => a.path !== url);
              } else if (!mem.attachments.some((a) => a.path === url)) {
                mem.attachments.push({ name: name, path: url, comment: comment || "" });
              }
            }
          }
        }
        return !!write.ok;
      }

      // Human-readable description of a link endpoint (for attachment names)
      function asmEndpointLabel(ep) {
        if (!ep) return "?";
        if (ep.node) {
          const w = ws();
          const n = (w.nodes || []).find((x) => x.id === ep.node);
          return n ? (n.name || ep.node) : ep.node;
        }
        const fr = getFrameById(ep.frame);
        if (!fr) return ep.frame || "?";
        if (ep.block) {
          const n = fr.data && fr.data.nodes ? fr.data.nodes.find((x) => x.id === ep.block) : null;
          return (n && n.name) || ep.block;
        }
        return fr.name || ep.frame;
      }

      // Mirror a cross-scheme link as mutual deeplink attachments
      // into both *.gmem files (or clean them up when the link is removed).
      // v0.5.5: endpoints may also be assembly root nodes ({ node }) —
      // such sides are mirrored against the assembly file itself.
      async function syncCrossLinkAttachments(link, remove) {
        const w = ws();
        if (!w || w.kind !== "assembly") return;
        const native = window.vpNative;
        if (!native) return;
        const asmRef = getAssemblyRef();
        const asmPath = (window.vpWorkspacePaths || {})[w.wsId] || "";
        const asmName = w.name;

        async function syncSide(epSelf, epOther) {
          // Writes the deeplink to epOther into the file of epSelf.
          if (!epSelf || !epOther) return;
          // Resolve the target reference (file + block) of epOther
          let otherPath = null;
          let otherBlock = null;
          let otherLabel = "";
          if (epOther.node) {
            if (!asmPath) return;
            otherPath = asmPath;
            otherBlock = epOther.node;
            otherLabel = asmEndpointLabel(epOther) + " (корень " + asmName + ")";
          } else {
            const fr = getFrameById(epOther.frame);
            if (!fr || !fr.path || !epOther.block) return;
            otherPath = fr.path;
            otherBlock = epOther.block;
            otherLabel = asmEndpointLabel(epOther) + " (" + asmBasename(fr.path) + ")";
          }
          // Resolve the self side
          if (epSelf.node) {
            // Self side is an assembly root node: patch in-memory only
            const n = (w.nodes || []).find((x) => x.id === epSelf.node);
            if (!n) return;
            const url = buildBlockDeeplinkUrl(otherPath, otherBlock, asmRef);
            if (!Array.isArray(n.attachments)) n.attachments = [];
            if (remove) {
              n.attachments = n.attachments.filter((a) => a.path !== url);
            } else if (!n.attachments.some((a) => a.path === url)) {
              n.attachments.push({
                name: (asmName ? asmName + ": " : "") + otherLabel,
                path: url,
                comment: 'Связь из сборки "' + asmName + '"',
              });
            }
            return;
          }
          const frSelf = getFrameById(epSelf.frame);
          if (!frSelf || !frSelf.path || !epSelf.block) return;
          const url = buildBlockDeeplinkUrl(otherPath, otherBlock, asmRef);
          await addOrRemoveAttachmentInFile(
            frSelf.path,
            epSelf.block,
            url,
            (asmName ? asmName + ": " : "") + otherLabel,
            'Связь из сборки "' + asmName + '" с "' + otherLabel + '"',
            remove,
          );
        }

        await syncSide(link.from, link.to);
        await syncSide(link.to, link.from);
      }

      // Are both endpoints distinct blocks in files (file mirroring possible)?
      function asmLinkMirrorable(ep) {
        if (!ep) return false;
        if (ep.node) return !!((window.vpWorkspacePaths || {})[ws().wsId]);
        const fr = getFrameById(ep.frame);
        return !!(fr && fr.path && ep.block);
      }

      // ---------- link management ----------
      function asmEndpointsEqual(a, b) {
        if (!a || !b) return false;
        if (a.node || b.node) return a.node === b.node && !a.frame && !b.frame;
        return a.frame === b.frame && (a.block || null) === (b.block || null);
      }

      function asmCreateLink(from, to) {
        const w = ws();
        if (!w || w.kind !== "assembly") return;
        if (!from || !to) return;
        // Root node <-> root node: a normal internal connection
        if (from.node && to.node) {
          if (from.node === to.node) return;
          addEdge(from.node, to.node);
          return;
        }
        if (from.frame && to.frame && from.frame === to.frame) {
          showToast("Связь между блоками одной схемы задаётся внутри самой схемы (*.gmem)");
          return;
        }
        if (!from.node && !from.frame) return;
        if (!to.node && !to.frame) return;
        const dup = w.links.find(
          (l) =>
            (asmEndpointsEqual(l.from, from) && asmEndpointsEqual(l.to, to)) ||
            (asmEndpointsEqual(l.from, to) && asmEndpointsEqual(l.to, from)),
        );
        if (dup) {
          showToast("Такая связь уже есть");
          return;
        }
        const link = asmNormalizeLink({
          id: "l" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          from: from.node ? { node: from.node } : { frame: from.frame, block: from.block },
          to: to.node ? { node: to.node } : { frame: to.frame, block: to.block },
          label: "",
        });
        w.links.push(link);
        markUnsaved();
        renderGraph();
        updatePanel();
        if (asmLinkMirrorable(link.from) && asmLinkMirrorable(link.to)) {
          syncCrossLinkAttachments(link, false);
        }
      }

      function asmDeleteLink(linkId) {
        const w = ws();
        if (!w) return;
        const idx = w.links.findIndex((l) => l.id === linkId);
        if (idx < 0) return;
        const link = w.links[idx];
        w.links.splice(idx, 1);
        markUnsaved();
        renderGraph();
        syncCrossLinkAttachments(link, true);
      }

      // ---------- frame management ----------
      // Read + parse one frame file from disk (no unsaved-data clobbering:
      // frames with in-memory changes are only re-checked for writability)
      async function reloadFrameFromDisk(frame, r) {
        // v0.6.0b: файл может быть zip-архивом сохранения (scheme.json + vectors.db)
        let data;
        let vectorsDb = null;
        try {
          if (r.isZip && r.encoding === "base64" && window.VPFileFormat) {
            const bundle = await window.VPFileFormat.parseBundleBase64(r.content);
            data = bundle.scheme;
            vectorsDb = bundle.vectorsDb;
          } else {
            data = JSON.parse(r.content);
          }
        } catch (e) {
          showToast("Ошибка файла в " + asmBasename(frame.path), 4000);
          return false;
        }
        frame.missing = false;
        frame.name = asmBasename(r.name || frame.path).replace(/\.(gmemas|gmem|json)$/i, "");
        if (!frame.unsaved) {
          setFrameDataFromData(frame, data);
          if (vectorsDb && window.VPFileFormat && frame.data) {
            window.VPFileFormat.attachVectorsToWorkspace(frame.data, vectorsDb);
          }
        } else {
          // keep in-memory (unsaved) content, only refresh the kind
          frame.kind = data.kind === "assembly" ? "assembly" : "detail";
          normalizeFrameGeometry(frame);
        }
        const wr = await window.vpNative.checkWritable(frame.path);
        frame.readOnly = !(wr && wr.writable);
        // Drop assembly links that point to blocks that no longer exist
        const w = ws();
        if (frame.data && frame.data.nodes) {
          const ids = frame.data.nodes.map((b) => b.id);
          w.links = w.links.filter(
            (l) =>
              (l.from.frame !== frame.id || ids.includes(l.from.block)) &&
              (l.to.frame !== frame.id || ids.includes(l.to.block)),
          );
        }
        return true;
      }

      async function refreshSingleFrame(frame) {
        const native = window.vpNative;
        if (!native || !frame || !frame.path) return;
        const r = await native.readTextFile(frame.path);
        if (!r.ok) {
          frame.missing = true;
          showToast("Не удалось прочитать файл: " + frame.path, 4000);
          renderGraph();
          return;
        }
        if (frame.unsaved && typeof window.vpCloseWarning === "function") {
          const ok = await window.vpCloseWarning({
            title: "Обновить из файла?",
            text: 'Схема "' + frame.name + '" имеет несохранённые изменения.\nОбновление из файла их отбросит. Продолжить?',
            confirmText: "Обновить",
          });
          if (!ok) return;
        }
        frame.unsaved = false;
        const okRead = await reloadFrameFromDisk(frame, r);
        if (!okRead) return;
        markUnsaved();
        renderGraph();
        updatePanel();
      }

      async function refreshAssemblyFrames() {
        const w = ws();
        if (!w || w.kind !== "assembly" || !window.vpNative) return;
        for (const f of w.frames) {
          if (!f.path) continue;
          const r = await window.vpNative.readTextFile(f.path);
          if (!r.ok) {
            f.missing = true;
            continue;
          }
          if (!f.unsaved) {
            let ok = false;
            try {
              ok = await reloadFrameFromDisk(f, r);
            } catch (e) {
              ok = false;
            }
            if (!ok) {
              f.missing = true;
              continue;
            }
          }
        }
        renderGraph();
        updatePanel();
        renderAsmTree();
      }

      async function openDetailFromFrame(frame) {
        if (!frame) return;
        if (frame.unsaved) {
          showToast("Схема имеет несохранённые изменения — сохраните её (💾 на рамке)", 4500);
          return;
        }
        if (frame.missing) {
          showToast("Файл не найден: " + frame.path, 4000);
          return;
        }
        const paths = window.vpWorkspacePaths || {};
        const norm = (p) => String(p || "").toLowerCase();
        const idx = state.workspaces.findIndex(
          (w2) => norm(paths[w2.wsId]) === norm(frame.path) && w2.kind !== "assembly",
        );
        if (idx >= 0) {
          const tw = state.workspaces[idx];
          // v0.5.9: a stale tab (file re-saved from an assembly) is rebuilt
          // before switching to it
          if (tw && tw.staleFromDisk && !tw.unsaved) {
            rebuildWorkspaceTabFromDisk(tw);
          }
          switchWorkspace(idx);
          return;
        }
        const native = window.vpNative;
        if (!native) return;
        const r = await native.readTextFile(frame.path);
        if (!r.ok) {
          showToast("Не удалось открыть: " + (r.error || frame.path), 4000);
          return;
        }
        if (typeof window.openWorkspaceFile === "function") {
          await window.openWorkspaceFile(frame.path, r.name, r.content);
        }
      }

      function removeFrameFromAssembly(frame) {
        const w = ws();
        if (!w) return;
        // discard unsaved in-memory changes of the removed frame
        frame.unsaved = false;
        w.links = w.links.filter((l) => l.from.frame !== frame.id && l.to.frame !== frame.id);
        w.groups.forEach((g) => {
          g.frameIds = g.frameIds.filter((id) => id !== frame.id);
        });
        w.groups = w.groups.filter((g) => g.frameIds.length > 0);
        w.frames = w.frames.filter((f) => f.id !== frame.id);
        asmSelectedFrames = asmSelectedFrames.filter((id) => id !== frame.id);
        markUnsaved();
        renderGraph();
        updatePanel();
        if (typeof renderAsmTree === "function") renderAsmTree();
      }

      // ---------- groups (next nesting level) ----------
      function asmGetGroupFor(frameId) {
        const w = ws();
        return w && w.groups ? w.groups.find((g) => g.frameIds.includes(frameId)) : null;
      }

      function asmCreateGroup(frameIds) {
        const w = ws();
        if (!w || frameIds.length < 2) return;
        const g = {
          id: "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
          name: "Группа " + (w.groups.length + 1),
          frameIds: frameIds.slice(),
        };
        w.groups.push(g);
        markUnsaved();
        renderGraph();
      }

      function asmRenameGroup(g, newName) {
        const w = ws();
        if (!w || !g) return;
        g.name = String(newName || "").trim() || g.name;
        markUnsaved();
        renderGraph();
      }

      function asmDeleteGroup(g) {
        const w = ws();
        if (!w) return;
        w.groups = w.groups.filter((x) => x.id !== g.id);
        markUnsaved();
        renderGraph();
      }

      function asmPromptRename(g, clientX, clientY) {
        const input = document.createElement("input");
        input.value = g.name;
        input.style.cssText =
          "position:fixed;z-index:2147483600;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--accent);font-size:12px;padding:3px 6px;border-radius:3px;outline:none;";
        input.style.left = Math.min(clientX, window.innerWidth - 220) + "px";
        input.style.top = Math.min(clientY, window.innerHeight - 40) + "px";
        input.style.width = "200px";
        const finish = (apply) => {
          if (apply) asmRenameGroup(g, input.value);
          input.remove();
        };
        input.onblur = () => finish(true);
        input.onkeydown = (ev) => {
          if (ev.key === "Enter") finish(true);
          else if (ev.key === "Escape") finish(false);
          ev.stopPropagation();
        };
        document.body.appendChild(input);
        input.focus();
        input.select();
      }

      // ---------- toolbar ----------
      function updateToolbarMode() {
        const w = ws();
        const isAsm = !!(w && w.kind === "assembly");
        const area = document.getElementById("add-node-area");
        if (area) area.classList.toggle("assembly-mode", isAsm);
        const btn = document.getElementById("asm-add-btn");
        if (btn) btn.style.display = isAsm ? "block" : "none";
        // v0.5.5: ASCII tree panel (nested *.gmem / *.gmemas)
        const tree = document.getElementById("asm-tree-panel");
        if (tree) tree.classList.toggle("active", isAsm);
        if (isAsm && typeof renderAsmTree === "function") renderAsmTree();
        // v0.6.5: состояние кнопки «Обновить» (активна, если есть группы)
        if (typeof updateRecalcGroupsBtn === "function") updateRecalcGroupsBtn();
      }

      // Insert a *.gmem / *.gmemas file (picked from disk) as a frame
      window.addGmemToAssembly = async function () {
        const w = ws();
        if (!w || w.kind !== "assembly") return;
        const native = window.vpNative;
        if (!native || typeof native.pickFile !== "function") return;
        const res = await native.pickFile({ title: "Выберите файл схемы или сборки (*.gmem, *.gmemas)" });
        if (!res || !res.ok || !res.path) return;
        if (!/\.(gmemas|gmem)$/i.test(res.path)) {
          showToast("Выберите файл схемы или сборки (*.gmem, *.gmemas)");
          return;
        }
        // Guard: do not insert an assembly into itself
        const norm = (p) => String(p || "").toLowerCase();
        const selfPath = (window.vpWorkspacePaths || {})[w.wsId];
        if (selfPath && norm(selfPath) === norm(res.path)) {
          showToast("Нельзя вставить сборку в саму себя");
          return;
        }
        const r = await native.readTextFile(res.path);
        if (!r.ok) {
          showToast("Не удалось прочитать файл: " + (r.error || ""), 4000);
          return;
        }
        let data;
        let vectorsDb = null;
        try {
          // v0.6.0b: zip-архив сохранения
          if (r.isZip && r.encoding === "base64" && window.VPFileFormat) {
            const bundle = await window.VPFileFormat.parseBundleBase64(r.content);
            data = bundle.scheme;
            vectorsDb = bundle.vectorsDb;
          } else {
            data = JSON.parse(r.content);
          }
        } catch (e) {
          showToast("Ошибка файла: " + e.message, 4000);
          return;
        }
        const fr = makeFrameFromData(res.path, data);
        if (vectorsDb && window.VPFileFormat && fr.data) {
          window.VPFileFormat.attachVectorsToWorkspace(fr.data, vectorsDb);
        }
        const wr = await native.checkWritable(res.path);
        fr.readOnly = !(wr && wr.writable);
        asmCenterFrame(fr);
        w.frames.push(fr);
        markUnsaved();
        renderGraph();
        updatePanel();
        showToast((fr.kind === "assembly" ? "Сборка" : "Схема") + " добавлена в сборку: " + fr.name);
      };

      // v0.5.5: insert parsed file data as a frame into an assembly.
      // Used by the drop-zone modal (drag *.json / *.gmem / *.gmemas onto
      // the canvas) and by the tab context menu.
      // asmIdx == null -> insert into the CURRENT assembly
      // asmIdx == "new" -> create a new assembly and insert there
      window.vpInsertDataIntoAssembly = async function (asmIdx, filePath, data, centerPos) {
        const native = window.vpNative;
        let asm = null;
        if (asmIdx === "new") {
          asm = window.vpCreateAssembly();
        } else if (typeof asmIdx === "number") {
          asm = state.workspaces[asmIdx];
        } else {
          asm = ws();
        }
        if (!asm || asm.kind !== "assembly") {
          showToast("Сначала откройте или создайте сборку (*.gmemas)", 4500);
          return null;
        }
        const norm = (p) => String(p || "").toLowerCase();
        const selfPath = (window.vpWorkspacePaths || {})[asm.wsId];
        if (filePath && selfPath && norm(selfPath) === norm(filePath)) {
          showToast("Нельзя вставить сборку в саму себя");
          return null;
        }
        if (asmIdx === "new") {
          state.activeWsIndex = state.workspaces.length - 1;
        } else if (asm !== ws()) {
          const idx = state.workspaces.indexOf(asm);
          if (idx >= 0) state.activeWsIndex = idx;
        }
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedSubgraph = null;
        asmClearSelection();
        const fr = makeFrameFromData(filePath || "", data);
        if (filePath && native && typeof native.checkWritable === "function") {
          const wr = await native.checkWritable(filePath);
          fr.readOnly = !(wr && wr.writable);
        }
        asmCenterFrame(fr, centerPos);
        asm.frames.push(fr);
        asm.unsaved = true;
        renderTabs();
        renderGraph();
        renderGantt();
        updatePanel();
        saveState();
        showToast((fr.kind === "assembly" ? "Сборка" : "Схема") + " вставлена в сборку: " + fr.name);
        return fr;
      };

      // Insert an open tab (a detail scheme or another assembly) into an
      // assembly. asmIdx == null -> create a new assembly and insert there.
      async function insertDetailTabIntoAssembly(detailIdx, asmIdx) {
        const detail = state.workspaces[detailIdx];
        if (!detail) return;
        const paths = window.vpWorkspacePaths || {};
        const dpath = paths[detail.wsId];
        if (!dpath) {
          showToast("Сначала сохраните схему в файл (*.gmem), затем вставляйте её в сборку", 4500);
          return;
        }
        const native = window.vpNative;
        if (!native) return;
        // Unsaved changes - save into the known file first
        if (detail.unsaved) {
          const prevIdx = state.activeWsIndex;
          state.activeWsIndex = detailIdx;
          renderTabs();
          renderGraph();
          updatePanel();
          if (typeof window.saveWorkspaceToDisk === "function") {
            await window.saveWorkspaceToDisk(false);
          }
          state.activeWsIndex = prevIdx === detailIdx ? detailIdx : prevIdx;
          if (detail.unsaved) return; // user cancelled / error - abort
        }
        const r = await native.readTextFile(dpath);
        if (!r.ok) {
          showToast("Не удалось прочитать файл: " + dpath, 4000);
          return;
        }
        let data;
        try {
          // v0.6.0b: zip-архив сохранения
          if (r.isZip && r.encoding === "base64" && window.VPFileFormat) {
            const bundle = await window.VPFileFormat.parseBundleBase64(r.content);
            data = bundle.scheme;
          } else {
            data = JSON.parse(r.content);
          }
        } catch (e) {
          showToast("Ошибка файла: " + e.message, 4000);
          return;
        }
        let targetIdx = asmIdx;
        if (targetIdx == null) targetIdx = "new";
        await window.vpInsertDataIntoAssembly(targetIdx, dpath, data, null);
      }

      // ---------- tab context menu ----------
      function showTabContextMenu(x, y, idx) {
        const w = state.workspaces[idx];
        if (!w) return;
        const items = [];
        if (w.kind === "assembly") {
          items.push({
            label: "➕ Добавить схему/сборку (*.gmem, *.gmemas)...",
            action: () => window.addGmemToAssembly(),
          });
          showContextMenu(x, y, items);
          return;
        }
        items.push({
          label: "▣ Вставить в новую сборку",
          title: "Создать сборку (*.gmemas) и вставить в её центр",
          action: () => insertDetailTabIntoAssembly(idx, null),
        });
        const assemblies = state.workspaces
          .map((w2, i2) => ({ w: w2, i: i2 }))
          .filter((o) => o.w.kind === "assembly" && o.i !== idx);
        if (assemblies.length > 0) {
          items.push("sep");
          assemblies.forEach((o) => {
            items.push({
              label: "▣ Вставить в сборку «" + o.w.name + "»",
              action: () => insertDetailTabIntoAssembly(idx, o.i),
            });
          });
        }
        showContextMenu(x, y, items);
      }

      // ---------- assembly canvas rendering ----------
      const NS_ASM = "http://www.w3.org/2000/svg";
      function asmEl(tag, attrs) {
        const e = document.createElementNS(NS_ASM, tag);
        for (const k in attrs) e.setAttribute(k, attrs[k]);
        return e;
      }

      // Which top-level frame contains the absolute graph point?
      function asmFrameAt(x, y) {
        const w = ws();
        for (let i = (w.frames || []).length - 1; i >= 0; i--) {
          const f = w.frames[i];
          if (x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h) return f;
        }
        return null;
      }

      // Absolute graph point <-> frame content coordinates
      function asmContentPoint(fr, gx, gy) {
        return {
          x: gx - fr.x - ASM_PAD + (fr._ox || 0),
          y: gy - fr.y - ASM_HDR - ASM_PAD + (fr._oy || 0),
        };
      }
      function asmAbsolutePoint(fr, cx, cy) {
        return {
          x: fr.x + ASM_PAD - (fr._ox || 0) + cx,
          y: fr.y + ASM_HDR + ASM_PAD - (fr._oy || 0) + cy,
        };
      }

      // Lazily load the content of a nested frame from disk
      const asmLoadingFrames = new Set();
      function ensureFrameData(fr) {
        if (fr.data || !fr.path || !window.vpNative || asmLoadingFrames.has(fr)) return;
        asmLoadingFrames.add(fr);
        window.vpNative
          .readTextFile(fr.path)
          .then(async (r) => {
            if (r.ok) {
              try {
                // v0.6.0b: zip-архив сохранения (scheme.json + vectors.db)
                let data = null;
                let vectorsDb = null;
                if (r.isZip && r.encoding === "base64" && window.VPFileFormat) {
                  const bundle = await window.VPFileFormat.parseBundleBase64(r.content);
                  data = bundle.scheme;
                  vectorsDb = bundle.vectorsDb;
                } else {
                  data = JSON.parse(r.content);
                }
                fr.missing = false;
                setFrameDataFromData(fr, data);
                if (vectorsDb && window.VPFileFormat && fr.data) {
                  window.VPFileFormat.attachVectorsToWorkspace(fr.data, vectorsDb);
                }
                const w = ws();
                if (w && w.kind === "assembly") {
                  w.frames.forEach((f) => normalizeFrameGeometry(f));
                }
                renderGraph();
                if (typeof renderAsmTree === "function") renderAsmTree();
              } catch (e) {
                fr.missing = true;
              }
            } else {
              fr.missing = true;
            }
          })
          .catch(() => {
            fr.missing = true;
          })
          .finally(() => {
            asmLoadingFrames.delete(fr);
          });
      }

      function asmToggleFrameCollapse(fr) {
        fr.collapsed = !fr.collapsed;
        normalizeFrameGeometry(fr);
        markUnsaved();
        renderGraph();
        updatePanel();
        if (typeof renderAsmTree === "function") renderAsmTree();
      }

      // ---------- frame save (writes the *.gmem / *.gmemas file itself) ----------
      function serializeSchemeData(nodes, edges, subgraphs, name, wsArguments, layoutGroups) {
        const exportNodes = (nodes || []).map((n) => {
          const obj = { id: n.id, name: n.name, shape: n.shape, x: Math.round(n.x), y: Math.round(n.y) };
          if (n.fill) obj.fill = n.fill;
          if (n.note) obj.note = n.note;
          if (n.todos && n.todos.length > 0) {
            obj.todos = n.todos.map((t) => {
              const to = { text: t.text, done: t.done };
              if (t.priority) to.priority = true;
              if (t.todoTimed) { to.todoTimed = true; to.todoStart = t.todoStart; to.todoDuration = t.todoDuration; }
              return to;
            });
          }
          if (n.ganttStart !== 0) obj.ganttStart = n.ganttStart;
          if (n.ganttDuration !== 3) obj.ganttDuration = n.ganttDuration;
          if (n.inGantt === false) obj.inGantt = false;
          if (n.kanbanColumn) obj.kanbanColumn = n.kanbanColumn;
          if (n.kanbanExpanded) obj.kanbanExpanded = true;
          if (n.trackOverdue) obj.trackOverdue = true;
          if (n.noteCollapsed) obj.noteCollapsed = true;
          if (n.shape === "note" && n.w) obj.w = n.w;
          if (n.shape === "note" && n.h) obj.h = n.h;
          if (n.attachments && n.attachments.length > 0) {
            obj.attachments = n.attachments.map((a) => ({ name: a.name, path: a.path, comment: a.comment || "" }));
          }
          // v0.5.11: значения аргументов блока (не пустые)
          if (n.args && Object.keys(n.args).length > 0) obj.args = n.args;
          // v0.6.0b: состояние согласования действий нейросети
          if (n.coordination) obj.coordination = n.coordination;
          return obj;
        });
        const exportConnections = (edges || []).map((e) => {
          // v0.5.7: object form for frozen links AND links with a positioned
          // note (notePos) — the parser treats all options as optional.
          if (e.freeze || e.notePos) {
            const obj = { from: e.from, to: e.to };
            if (e.freeze) obj.freeze = true;
            if (e.label) obj.label = e.label;
            if (e.notePos) obj.notePos = e.notePos;
            if (e.arrowStart === "arrow") obj.arrowStart = "arrow";
            if (e.arrowEnd !== "arrow") obj.arrowEnd = e.arrowEnd;
            return obj;
          }
          let conn;
          if (e.arrowStart === "arrow" && e.arrowEnd === "arrow") conn = e.from + "<->" + e.to;
          else if (e.arrowStart === "arrow") conn = e.from + "<-" + e.to;
          else if (e.arrowEnd !== "arrow") conn = e.from + "-" + e.to;
          else conn = e.from + " " + e.to;
          if (e.label) conn += ":" + e.label;
          return conn;
        });
        const exportSubgraphs = (subgraphs || []).map((s) => {
          const obj = { id: s.id, name: s.name, nodeIds: s.nodeIds };
          if (s.collapsed) obj.collapsed = true;
          if (s.fill) obj.fill = s.fill;
          if (s.ganttColor) obj.ganttColor = s.ganttColor;
          return obj;
        });
        return {
          name: name,
          nodes: exportNodes,
          connections: exportConnections,
          subgraphs: exportSubgraphs.length > 0 ? exportSubgraphs : undefined,
          // v0.5.11: определения аргументов схемы (отдельная область сохранения)
          arguments: wsArguments && wsArguments.length > 0 ? wsArguments : undefined,
          // v0.5.13: паттерновые группы раскладки (метаданные привязок)
          layoutGroups: layoutGroups && layoutGroups.length > 0 ? layoutGroups : undefined,
          noteAnchor: "corner",
        };
      }

      async function saveFrameToDisk(frame, saveAs) {
        const native = window.vpNative;
        if (!native || !frame) return;
        if (frame.readOnly) {
          showToast("Файл только для чтения — сохранение недоступно", 4000);
          return;
        }
        const d = frame.data || emptyFrameData();
        let content;
        if (frame.kind === "assembly") {
          const base = serializeSchemeData(d.nodes || [], d.edges || [], d.subgraphs || [], frame.name, d.arguments, d.layoutGroups);
          base.kind = "assembly";
          base.frames = (d.frames || []).map((f) => {
            const obj = { id: f.id, path: f.path, name: f.name, x: Math.round(f.x), y: Math.round(f.y) };
            if (f.collapsed) obj.collapsed = true;
            return obj;
          });
          base.groups = (d.groups || []).map((g) => ({ id: g.id, name: g.name, frameIds: g.frameIds }));
          base.links = (d.links || []).map((l) => {
            const obj = { from: l.from, to: l.to };
            if (l.label) obj.label = l.label;
            if (l.freeze) obj.freeze = true;
            if (l.notePos) obj.notePos = l.notePos;
            if (l.arrowStart && l.arrowStart !== "none") obj.arrowStart = l.arrowStart;
            if (l.arrowEnd && l.arrowEnd !== "arrow") obj.arrowEnd = l.arrowEnd;
            return obj;
          });
          content = JSON.stringify(base, null, 2);
        } else {
          content = JSON.stringify(serializeSchemeData(d.nodes || [], d.edges || [], d.subgraphs || [], frame.name, d.arguments, d.layoutGroups), null, 2);
        }
        // v0.6.0b: файл фрейма тоже сохраняется как zip-архив с vectors.db
        let payload = content;
        let vectorNote = "";
        if (window.VPFileFormat && window.JSZip) {
          try {
            if (window.VPMCP && d && d.nodes) {
              await window.VPMCP.ensureEmbeddings(d);
            }
            const bundle = await window.VPFileFormat.buildBundleFromJson(content, d);
            if (bundle.base64) {
              payload = { text: bundle.base64, encoding: "base64" };
            }
            vectorNote = bundle.vectorInfo || "";
          } catch (e) {
            payload = content; // фолбэк: прежний JSON
          }
        }
        const knownPath = frame.path;
        if (knownPath && !saveAs) {
          const res = await native.writeTextFile(knownPath, payload);
          if (res.ok) {
            frame.unsaved = false;
            renderGraph();
            if (typeof renderAsmTree === "function") renderAsmTree();
            showToast("Сохранено: " + (res.name || asmBasename(knownPath)) + (vectorNote ? " (" + vectorNote + ")" : ""));
            // v0.5.9: open tabs of this scheme follow the file (assembly sync)
            if (typeof syncSchemeTabsWithFrameFile === "function") {
              syncSchemeTabsWithFrameFile(knownPath, frame.name);
            }
          } else {
            showToast("Ошибка сохранения: " + (res.error || ""));
          }
          return;
        }
        const suggestedName = sanitizeWsName(frame.name) + (frame.kind === "assembly" ? ".gmemas" : ".gmem");
        const res = await native.saveWorkspace(payload, suggestedName, knownPath || null);
        if (res.canceled) return;
        if (res.ok) {
          frame.path = res.path;
          frame.name = asmBasename(res.path).replace(/\.(gmemas|gmem|json)$/i, "");
          frame.unsaved = false;
          try {
            const wr = await native.checkWritable(res.path);
            frame.readOnly = !(wr && wr.writable);
          } catch (e) { /* ignore */ }
          markUnsaved();
          renderGraph();
          if (typeof renderAsmTree === "function") renderAsmTree();
          if (typeof addRecentFile === "function") addRecentFile(res.path, res.name);
          // v0.5.9: open tabs of this scheme follow the file (assembly sync)
          if (typeof syncSchemeTabsWithFrameFile === "function") {
            syncSchemeTabsWithFrameFile(res.path, frame.name);
          }
          showToast("Сохранено как: " + res.name);
        } else {
          showToast("Ошибка сохранения: " + (res.error || "неизвестная ошибка"));
        }
      }

      // ---------- v0.5.5: block "alienation" (перенос блока из схемы) ----------
      function asmAlienateBlock(srcFrame, node, targetFrame, dropAbs) {
        const w = ws();
        const d = srcFrame.data;
        const removedEdges = (d.edges || []).filter((e) => e.from === node.id || e.to === node.id);
        d.edges = (d.edges || []).filter((e) => e.from !== node.id && e.to !== node.id);
        d.nodes = (d.nodes || []).filter((n) => n.id !== node.id);
        // remove from source subgraphs
        (d.subgraphs || []).forEach((sg) => {
          sg.nodeIds = (sg.nodeIds || []).filter((id) => id !== node.id);
        });
        d.subgraphs = (d.subgraphs || []).filter((sg) => (sg.nodeIds || []).length > 0);
        const newNode = { ...node, subgraphId: null };
        if (targetFrame) {
          if (!targetFrame.data) targetFrame.data = emptyFrameData();
          let nid = node.id;
          if ((targetFrame.data.nodes || []).some((n) => n.id === nid)) {
            nid = "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
          }
          newNode.id = nid;
          const tp = asmContentPoint(targetFrame, dropAbs.x, dropAbs.y);
          newNode.x = Math.round(tp.x);
          newNode.y = Math.round(tp.y);
          targetFrame.data.nodes.push(newNode);
          targetFrame.unsaved = true;
          normalizeFrameGeometry(targetFrame);
        } else {
          let nid = node.id;
          if ((w.nodes || []).some((n) => n.id === nid)) {
            // v0.5.7: pick an id that is actually free (nextId can lag
            // behind ids already present in the assembly root)
            let k = Math.max(w.nextId, 1);
            nid = "n" + k;
            while ((w.nodes || []).some((n) => n.id === nid)) {
              k++;
              nid = "n" + k;
            }
            w.nextId = k + 1;
          }
          newNode.id = nid;
          newNode.x = Math.round(dropAbs.x);
          newNode.y = Math.round(dropAbs.y);
          w.nodes.push(newNode);
        }
        // Internal links of the source scheme become external links
        removedEdges.forEach((e) => {
          const otherId = e.from === node.id ? e.to : e.from;
          if (!d.nodes.some((n) => n.id === otherId)) return;
          const epSelf = { frame: srcFrame.id, block: otherId };
          const epNew = targetFrame ? { frame: targetFrame.id, block: newNode.id } : { node: newNode.id };
          const link = {
            id: "l" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            from: e.from === node.id ? epNew : epSelf,
            to: e.from === node.id ? epSelf : epNew,
            label: e.label || "",
          };
          w.links.push(link);
          if (asmLinkMirrorable(link.from) && asmLinkMirrorable(link.to)) {
            syncCrossLinkAttachments(link, false);
          }
        });
        srcFrame.unsaved = true;
        normalizeFrameGeometry(srcFrame);
        markUnsaved();
        renderGraph();
        updatePanel();
        if (typeof renderAsmTree === "function") renderAsmTree();
        showToast("Блок «" + (node.name || node.id) + "» отчуждён из схемы «" + srcFrame.name + "»");
      }

      function asmRequestAlienation(srcFrame, node, targetFrame, dropAbs, origPos) {
        const srcDrop = origPos || { x: node.x, y: node.y };
        const msg =
          "Перенос блока «" + (node.name || node.id) + "» из схемы «" + srcFrame.name + "» " +
          (targetFrame
            ? "в схему «" + targetFrame.name + "»"
            : "в корень сборки") +
          " удалит блок из файла исходной схемы.\n" +
          "Существующие связи блока внутри исходной схемы будут заменены внешними ссылками.\n\n" +
          "Продолжить?";
        const doAlienate = () => asmAlienateBlock(srcFrame, node, targetFrame, dropAbs);
        if (typeof window.vpCloseWarning === "function") {
          window
            .vpCloseWarning({
              title: "Отчуждение блока",
              text: msg,
              confirmText: "Отчуждить блок",
            })
            .then((ok) => {
              if (ok) doAlienate();
              else {
                // revert the drag: keep the block inside its scheme
                node.x = srcDrop.x;
                node.y = srcDrop.y;
                normalizeFrameGeometry(srcFrame);
                renderGraph();
              }
            });
        } else if (confirm(msg)) {
          doAlienate();
        } else {
          node.x = srcDrop.x;
          node.y = srcDrop.y;
          normalizeFrameGeometry(srcFrame);
          renderGraph();
        }
      }

      // ---------- v0.5.10: block "adoption" (внедрение блока в схему) ----------
      // The reverse of alienation: a ROOT block of the assembly dropped
      // inside a frame contour joins that scheme file. External links of
      // the assembly that pointed at the root block are updated:
      //  - a link to a block of the SAME scheme becomes an internal edge
      //    of that scheme (mirror of "internal links become external");
      //  - every other link keeps its direction with the endpoint
      //    retargeted from { node } to { frame, block }.
      function asmAdoptBlock(node, targetFrame, dropAbs) {
        const w = ws();
        // remove the root block
        w.nodes = (w.nodes || []).filter((n) => n !== node);
        if (!targetFrame.data) targetFrame.data = emptyFrameData();
        const newNode = { ...node, subgraphId: null };
        let nid = node.id;
        if ((targetFrame.data.nodes || []).some((n) => n.id === nid)) {
          nid = "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
        }
        newNode.id = nid;
        const tp = asmContentPoint(targetFrame, dropAbs.x, dropAbs.y);
        newNode.x = Math.round(tp.x);
        newNode.y = Math.round(tp.y);
        targetFrame.data.nodes.push(newNode);
        // rewire the assembly links that referenced the root block
        const touched = (w.links || []).filter(
          (l) =>
            (l.from && l.from.node === node.id) ||
            (l.to && l.to.node === node.id),
        );
        w.links = (w.links || []).filter((l) => touched.indexOf(l) === -1);
        touched.forEach((l) => {
          const fromIsNode = !!(l.from && l.from.node === node.id);
          const other = fromIsNode ? l.to : l.from;
          // mirror of alienation: a link with a block of the TARGET scheme
          // becomes an internal edge of that scheme
          if (
            other &&
            other.frame === targetFrame.id &&
            other.block &&
            (targetFrame.data.nodes || []).some((n) => n.id === other.block)
          ) {
            const edge = normalizeEdge({
              id: nextScopedSchemeId(targetFrame.data, "e"),
              from: fromIsNode ? nid : other.block,
              to: fromIsNode ? other.block : nid,
              label: l.label || "",
              arrowStart: l.arrowStart,
              arrowEnd: l.arrowEnd,
              freeze: l.freeze,
            });
            targetFrame.data.edges.push(edge);
            // the external link is consumed — clean up its deeplink mirrors
            syncCrossLinkAttachments(l, true);
            return;
          }
          const newEp = { frame: targetFrame.id, block: nid };
          const link = {
            id: l.id,
            from: fromIsNode ? newEp : l.from,
            to: fromIsNode ? l.to : newEp,
            label: l.label || "",
          };
          w.links.push(link);
          if (asmLinkMirrorable(link.from) && asmLinkMirrorable(link.to)) {
            syncCrossLinkAttachments(link, false);
          }
        });
        // keep the block selected after the move (selection is identity-based)
        if (selectedNodeRefs.indexOf(node) !== -1) {
          const si = selectedNodeRefs.indexOf(node);
          selectedNodes[si] = nid;
          selectedNodeRefs[si] = newNode;
        } else if (selectedNodes.includes(node.id) && selectedNodes.length === 1 && selectedNodeRefs.length === selectedNodes.length) {
          selectedNodes = [nid];
          selectedNodeRefs = [newNode];
        }
        targetFrame.unsaved = true;
        normalizeFrameGeometry(targetFrame);
        markUnsaved();
        renderGraph();
        updatePanel();
        if (typeof renderAsmTree === "function") renderAsmTree();
        showToast("Блок «" + (newNode.name || nid) + "» внедрён в схему «" + targetFrame.name + "»");
      }

      function asmRequestAdoption(node, targetFrame, dropAbs, origPos) {
        const srcDrop = origPos || { x: node.x, y: node.y };
        const msg =
          "Внедрить блок «" + (node.name || node.id) + "» в схему «" + targetFrame.name + "»?\n" +
          "Блок будет удалён из корня сборки и записан в файл схемы.\n" +
          "Связи блока с блоками этой схемы станут внутренними связями схемы, остальные связи обновятся.\n\n" +
          "Продолжить?";
        const doAdopt = () => asmAdoptBlock(node, targetFrame, dropAbs);
        const revert = () => {
          node.x = srcDrop.x;
          node.y = srcDrop.y;
          renderGraph();
        };
        if (typeof window.vpCloseWarning === "function") {
          window
            .vpCloseWarning({
              title: "Внедрение блока",
              text: msg,
              confirmText: "Внедрить блок",
            })
            .then((ok) => {
              if (ok) doAdopt();
              else revert();
            });
        } else if (confirm(msg)) {
          doAdopt();
        } else {
          revert();
        }
      }

      // ---------- v0.5.7: frame content render context ----------
      // Builds a scheme render context for the contents of a frame.
      // The frame's scheme data (frame.data) is drawn by the SHARED
      // scheme primitives (drawSchemeSubgraph / drawSchemeEdge /
      // drawSchemeNode) — exactly the same code that renders normal
      // *.gmem schemes — while the parent <g transform> of the frame
      // content keeps the scheme coordinates RELATIVE to the frame.
      //
      // v0.5.7: ALL interactions inside the frame run through the REAL
      // scheme machinery (the same handlers as a normal scheme tab):
      // selection, dragging, the single connection port, internal edge
      // drawing, new-block-from-port, inline editors, subgraph drag,
      // context menus, search and the properties panel. The ctx only
      // adapts what is genuinely assembly-specific:
      //  - changes flag the FRAME (red star on its header);
      //  - the note popup (block editor) anchors to the frame;
      //  - blocks are tagged with data-block-id for external-link
      //    hit-testing;
      //  - the frame selection is cleared when a block/subgraph inside
      //    the scheme is clicked;
      //  - dragging a block out of its scheme is handled by the shared
      //    mouseup (alienation flow).
      // interactive = true for top-level frames of the assembly being
      // edited; nested frames (inside inserted assemblies) are
      // display-only.
      function asmFrameContentCtx(fr, interactive) {
        const d = fr.data;
        const ctx = {
          data: d,
          interactive: !!interactive,
          isFrame: true,
          inlineEditId:
            typeof activeInlineEdit !== "undefined" &&
            activeInlineEdit &&
            activeInlineEdit.type === "node"
              ? activeInlineEdit.id
              : null,
          inlineEditEdgeId:
            typeof activeInlineEdit !== "undefined" &&
            activeInlineEdit &&
            activeInlineEdit.type === "edge"
              ? activeInlineEdit.id
              : null,
          getNode: (id) => (d.nodes || []).find((n) => n.id === id),
          getSubgraph: (id) => (d.subgraphs || []).find((s) => s.id === id),
          // real selection state (shared with normal schemes); resolved by
          // object identity so duplicated ids stay unambiguous
          isNodeSelected: (id, nodeObj) =>
            nodeObj
              ? selectedNodeRefs.indexOf(nodeObj) !== -1
              : selectedNodes.includes(id),
          isEdgeSelected: (id, edgeObj) =>
            edgeObj ? selectedEdgeRef === edgeObj : selectedEdge === id,
          isOverdue: (node) => isNodeOverdue(node),
          isFrozen: (nodeId) => isNodeFrozen(nodeId),
          // v0.5.8: the linked halo is identity-based — a block also lights
          // up when an external cross-scheme link touches it
          isLinked: (node, selObj) => isNodeLinkedObj(node, selObj),
          linkedHalo: true,
          selectionSize: () => selectedNodes.length,
          selectedCount: () => selectedNodes.length,
          selectionIds: () => selectedNodes,
          selectionRefs: () =>
            selectedNodeRefs.length === selectedNodes.length
              ? selectedNodeRefs
              : selectedNodes.map((id) => getNodeById(id)).filter(Boolean),
          // any change inside the frame flags the frame itself (red star
          // on its header) and recomputes the frame geometry
          markDirty: () => {
            fr.unsaved = true;
            normalizeFrameGeometry(fr);
            markUnsaved();
          },
          rerender: () => renderGraph(),
          // real scoped delete (flags the owning frame itself)
          deleteNodeById: (id, ref) => deleteNode(id, ref),
          // real selection / edge selection
          selectNode: (id, shiftKey, ref) => toggleNodeSelection(id, shiftKey, ref),
          selectEdgeById: (id, ref) => selectEdge(id, ref),
          toggleSg: (sg) => {
            sg.collapsed = !sg.collapsed;
            ctx.markDirty();
            saveState();
            renderGraph();
            updatePanel();
          },
          // real default machinery draws/moves/links the blocks; the ctx
          // hooks below only clear the FRAME selection so Delete/Escape
          // act on the block, not on the whole frame
          nodeMouseDown: null,
          nodeDblClick: null,
          nodeContextMenu: null,
          nodePorts: null,
          nodeMouseDownPre: () => {
            asmSelectedFrames = [];
          },
          // tag frame blocks for the external-link hit-testing
          decorateNodeGroup: (g, node) => {
            g.setAttribute("data-block-id", node.id);
          },
          // the note popup edits the block inside its scheme file; the
          // frame ref keeps the popup anchored and flags the frame
          gearClick: (node) => {
            notePopupFrameRef = fr;
            showNotePopup(node);
          },
          // real edge behaviour (selectEdge, label edit, inline rename)
          edgeHitClick: null,
          edgeHitContext: null,
          edgeLabelClick: null,
          edgeLabelDblClick: null,
          // real subgraph behaviour (select, drag, default context menu)
          sgClick: null,
          sgMouseDown: null,
          sgMouseDownPre: () => {
            asmSelectedFrames = [];
          },
          sgContext: null,
          screenPoint: (x, y) => {
            const svgEl = document.getElementById("graph-svg");
            const rect = svgEl ? svgEl.getBoundingClientRect() : { left: 0, top: 0 };
            const gt2 = ws().graphTransform;
            const ox = fr.x + ASM_PAD - (fr._ox || 0);
            const oy = fr.y + ASM_HDR + ASM_PAD - (fr._oy || 0);
            return {
              left: rect.left + (x + ox) * gt2.scale + gt2.x,
              top: rect.top + (y + oy) * gt2.scale + gt2.y,
            };
          },
          // v0.5.7: client point -> scheme coordinates inside this frame
          clientToGraph: (ev) => {
            const p = getGraphPos(ev);
            return asmContentPoint(fr, p.x, p.y);
          },
        };
        return ctx;
      }

      // Draw a frame — v0.5.8: the SINGLE renderer of a scheme inside an
      // assembly. interactive = true for top-level frames of the assembly
      // being edited; nested frames are display-only.
      //
      // The frame is painted by the unified engine in two natural layers of
      // the SAME canvas (no separate "body pass", no chromePass, no
      // duplicated body renderer):
      //   bodyParent  — the bottom background layer (below links): the opaque
      //                 canvas of the scheme and the fills of its subgraphs;
      //   chromeParent — the nodes layer (above links): the frame border,
      //                 header with save/save-as buttons and ALL the scheme
      //                 content drawn by the shared primitives.
      // This reproduces the required z-order (links above the scheme canvas
      // and subgraph fills, below the frame border/blocks) without any
      // special-case code — the engine simply paints backgrounds below
      // connections and chrome above them.
      function drawAsmFrame(fr, chromeParent, bodyParent, depth, interactive) {
        const g = asmEl("g", {
          class:
            "asm-frame" +
            (asmSelectedFrames.includes(fr.id) ? " asm-selected" : "") +
            (fr.unsaved ? " asm-frame-unsaved" : ""),
          "data-frame-id": fr.id,
          transform: `translate(${fr.x},${fr.y})`,
        });

        if (fr.collapsed || (!fr.data && fr.path)) {
          // ---- collapsed frame (one block, like a collapsed subgraph) ----
          const rect = asmEl("rect", {
            x: 0,
            y: 0,
            width: fr.w,
            height: fr.h,
            rx: 8,
            class: "asm-collapsed-shape",
            fill: "var(--bg-tertiary)",
            stroke: asmSelectedFrames.includes(fr.id) ? "var(--accent)" : "var(--border-hover)",
            "stroke-width": asmSelectedFrames.includes(fr.id) ? 2.5 : 1.5,
            "stroke-dasharray": "7,4",
          });
          g.appendChild(rect);
          const title = asmEl("text", {
            x: 12,
            y: 22,
            "font-size": 13,
            "font-weight": "bold",
            fill: "var(--text-primary)",
            style: "cursor:move; pointer-events:none;",
          });
          title.textContent =
            (fr.kind === "assembly" ? "▣ " : "▢ ") +
            (fr.missing ? "⚠ " : "") +
            fr.name +
            (fr.unsaved ? " *" : "");
          g.appendChild(title);
          const cnt = asmEl("text", {
            x: fr.w - 12,
            y: 22,
            "font-size": 11,
            fill: "var(--text-secondary)",
            "text-anchor": "end",
            "pointer-events": "none",
          });
          cnt.textContent = fr.collapsed ? "свернуто" : "загрузка...";
          g.appendChild(cnt);
          if (interactive) {
            const tog = asmEl("g", { class: "asm-frame-header-btn", transform: `translate(${fr.w - 16},${ASM_HDR + 8})` });
            tog.appendChild(asmEl("circle", { r: 8, fill: "var(--collapse-bg)", stroke: "var(--collapse-stroke)", "stroke-width": 1 }));
            const togT = asmEl("text", { "text-anchor": "middle", dy: "0.35em", fill: "var(--accent)", "font-size": 11 });
            togT.textContent = "+";
            tog.appendChild(togT);
            tog.addEventListener("mousedown", (e) => e.stopPropagation());
            tog.addEventListener("click", (e) => {
              e.stopPropagation();
              asmToggleFrameCollapse(fr);
            });
            g.appendChild(tog);
          }
          if (fr.readOnly) {
            const lock = asmEl("text", { x: fr.w - 12, y: ASM_HDR + 14, "font-size": 12, "text-anchor": "end", "pointer-events": "none" });
            lock.textContent = "🔒";
            const lockTitle = document.createElementNS(NS_ASM, "title");
            lockTitle.textContent = "Файл доступен только для чтения — редактирование недоступно";
            lock.appendChild(lockTitle);
            g.appendChild(lock);
          }
          if (interactive) {
            g.addEventListener("mousedown", (e) => {
              if (e.button !== 0) return;
              if (e.target.closest && e.target.closest(".asm-frame-header-btn")) return;
              e.stopPropagation();
              if (!asmSelectedFrames.includes(fr.id)) {
                asmSelectedFrames = [fr.id];
              }
              const pos = getGraphPos(e);
              asmDragFrame = { id: fr.id, lastX: pos.x, lastY: pos.y, moved: false };
              renderGraph();
              updatePanel();
            });
            g.addEventListener("dblclick", (e) => {
              if (e.target.closest && e.target.closest(".asm-frame-header-btn")) return;
              e.stopPropagation();
              asmToggleFrameCollapse(fr);
            });
            g.addEventListener("contextmenu", (e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!asmSelectedFrames.includes(fr.id)) asmSelectedFrames = [fr.id];
              showAsmFrameContextMenu(e.clientX, e.clientY, fr);
            });
          } else {
            g.addEventListener("dblclick", (e) => {
              e.stopPropagation();
              openDetailFromFrame(fr);
            });
          }
          chromeParent.appendChild(g);
          return;
        }

        // ---- expanded frame ----
        if (!fr.data) fr.data = emptyFrameData();

        // background canvas of the scheme — the BOTTOM layer (below links)
        const bodyGroup = asmEl("g", {
          class: "asm-frame-bodies",
          transform: `translate(${fr.x},${fr.y})`,
        });
        const bodyFill = asmEl("rect", {
          x: 0,
          y: 0,
          width: fr.w,
          height: fr.h,
          rx: 8,
          class: "asm-frame-body-bg",
          fill: "var(--bg-tertiary)",
        });
        bodyGroup.appendChild(bodyFill);
        // content space of the background layer (same origin as the chrome
        // content) — subgraph fills of THIS scheme and the bodies of nested
        // frames are appended here, keeping the translate chain correct
        const bodyContent = asmEl("g", {
          transform: `translate(${ASM_PAD - (fr._ox || 0)},${ASM_HDR + ASM_PAD - (fr._oy || 0)})`,
        });
        bodyGroup.appendChild(bodyContent);
        bodyParent.appendChild(bodyGroup);

        // chrome — border + header + content, ABOVE the links
        const bodyRect = asmEl("rect", {
          x: 0,
          y: 0,
          width: fr.w,
          height: fr.h,
          rx: 8,
          class: "asm-frame-body",
          fill: "transparent",
          stroke: asmSelectedFrames.includes(fr.id) ? "var(--accent)" : "var(--border-hover)",
          "stroke-width": asmSelectedFrames.includes(fr.id) ? 2.5 : 1.5,
        });
        g.appendChild(bodyRect);

        // Content translate: scheme coordinates are RELATIVE to the
        // outer frame of the scheme (header + padding compensated)
        const contentG = asmEl("g", {
          class: "asm-frame-content",
          transform: `translate(${ASM_PAD - (fr._ox || 0)},${ASM_HDR + ASM_PAD - (fr._oy || 0)})`,
        });
        g.appendChild(contentG);

        // v0.5.6: draw the frame's scheme with the SHARED scheme
        // primitives (same code as normal schemes). Layers mirror the
        // root canvas z-order: subgraphs -> edges -> links (for inserted
        // assemblies) -> nodes -> nested frames -> edge controls.
        const fctx = asmFrameContentCtx(fr, interactive);
        // v0.5.8: subgraph background fills are routed to the bottom
        // background layer (below cross-scheme links) — see drawSchemeSubgraph
        fctx.sgBgLayer = bodyContent;
        const d = fr.data;
        const sgLayer = asmEl("g", { class: "asm-frame-sglayer" });
        const edgeLayer = asmEl("g", { class: "asm-frame-edgelayer" });
        const nodeLayer = asmEl("g", { class: "asm-frame-nodelayer" });
        const ctrlLayer = asmEl("g", { class: "asm-frame-ctrlayer" });
        contentG.appendChild(sgLayer);
        contentG.appendChild(edgeLayer);
        contentG.appendChild(nodeLayer);
        contentG.appendChild(ctrlLayer);

        (d.subgraphs || []).forEach((sg) => {
          if (!sg.nodeIds || sg.nodeIds.length === 0) return;
          drawSchemeSubgraph(fctx, sg, sgLayer);
        });
        (d.edges || []).forEach((edge) => {
          drawSchemeEdge(fctx, edge, edgeLayer, ctrlLayer);
        });
        // v0.5.8: cross-scheme links of an INSERTED assembly are drawn by the
        // same edge engine too (previously they were not drawn at all inside
        // the frame content)
        if (fr.kind === "assembly") {
          drawAsmLinks(fctx, d.links, edgeLayer, ctrlLayer, d);
        }
        (d.nodes || []).forEach((node) => {
          drawSchemeNode(fctx, node, nodeLayer);
        });
        if (fr.kind === "assembly") {
          // nested frames of the inserted assembly (matryoshka); their
          // background canvases nest inside THIS frame's background space,
          // keeping the parent-relative translate chain correct
          (d.frames || []).forEach((nf) => {
            if (!nf.data && nf.path && !nf.collapsed) ensureFrameData(nf);
            drawAsmFrame(nf, nodeLayer, bodyContent, depth + 1, false);
          });
        }

        // ---- header (drawn above content) ----
        const headerBg = asmEl("rect", {
          x: 1,
          y: 1,
          width: fr.w - 2,
          height: ASM_HDR,
          rx: 8,
          class: "asm-frame-header-bg",
          fill: fr.missing ? "var(--todo-pending)" : "var(--accent-bg)",
          opacity: 0.55,
        });
        g.appendChild(headerBg);
        const title = asmEl("text", {
          x: 10,
          y: 18,
          "font-size": 13,
          "font-weight": "bold",
          fill: "var(--text-primary)",
          style: "pointer-events:none;",
        });
        title.textContent =
          (fr.kind === "assembly" ? "▣ " : "▢ ") +
          (fr.missing ? "⚠ " : "") +
          fr.name +
          (fr.unsaved ? " *" : "");
        if (fr.unsaved) {
          const starTitle = document.createElementNS(NS_ASM, "title");
          starTitle.textContent = "Есть несохранённые изменения схемы";
          title.appendChild(starTitle);
        }
        g.appendChild(title);

        const countTxt =
          fr.kind === "assembly"
            ? (fr.data.frames || []).length + " сх."
            : (fr.data.nodes || []).length + " бл.";
        const count = asmEl("text", {
          x: fr.w - 8,
          y: 18,
          "font-size": 11,
          fill: "var(--text-secondary)",
          "text-anchor": "end",
          "pointer-events": "none",
        });
        count.textContent = countTxt;
        g.appendChild(count);

        let rx = fr.w - 8 - countTxt.length * 7 - 8;
        const mkHeaderBtn = (label, color, tip, onClick, wide) => {
          // v0.5.6: save / save-as buttons are slightly wider apart
          rx -= wide ? 27 : 20;
          const t = asmEl("text", {
            x: rx,
            y: 18,
            "text-anchor": "end",
            "font-size": 12,
            fill: color,
            class: "asm-frame-header-btn",
          });
          t.textContent = label;
          if (tip) {
            const tt = document.createElementNS(NS_ASM, "title");
            tt.textContent = tip;
            t.appendChild(tt);
          }
          t.addEventListener("mousedown", (e) => e.stopPropagation());
          if (onClick) {
            t.addEventListener("click", (e) => {
              e.stopPropagation();
              onClick();
            });
          }
          g.appendChild(t);
        };
        if (interactive) {
          mkHeaderBtn("⊟", "var(--text-secondary)", "Свернуть схему в один блок", () => asmToggleFrameCollapse(fr), false);
          if (!fr.readOnly && fr.path) {
            mkHeaderBtn("💾+", "var(--text-secondary)", "Сохранить схему как...", () => saveFrameToDisk(fr, true), true);
            mkHeaderBtn("💾", "var(--text-secondary)", "Сохранить схему в её файл", () => saveFrameToDisk(fr, false), true);
          }
        }
        if (fr.readOnly) {
          mkHeaderBtn("🔒", "var(--text-muted)", "Файл доступен только для чтения — редактирование недоступно", null, false);
        }

        if (interactive) {
          g.addEventListener("mousedown", (e) => {
            if (e.button !== 0) return;
            if (
              e.target.closest &&
              (e.target.closest("[data-block-id]") ||
                e.target.closest(".asm-frame-header-btn") ||
                e.target.closest(".edge-hitarea") ||
                e.target.closest(".connection-port"))
            ) {
              return;
            }
            e.stopPropagation();
            if (e.ctrlKey || e.metaKey) {
              if (asmSelectedFrames.includes(fr.id)) {
                asmSelectedFrames = asmSelectedFrames.filter((id) => id !== fr.id);
              } else {
                asmSelectedFrames.push(fr.id);
              }
            } else if (!asmSelectedFrames.includes(fr.id)) {
              asmSelectedFrames = [fr.id];
            }
            const pos = getGraphPos(e);
            asmDragFrame = { id: fr.id, lastX: pos.x, lastY: pos.y, moved: false };
            renderGraph();
            updatePanel();
          });
          g.addEventListener("dblclick", (e) => {
            if (e.target.closest && (e.target.closest(".connection-port") || e.target.closest("[data-block-id]") || e.target.closest(".asm-frame-header-btn"))) return;
            e.stopPropagation();
            openDetailFromFrame(fr);
          });
          g.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!asmSelectedFrames.includes(fr.id)) asmSelectedFrames = [fr.id];
            showAsmFrameContextMenu(e.clientX, e.clientY, fr);
          });
        } else {
          // nested frame: display-only, but can be opened in a tab
          g.addEventListener("mousedown", (e) => {
            e.stopPropagation();
          });
          g.addEventListener("dblclick", (e) => {
            e.stopPropagation();
            openDetailFromFrame(fr);
          });
          g.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            showContextMenu(e.clientX, e.clientY, [
              { label: "✎ Открыть схему (редактировать файл)", action: () => openDetailFromFrame(fr) },
              { label: "⟳ Обновить из файла", action: () => { fr.unsaved = false; refreshSingleFrame(fr); } },
              { label: "💾 Сохранить схему в файл", action: () => saveFrameToDisk(fr, false) },
            ]);
          });
        }
        chromeParent.appendChild(g);
      }

      function frameHasBlock(fr, blockId) {
        return !!(fr && fr.data && fr.data.nodes && fr.data.nodes.some((n) => n.id === blockId));
      }

      function showAsmFrameContextMenu(x, y, f) {
        const w = ws();
        const items = [
          { label: "✎ Открыть схему (редактировать файл)", action: () => openDetailFromFrame(f) },
          { label: "⟳ Обновить из файла", action: () => refreshSingleFrame(f) },
        ];
        if (!f.readOnly && f.path) {
          items.push({ label: "💾 Сохранить схему в файл", action: () => saveFrameToDisk(f, false) });
          items.push({ label: "💾+ Сохранить схему как...", action: () => saveFrameToDisk(f, true) });
        }
        items.push("sep");
        if (f.kind === "assembly") {
          items.push({
            label: f.collapsed ? "⊟ Развернуть сборку" : "⊟ Свернуть в один блок",
            action: () => asmToggleFrameCollapse(f),
          });
        }
        if (asmSelectedFrames.length >= 2) {
          items.push({
            label: "⊞ Группировать выбранные (" + asmSelectedFrames.length + ")",
            action: () => asmCreateGroup(asmSelectedFrames.slice()),
          });
        }
        const ownGroup = asmGetGroupFor(f.id);
        if (ownGroup) {
          items.push({ label: "⊟ Убрать из группы «" + ownGroup.name + "»", action: () => {
            ownGroup.frameIds = ownGroup.frameIds.filter((id) => id !== f.id);
            if (ownGroup.frameIds.length === 0) w.groups = w.groups.filter((g) => g.id !== ownGroup.id);
            markUnsaved();
            renderGraph();
          } });
          items.push({ label: "🗑 Удалить группу целиком", action: () => asmDeleteGroup(ownGroup) });
        } else if (w.groups.length > 0) {
          w.groups.forEach((g) => {
            items.push({
              label: "⊞ Добавить в группу «" + g.name + "»",
              action: () => {
                g.frameIds.push(f.id);
                markUnsaved();
                renderGraph();
              },
            });
          });
        }
        items.push("sep");
        items.push({ label: "✕ Убрать из сборки", action: () => removeFrameFromAssembly(f) });
        showContextMenu(x, y, items);
      }

      // ---------- global listeners for assembly interactions ----------
      // v0.5.7: only the FRAME drag remains assembly-specific here. Block
      // dragging, block linking and block deletion run through the shared
      // scheme machinery (setupEventListeners + scoped helpers).
      function ensureAsmEventListeners() {
        if (asmAsmListenersBound) return;
        asmAsmListenersBound = true;
        document.addEventListener("mousemove", (e) => {
          const w = ws();
          if (!w || w.kind !== "assembly") return;
          if (asmDragFrame) {
            const f = getFrameById(asmDragFrame.id);
            if (!f) return;
            const pos = getGraphPos(e);
            const dx = pos.x - asmDragFrame.lastX;
            const dy = pos.y - asmDragFrame.lastY;
            asmDragFrame.lastX = pos.x;
            asmDragFrame.lastY = pos.y;
            if (dx !== 0 || dy !== 0) asmDragFrame.moved = true;
            f.x += dx;
            f.y += dy;
            renderGraph();
          }
        });
        document.addEventListener("mouseup", (e) => {
          const w = ws();
          if (!w || w.kind !== "assembly") return;
          if (asmDragFrame) {
            if (asmDragFrame.moved) markUnsaved();
            asmDragFrame = null;
            renderGraph();
          }
        });
        document.addEventListener("keydown", (e) => {
          const w = ws();
          if (!w || w.kind !== "assembly") return;
          const t = e.target;
          if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          if (e.key === "Delete" || e.key === "Backspace") {
            if (asmSelectedFrames.length > 0) {
              e.preventDefault();
              e.stopImmediatePropagation();
              const frames = asmSelectedFrames.map(getFrameById).filter(Boolean);
              frames.forEach(removeFrameFromAssembly);
            } else if (selectedNodes.length > 0 && typeof deleteSelectedNodes === "function") {
              // v0.5.7: frame blocks selected through the standard selection
              // are deleted from their own scheme by the scoped helper
              e.preventDefault();
              e.stopImmediatePropagation();
              deleteSelectedNodes();
            }
          } else if (e.key === "Escape") {
            asmClearSelection();
            renderGraph();
            updatePanel();
          }
        });
        // empty canvas context menu
        const svg = document.getElementById("graph-svg");
        svg.addEventListener("contextmenu", (e) => {
          const w = ws();
          if (!w || w.kind !== "assembly") return;
          if (e.target.closest && (e.target.closest(".asm-frame") || e.target.closest(".edge-hitarea") || e.target.closest(".edge-label-group"))) return;
          if (e.target.closest && e.target.closest("[data-frame-id]")) return;
          if (e.target.closest && e.target.closest(".node-group")) return;
          e.preventDefault();
          showContextMenu(e.clientX, e.clientY, [
            { label: "➕ Добавить схему/сборку (*.gmem, *.gmemas)...", action: () => window.addGmemToAssembly() },
            { label: "⟳ Обновить все схемы из файлов", action: () => refreshAssemblyFrames() },
          ]);
        });
      }
      ensureAsmEventListeners();

      // ---------- assembly properties panel ----------
      function renderAsmPanel() {
        const panel = document.getElementById("panel-asm-props");
        if (!panel) return;
        ["panel-no-selection", "panel-node-props", "panel-edge-props", "panel-subgraph-props", "panel-ws-props"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.style.display = "none";
        });
        panel.style.display = "block";
        panel.innerHTML = "";
        const w = ws();
        // v0.6.5: сворачиваемый раздел «Сборка» (единый механизм правого меню;
        // state — rpCollapsed, переживает перерисовку через innerHTML)
        const T = window.VPI18N ? window.VPI18N.t : (s) => s;
        const rpHead = document.createElement("div");
        rpHead.className = "rp-collapse-header rp-h-blue";
        rpHead.setAttribute("data-rp", "asm");
        const rpTri = document.createElement("span");
        rpTri.className = "rp-tri";
        rpTri.textContent = (typeof rpCollapsed === "object" && rpCollapsed["asm"]) ? "▶" : "▼";
        rpHead.appendChild(rpTri);
        const rpHeadText = document.createElement("span");
        rpHeadText.className = "rp-h-text";
        rpHeadText.textContent = T("Сборка");
        rpHead.appendChild(rpHeadText);
        rpHead.addEventListener("click", () => toggleRpSection("asm"));
        panel.appendChild(rpHead);
        const panelBody = document.createElement("div");
        panelBody.className = "rp-body";
        if (typeof rpCollapsed === "object" && rpCollapsed["asm"]) panelBody.classList.add("collapsed");
        panel.appendChild(panelBody);
        const mkBtn = (label, handler, title) => {
          const b = document.createElement("button");
          b.className = "panel-toggle-btn";
          b.textContent = label;
          if (title) b.title = title;
          b.onclick = handler;
          return b;
        };
        // v0.5.7: blocks of frames show the STANDARD properties panel
        // (updatePanel routes to it when a frame block is selected) — the
        // simplified block info branch is gone together with the imitation
        // renderer.
        if (asmSelectedFrames.length === 1) {
          const f = getFrameById(asmSelectedFrames[0]);
          if (f) {
            const sec = document.createElement("div");
            sec.className = "panel-section";
            const lbl = document.createElement("label");
            lbl.textContent = f.kind === "assembly" ? T("Сборка в сборке") : T("Схема в сборке");
            sec.appendChild(lbl);
            const name = document.createElement("div");
            name.style.cssText = "font-weight:bold;font-size:13px;margin-bottom:4px;";
            name.textContent = f.name + (f.unsaved ? " *" : "");
            sec.appendChild(name);
            const path = document.createElement("div");
            path.className = "asm-panel-path";
            path.textContent = f.path || (T("файл не указан"));
            path.title = f.path;
            sec.appendChild(path);
            const cnt = f.kind === "assembly"
              ? T("Схем внутри") + ": " + (f.data ? (f.data.frames || []).length : "?")
              : T("Блоков") + ": " + (f.data ? (f.data.nodes || []).length : "?");
            const info = document.createElement("div");
            info.style.cssText = "font-size:11px;color:var(--text-secondary);margin:4px 0;";
            info.textContent =
              cnt +
              (f.readOnly ? " · 🔒 " + T("только чтение") : "") +
              (f.missing ? " · ⚠ " + T("файл не найден") : "") +
              (f.unsaved ? " · " + T("есть несохранённые изменения") : "");
            sec.appendChild(info);
            panelBody.appendChild(sec);
            const sec2 = document.createElement("div");
            sec2.className = "panel-section";
            sec2.appendChild(mkBtn("✎ " + T("Открыть схему"), () => openDetailFromFrame(f)));
            sec2.appendChild(mkBtn("⟳ " + T("Обновить из файла"), () => refreshSingleFrame(f)));
            if (!f.readOnly && f.path) {
              sec2.appendChild(mkBtn("💾 " + T("Сохранить в файл"), () => saveFrameToDisk(f, false)));
              sec2.appendChild(mkBtn("💾+ " + T("Сохранить как..."), () => saveFrameToDisk(f, true)));
            }
            if (f.kind === "assembly") {
              sec2.appendChild(
                mkBtn(f.collapsed ? "⊟ " + T("Развернуть") : "⊟ " + T("Свернуть в один блок"), () => asmToggleFrameCollapse(f)),
              );
            }
            sec2.appendChild(mkBtn("✕ " + T("Убрать из сборки"), () => removeFrameFromAssembly(f)));
            panelBody.appendChild(sec2);
            return;
          }
        }
        if (asmSelectedFrames.length > 1) {
          const sec = document.createElement("div");
          sec.className = "panel-section";
          const lbl = document.createElement("label");
          lbl.textContent = T("Выбрано схем") + ": " + asmSelectedFrames.length;
          sec.appendChild(lbl);
          panelBody.appendChild(sec);
          const sec2 = document.createElement("div");
          sec2.className = "panel-section";
          sec2.appendChild(
            mkBtn("⊞ " + T("Сгруппировать"), () => asmCreateGroup(asmSelectedFrames.slice())),
          );
          sec2.appendChild(
            mkBtn("✕ " + T("Убрать из сборки"), () => {
              asmSelectedFrames.map(getFrameById).filter(Boolean).forEach(removeFrameFromAssembly);
            }),
          );
          panelBody.appendChild(sec2);
          return;
        }
        const empty = document.createElement("div");
        empty.style.cssText = "color:var(--text-muted);font-size:12px;padding:0 10px 8px;";
        empty.textContent =
          T("Сборка (*.gmemas). Выберите схему, блок или корневой блок. Двойной клик по рамке — открыть схему, ⊟ — свернуть в блок.");
        panelBody.appendChild(empty);

        // v0.5.11: аргументы сборки (для фильтрации показа блоков)
        const asmArgsSec = document.createElement("div");
        asmArgsSec.className = "panel-section";
        const asmArgsLbl = document.createElement("label");
        asmArgsLbl.textContent = T("Аргументы");
        asmArgsLbl.title =
          T("Аргументы, доступные всем блокам сборки. Значения выбираются в свойствах блока, фильтр (воронка у поиска) скрывает/показывает блоки по условиям");
        asmArgsSec.appendChild(asmArgsLbl);
        const asmArgsList = document.createElement("div");
        asmArgsList.className = "args-manager-list";
        asmArgsList.style.cssText = "max-height:300px;overflow-y:auto;";
        asmArgsSec.appendChild(asmArgsList);
        panelBody.appendChild(asmArgsSec);
        renderArgumentsManager(asmArgsList);
      }

      // ---------- v0.5.5: ASCII tree of nested *.gmem / *.gmemas ----------
      // Renders the containment tree (assembly > groups > frames > nested
      // assembly frames) in the top-left panel. Every level can be folded
      // into a single tree row; nested assembly frames are loaded lazily.
      function renderAsmTree() {
        const panel = document.getElementById("asm-tree-panel");
        const w = ws();
        if (!panel) return;
        if (!w || w.kind !== "assembly") {
          panel.classList.remove("active");
          return;
        }
        panel.classList.add("active");
        panel.classList.remove("asm-tree-collapsed");
        panel.innerHTML = "";
        if (!w.treeCollapsed) w.treeCollapsed = {};

        // v0.6.4: свёрнутое дерево — компактный значок «мини-схема с
        // горизонтальным деревом» (блочек с линиями к двум блочкам ниже);
        // клик по нему раскрывает панель обратно
        if (w.treePanelCollapsed) {
          panel.classList.add("asm-tree-collapsed");
          const mini = document.createElement("button");
          mini.className = "asm-tree-mini-btn";
          const T = window.VPI18N ? window.VPI18N.t : (s) => s;
          mini.title = T("Показать дерево сборки");
          mini.innerHTML =
            '<svg viewBox="0 0 44 34" aria-hidden="true">' +
            '<rect x="16" y="2" width="26" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.6" />' +
            '<path d="M29 11 v4 h-20 M9 15 v4 M29 15 v4" fill="none" stroke="currentColor" stroke-width="1.4" />' +
            '<rect x="2" y="19" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.6" />' +
            '<rect x="22" y="19" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.6" />' +
            "</svg>";
          mini.addEventListener("click", (e) => {
            e.stopPropagation();
            w.treePanelCollapsed = false;
            saveState();
            renderAsmTree();
          });
          panel.appendChild(mini);
          return;
        }

        const title = document.createElement("div");
        title.className = "asm-tree-title";
        const T = window.VPI18N ? window.VPI18N.t : (s) => s;
        title.title = T("Текущая сборка");
        const titleText = document.createElement("span");
        titleText.className = "asm-tree-title-text";
        titleText.textContent = "▣ " + (w.name || T("Сборка")) + (w.unsaved ? " *" : "");
        title.appendChild(titleText);
        // v0.6.4: кнопка сворачивания панели дерева
        const collapseBtn = document.createElement("button");
        collapseBtn.id = "asm-tree-collapse-btn";
        collapseBtn.textContent = "−";
        collapseBtn.title = T("Свернуть панель дерева");
        collapseBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          w.treePanelCollapsed = true;
          saveState();
          renderAsmTree();
        });
        title.appendChild(collapseBtn);
        panel.appendChild(title);

        function toggleTree(key) {
          if (w.treeCollapsed[key]) delete w.treeCollapsed[key];
          else w.treeCollapsed[key] = true;
          saveState();
          renderAsmTree();
        }

        function childFrames(fr) {
          if (fr.kind === "assembly" && fr.data && fr.data.frames) return fr.data.frames;
          return null;
        }

        function addFrameRow(fr, prefix, key, depth) {
          const children = childFrames(fr);
          const maybeChildren = fr.kind === "assembly" && fr.path;
          const hasChildren = (children && children.length > 0) || (!children && maybeChildren);
          const collapsed = !!w.treeCollapsed[key];

          const row = document.createElement("div");
          row.className =
            "asm-tree-row" +
            (asmSelectedFrames.includes(fr.id) ? " asm-tree-selected" : "");
          const indent = document.createElement("span");
          indent.style.display = "inline-block";
          indent.style.width = depth * 12 + "px";
          row.appendChild(indent);
          const toggle = document.createElement("span");
          toggle.className = "asm-tree-toggle";
          toggle.textContent = hasChildren ? (collapsed ? "▸" : "▾") : "";
          row.appendChild(toggle);
          const label = document.createElement("span");
          label.className = "asm-tree-name";
          label.textContent =
            prefix +
            (fr.kind === "assembly" ? "▣ " : "▢ ") +
            fr.name +
            (fr.unsaved ? " *" : "") +
            (fr.missing ? " ⚠" : "");
          label.title = fr.path || "(файл не указан)";
          row.appendChild(label);
          if (fr.readOnly) {
            const lock = document.createElement("span");
            lock.className = "asm-tree-lock";
            lock.textContent = "🔒";
            lock.title = "Файл только для чтения";
            row.appendChild(lock);
          }
          const meta = document.createElement("span");
          meta.className = "asm-tree-meta";
          meta.textContent = fr.kind === "assembly"
            ? "[" + (children ? children.length : "…") + "]"
            : "[" + (fr.data ? (fr.data.nodes || []).length : "…") + "]";
          row.appendChild(meta);

          row.addEventListener("click", (e) => {
            e.stopPropagation();
            if (hasChildren) {
              // fold / unfold this level; load nested content lazily
              if (!children && maybeChildren && !collapsed) ensureFrameData(fr);
              toggleTree(key);
              return;
            }
            // select the frame on the canvas (top-level frames only)
            if (getFrameById(fr.id)) {
              asmSelectedFrames = [fr.id];
              renderGraph();
              updatePanel();
              renderAsmTree();
            }
          });
          row.addEventListener("dblclick", (e) => {
            e.stopPropagation();
            openDetailFromFrame(fr);
          });
          panel.appendChild(row);

          if (hasChildren && !collapsed && children) {
            children.forEach((nf, i) => {
              const isLast = i === children.length - 1;
              addFrameRow(nf, (isLast ? "└─ " : "├─ "), key + "/" + nf.id, depth + 1);
            });
          }
        }

        function addFrameRows(frames, prefixBase, parentKey, depth) {
          frames.forEach((fr, i) => {
            const isLast = i === frames.length - 1;
            const key = parentKey + "/" + fr.id;
            addFrameRow(fr, prefixBase + (isLast ? "└─ " : "├─ "), key, depth);
            const children = childFrames(fr);
            if (children && children.length && !w.treeCollapsed[key]) {
              addFrameRows(children, prefixBase + (isLast ? "    " : "│   "), key, depth + 1);
            }
          });
        }

        // group rows first, then ungrouped top-level frames
        const groups = w.groups || [];
        const usedIds = new Set();
        groups.forEach((g) => {
          (g.frameIds || []).forEach((id) => usedIds.add(id));
        });
        groups.forEach((g) => {
          const members = (g.frameIds || []).map(getFrameById).filter(Boolean);
          if (!members.length) return;
          const grow = document.createElement("div");
          grow.className = "asm-tree-row asm-tree-group";
          const gname = document.createElement("span");
          gname.className = "asm-tree-name";
          gname.textContent = "⊞ " + g.name;
          grow.appendChild(gname);
          const gmeta = document.createElement("span");
          gmeta.className = "asm-tree-meta";
          gmeta.textContent = "[" + members.length + "]";
          grow.appendChild(gmeta);
          panel.appendChild(grow);
          addFrameRows(members, "  ", "grp:" + g.id, 1);
        });
        const rest = (w.frames || []).filter((f) => !usedIds.has(f.id));
        addFrameRows(rest, "", "root", 0);
      }

      // ---------- vplanner:// incoming link: open scheme + highlight block ----------
      // v0.5.7: smooth camera animation (used by vplanner:// deeplinks).
      // Animates graphTransform of the workspace with ease-in-out and
      // re-renders each frame. A new animation cancels the previous one.
      function animateGraphCamera(w, tx, ty, tscale, duration) {
        if (!w || !w.graphTransform) return;
        if (w._camAnim && w._camAnim.raf) {
          cancelAnimationFrame(w._camAnim.raf);
          w._camAnim = null;
        }
        const gt = w.graphTransform;
        const fromX = gt.x;
        const fromY = gt.y;
        const fromScale = gt.scale || 1;
        const tScale = tscale || fromScale;
        const t0 = performance.now();
        const dur = Math.max(1, duration || 600);
        const ease = (u) =>
          u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
        const step = (now) => {
          const u = Math.min(1, (now - t0) / dur);
          const k = ease(u);
          gt.x = fromX + (tx - fromX) * k;
          gt.y = fromY + (ty - fromY) * k;
          gt.scale = fromScale + (tScale - fromScale) * k;
          // v0.5.8: one renderer for schemes and assemblies
          renderGraph();
          if (u < 1) {
            w._camAnim = { raf: requestAnimationFrame(step) };
          } else {
            w._camAnim = null;
          }
        };
        w._camAnim = { raf: requestAnimationFrame(step) };
      }

      window.vpFocusBlockInWs = function (wsIndex, blockId) {
        if (wsIndex == null || !state.workspaces[wsIndex]) return;
        if (state.interfaceMode === "kanban" && typeof switchInterface === "function") {
          switchInterface("graph");
        }
        state.activeWsIndex = wsIndex;
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedSubgraph = null;
        asmClearSelection();
        renderTabs();
        const w = ws();
        if (w.kind === "assembly") {
          // v0.5.5: highlight the frame block the link points to
          let frHit = null;
          if (blockId) {
            frHit = (w.frames || []).find(
              (f) => f.data && f.data.nodes && f.data.nodes.some((n) => n.id === blockId),
            );
          }
          if (frHit) {
            asmSelectedFrames = [frHit.id];
            // v0.5.7: the block is selected through the STANDARD selection —
            // it gets the real highlight and the properties panel
            const focusNode = frHit.data.nodes.find((n) => n.id === blockId);
            selectedNodes = [blockId];
            selectedNodeRefs = [focusNode || null];
            const ga = document.getElementById("graph-area");
            if (ga) {
              const rect = ga.getBoundingClientRect();
              const gt = w.graphTransform;
              const targetScale = Math.max(gt.scale || 1, 1);
              gt.scale = targetScale;
              const abs = asmAbsolutePoint(frHit, 0, 0);
              // v0.5.7: smooth animated centring instead of an instant jump
              const tx = rect.width / 2 - abs.x * targetScale;
              const ty = rect.height / 2 - abs.y * targetScale;
              renderGraph();
              animateGraphCamera(w, tx, ty, targetScale, 600);
            }
            updatePanel();
            if (typeof renderAsmTree === "function") renderAsmTree();
            return;
          }
          renderGraph();
          updatePanel();
          return;
        }
        const node = blockId ? w.nodes.find((n) => n.id === blockId) : null;
        if (node) {
          const ga = document.getElementById("graph-area");
          if (ga) {
            const rect = ga.getBoundingClientRect();
            const gt = w.graphTransform;
            const targetScale = Math.max(gt.scale || 1, 1);
            gt.scale = targetScale;
            // v0.5.7: smooth animated centring (deeplink inside the same
            // scheme glides to the block instead of an instant jump)
            const tx = rect.width / 2 - node.x * targetScale;
            const ty = rect.height / 2 - node.y * targetScale;
            renderGraph();
            animateGraphCamera(w, tx, ty, targetScale, 600);
          }
          deeplinkHighlight = { id: node.id };
          renderGraph();
          renderGantt();
          setTimeout(() => {
            if (deeplinkHighlight && deeplinkHighlight.id === node.id) {
              deeplinkHighlight = null;
              renderGraph();
            }
          }, 6000);
        } else {
          renderGraph();
          renderGantt();
        }
        updatePanel();
      };

      // ---------- copy block deeplink (properties panel) ----------
      window.copyBlockDeeplink = function () {
        const w = ws();
        if (!w) return;
        if (selectedNodes.length !== 1) return;
        const node = getSelectedNode();
        if (!node) return;
        const paths = window.vpWorkspacePaths || {};
        const p = paths[w.wsId];
        if (!p) {
          showToast("Сначала сохраните схему в файл (*.gmem), чтобы получить диплинк", 4500);
          return;
        }
        const url = buildBlockDeeplinkUrl(p, node.id, null);
        navigator.clipboard.writeText(url).then(
          () => showToast("Ссылка на блок скопирована в буфер обмена"),
          () => showToast("Не удалось скопировать ссылку"),
        );
      };

      // ==================== EVENT LISTENERS ====================
      function setupEventListeners() {
        const svg = document.getElementById("graph-svg");

        document.addEventListener("mousemove", (e) => {
          // Update ghost cursor position
          if (ghostActive && !draggingNode) {
            const pos = getGraphPos(e);
            ghostCursorPos = pos;
            renderGhostLayer();
          }

          if (draggingNode) {
            const gt = ws().graphTransform;
            const w = ws();
            if (draggingNode.isSubgraph) {
              const pos = getGraphPos(e);
              const dx = pos.x - dragOffset.x;
              const dy = pos.y - dragOffset.y;
              dragOffset.x = pos.x;
              dragOffset.y = pos.y;
              if (dx !== 0 || dy !== 0) dragMoved = true;
              const sg = getSubgraphById(draggingNode.id);
              if (sg) {
                sg.nodeIds.forEach((nid) => {
                  const n = getNodeById(nid);
                  if (n) {
                    n.x += dx;
                    n.y += dy;
                  }
                });
              }
            } else {
              // v0.5.7: scope-aware — the pointer position is resolved in
              // the coordinate space of the scheme owning the dragged node
              const spos = schemePosForNodeObj(draggingNode, e);
              let nx = spos.x - dragOffset.x;
              let ny = spos.y - dragOffset.y;

              if (gridSnap) {
                nx = Math.round(nx / 5) * 5;
                ny = Math.round(ny / 5) * 5;
              }

              if (magneticSnap) {
                const tol = 5;
                snapGuideLines = []; // clear guides
                // v0.5.7: snap only against nodes of the same scheme
                const dragScope = schemeScopeOfNodeObj(draggingNode);
                const scopeNodes = dragScope ? dragScope.data.nodes : w.nodes;
                for (let n of scopeNodes) {
                  if (n.id !== draggingNode.id && !selectedNodes.includes(n.id) && !n.isNew) {
                    if (Math.abs(nx - n.x) < tol) {
                      nx = n.x;
                      // v0.5.9: carry the scope so renderSnapGuides can map the
                      // scheme-local coordinate onto the assembly canvas (before
                      // this the dashed guide was drawn with the frame offset)
                      snapGuideLines.push({ axis: 'x', value: n.x, scope: dragScope });
                    }
                    if (Math.abs(ny - n.y) < tol) {
                      ny = n.y;
                      snapGuideLines.push({ axis: 'y', value: n.y, scope: dragScope });
                    }
                  }
                }
              }
              renderSnapGuides();

              // Ctrl+drag: check if copy should be activated BEFORE moving the node
              if (ctrlDragSource && !ctrlDragActivated) {
                // Don't move the original node - just calculate distance from cursor to original position
                const cdx = nx - ctrlDragOrigPos.x;
                const cdy = ny - ctrlDragOrigPos.y;
                const dist = Math.sqrt(cdx * cdx + cdy * cdy);

                if (dist >= CTRL_DRAG_THRESHOLD) {
                  // Create the copy
                  ctrlDragActivated = true;
                  const srcNode = ctrlDragSource;

                  // v0.5.7: a copy of a frame block stays in ITS scheme
                  const copyScope = schemeScopeOfNodeObj(srcNode);
                  const copyData = copyScope ? copyScope.data : w;
                  const nextId = () =>
                    copyScope ? nextScopedSchemeId(copyData, "n") : "n" + w.nextId++;

                  // If multiple nodes are selected, copy all
                  const nodesToCopy = selectedNodes.includes(srcNode.id) && selectedNodes.length > 1
                    ? (selectedNodeRefs.length === selectedNodes.length
                        ? selectedNodeRefs.slice()
                        : selectedNodes.map(id => getNodeById(id)))
                    : [srcNode];

                  const copyMap = {};
                  nodesToCopy.forEach(n => {
                    // v0.5.7: deep-enough clone (todos + attachments must not
                    // be shared with the source block)
                    const newNode = cloneBlockForCopy(n);
                    newNode.id = nextId();
                    newNode.name = n.name + " (копия)";
                    newNode.x = n.id === srcNode.id ? nx : n.x + (nx - ctrlDragOrigPos.x);
                    newNode.y = n.id === srcNode.id ? ny : n.y + (ny - ctrlDragOrigPos.y);
                    newNode.subgraphId = null;
                    // Remove deprecated fields if they exist
                    delete newNode.w;
                    delete newNode.h;
                    delete newNode.textColor;
                    delete newNode.highlightColors;
                    copyData.nodes.push(newNode);
                    copyMap[n.id] = newNode;
                  });
                  if (copyScope && copyScope.frame) {
                    copyScope.frame.unsaved = true;
                    normalizeFrameGeometry(copyScope.frame);
                  }

                  selectedNodes = Object.values(copyMap).map(n => n.id);
                  selectedNodeRefs = Object.values(copyMap);
                  ctrlDragCopy = copyMap[srcNode.id];
                  // v0.5.7: the properties panel keeps working with the block
                  // the copy was made from
                  ctrlDragPanelNode = {
                    source: srcNode,
                    copyId: ctrlDragCopy.id,
                    wsId: w.wsId,
                  };
                  draggingNode = ctrlDragCopy;
                  dragOffset.x = 0; dragOffset.y = 0;

                  // Remove glow from source
                  const srcG = findNodeGroupForNode(srcNode);
                  if (srcG) srcG.classList.remove("copy-source-glow");
                } else {
                  // Show glow on source - cursor is near original, no copy yet
                  const srcG = findNodeGroupForNode(ctrlDragSource);
                  if (srcG && !srcG.classList.contains("copy-source-glow")) {
                    srcG.classList.add("copy-source-glow");
                  }
                  // Don't move the original node - it stays in place
                  renderGraph();
                  return;
                }
              }

              // Normal drag: move the node (or the copy if ctrl+drag was activated)
              const dx = nx - draggingNode.x;
              const dy = ny - draggingNode.y;
              if (dx !== 0 || dy !== 0) dragMoved = true;

              // Move the dragged node
              draggingNode.x = nx;
              draggingNode.y = ny;

              // Also move all other selected nodes by the same delta
              if (selectedNodes.length > 1 && selectedNodes.includes(draggingNode.id)) {
                selectedNodes.forEach((nid, ni) => {
                  if (nid !== draggingNode.id) {
                    // v0.5.7: resolve via refs — ids can repeat in frames
                    const n = selectedNodeRefs[ni] || getNodeById(nid);
                    if (n) {
                      let snx = n.x + dx;
                      let sny = n.y + dy;
                      if (gridSnap) {
                        snx = Math.round(snx / 5) * 5;
                        sny = Math.round(sny / 5) * 5;
                      }
                      n.x = snx;
                      n.y = sny;
                    }
                  }
                });
              }

              // v0.5.13: движок раскладки — родитель тянет свои группы
              // (v0.6.0b: неявные группы удалены, свободные блоки двигаются поодиночке)
              if (window.VPLayout && !draggingNode.isSubgraph) {
                try { VPLayout.drag.onNodeMove(draggingNode, dx, dy, selectedNodes); } catch (err) { /* ignore */ }
                // v0.5.15: жест 3 — наведение тащимого блока на материнский
                // после удержания показывает пиктограммы привязки (без
                // движения мыши тоже — внутренний таймер)
                try { VPLayout.dragBind.onDragMove(draggingNode); } catch (err) { /* ignore */ }
              }
            }
            renderGraph();
          }
          if (connectingNode && tempEdgeEnd) {
            const pos = getGraphPos(e);
            tempEdgeEnd.x = pos.x;
            tempEdgeEnd.y = pos.y;
            renderTempEdge();
            highlightConnectTarget(e);

            // Check cancel zone (back to source)
            // v0.5.7: scope-aware — for a frame block the source bounds
            // and the pointer are compared in the frame coordinate space
            const srcNode = connectSourceNode || getNodeById(connectingNode);
            if (srcNode) {
              const srcScope = schemeScopeOfNodeObj(srcNode);
              const spos = srcScope && srcScope.frame
                ? asmContentPoint(srcScope.frame, pos.x, pos.y)
                : pos;
              const srcBounds = getNodeBounds(srcNode);
              const cancelInflate = 30;
              const inCancelZone = spos.x >= srcBounds.x - cancelInflate && spos.x <= srcBounds.x + srcBounds.w + cancelInflate &&
                                    spos.y >= srcBounds.y - cancelInflate && spos.y <= srcBounds.y + srcBounds.h + cancelInflate;
              const srcG = findNodeGroupForNode(srcNode);
              if (srcG) {
                if (inCancelZone) {
                  srcG.classList.add("cancel-target-glow");
                } else {
                  srcG.classList.remove("cancel-target-glow");
                }
              }
              // v0.5.13: жест привязки — удержание на исходном блоке
              // показывает пиктограммы паттернов и точки привязки
              if (window.VPLayout) {
                try { window.VPLayout.gesture.onConnectMove(e, srcNode); } catch (err) { /* ignore */ }
              }
            }
          }
        });

        document.addEventListener("mouseup", (e) => {
          if (draggingNode) {
            // Ctrl+drag cleanup
            if (ctrlDragSource && !ctrlDragActivated) {
              // Didn't move far enough - no copy was created, original stayed in place
              // No need to restore position since we didn't move it
            }
            if (ctrlDragSource) {
              const srcG = findNodeGroupForNode(ctrlDragSource);
              if (srcG) srcG.classList.remove("copy-source-glow");
              ctrlDragSource = null;
              ctrlDragCopy = null;
              ctrlDragActivated = false;
              ctrlDragOrigPos = null;
            }

            // Auto subgraph assignment: check if dropped node is inside a subgraph (only when auto-checkbox is on)
            const autoSubgraphCb = document.getElementById("auto-subgraph-cb");
            if (dragMoved && autoSubgraphCb && autoSubgraphCb.checked && draggingNode && !draggingNode.isSubgraph) {
              const w = ws();
              const node = draggingNode;
              // v0.5.7: scope-aware — subgraphs of the scheme owning the node
              const dropScope = schemeScopeOfNodeObj(node);
              const sgList = dropScope ? dropScope.data.subgraphs || [] : w.subgraphs;
              const nb = getNodeBounds(node);
              const ncx = nb.cx, ncy = nb.cy;
              let foundSg = null;
              for (const sg of sgList) {
                if (sg.collapsed) continue;
                if (sg.nodeIds.includes(node.id)) continue; // already in this subgraph
                // Compute subgraph bounding rect
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                sg.nodeIds.forEach(nid => {
                  const n = getNodeById(nid);
                  if (!n) return;
                  const b = getNodeBounds(n);
                  minX = Math.min(minX, b.x);
                  minY = Math.min(minY, b.y);
                  maxX = Math.max(maxX, b.x + b.w);
                  maxY = Math.max(maxY, b.y + b.h);
                });
                if (minX === Infinity) continue;
                const pad = 30;
                if (ncx >= minX - pad && ncx <= maxX + pad && ncy >= minY - pad - 25 && ncy <= maxY + pad) {
                  foundSg = sg;
                  break;
                }
              }
              if (foundSg) {
                addNodeToSubgraph(node.id, foundSg.id, node);
              } else if (node.subgraphId) {
                // Check if node was dragged OUT of its subgraph
                const sg = getSubgraphById(node.subgraphId);
                if (sg && !sg.collapsed) {
                  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                  sg.nodeIds.forEach(nid => {
                    const n = getNodeById(nid);
                    if (!n) return;
                    const b = getNodeBounds(n);
                    minX = Math.min(minX, b.x);
                    minY = Math.min(minY, b.y);
                    maxX = Math.max(maxX, b.x + b.w);
                    maxY = Math.max(maxY, b.y + b.h);
                  });
                  const pad = 30;
                  if (ncx < minX - pad || ncx > maxX + pad || ncy < minY - pad - 25 || ncy > maxY + pad) {
                    removeNodeFromSubgraph(node.id, node);
                  }
                }
              }
            }

            clearSnapGuides();
            // v0.5.15: жест 3 — отпускание тащимого блока на точке привязки
            // привязывает его (и выделенные вместе с ним) к группе материнского
            // блока. Проверяется ДО отчуждения/усыновления и tweak-логики.
            if (window.VPLayout && dragMoved && draggingNode && !draggingNode.isSubgraph) {
              let bindHandled = false;
              try { bindHandled = VPLayout.dragBind && VPLayout.dragBind.onDragUp(draggingNode); } catch (err) { /* ignore */ }
              if (bindHandled) {
                draggingNode = null;
                dragMoved = false;
                dragMovedFlagArmed = false;
                dragOrigPos = null;
                return;
              }
            }
            // v0.5.7: a block dragged out of its scheme (onto the assembly
            // canvas or into another frame) triggers the alienation flow
            if (dragMoved && draggingNode && !draggingNode.isSubgraph) {
              const wAsm = ws();
              if (wAsm && wAsm.kind === "assembly") {
                const srcScope = schemeScopeOfNodeObj(draggingNode);
                if (srcScope && srcScope.frame) {
                  const dropAbs = getGraphPos(e);
                  const srcFrame = srcScope.frame;
                  const targetFrame = asmFrameAt(dropAbs.x, dropAbs.y);
                  if (targetFrame !== srcFrame) {
                    const alienNode = draggingNode;
                    const orig = dragOrigPos || { x: alienNode.x, y: alienNode.y };
                    draggingNode = null;
                    dragMoved = false;
                    dragMovedFlagArmed = false;
                    dragOrigPos = null;
                    asmRequestAlienation(srcFrame, alienNode, targetFrame, dropAbs, orig);
                    return;
                  }
                  srcFrame.unsaved = true;
                  normalizeFrameGeometry(srcFrame);
                } else {
                  // v0.5.10: a ROOT block of the assembly dropped inside a
                  // frame contour triggers the ADOPTION flow — the block
                  // joins that scheme file (the reverse of alienation)
                  const dropAbs = getGraphPos(e);
                  const targetFrame = asmFrameAt(dropAbs.x, dropAbs.y);
                  if (targetFrame) {
                    const adoptNode = draggingNode;
                    const orig = dragOrigPos || { x: adoptNode.x, y: adoptNode.y };
                    draggingNode = null;
                    dragMoved = false;
                    dragMovedFlagArmed = false;
                    dragOrigPos = null;
                    asmRequestAdoption(adoptNode, targetFrame, dropAbs, orig);
                    return;
                  }
                }
              }
            }
            // v0.5.5: only a real drag marks the workspace unsaved
            if (dragMoved) markUnsaved();
            // v0.5.13: движок раскладки — tweak/отсоединение члена группы,
            // сброс на точку смены модификатора (жест 2)
            if (window.VPLayout && dragMoved && draggingNode && !draggingNode.isSubgraph) {
              try { VPLayout.drag.onNodeUp(draggingNode, true); } catch (err) { /* ignore */ }
            }
            draggingNode = null;
            dragMoved = false;
            dragMovedFlagArmed = false;
            dragOrigPos = null;
          }
          if (connectingNode) {
            // v0.5.13: жест привязки — отпускание на точке создаёт блок
            // в выбранной позиции группы (и связь от исходного блока)
            const srcNodeUp = connectSourceNode || getNodeById(connectingNode);
            if (window.VPLayout && srcNodeUp) {
              let handled = false;
              try { handled = VPLayout.gesture.onConnectUp(e, srcNodeUp); } catch (err) { /* ignore */ }
              if (handled) {
                connectingNode = null;
                tempEdgeEnd = null;
                connectSourcePort = null;
                connectSourceNode = null;
                removeTempEdge();
                clearConnectTargets();
                return;
              }
            }
            const wAsm = ws();
            const srcId = connectingNode;
            // v0.5.7: the source scheme is resolved by the node OBJECT
            // (identity) — ids can repeat between root and frame schemes
            const srcScope = connectSourceNode
              ? findSchemeScopeOfObj(connectSourceNode) || findSchemeScopeOfId(srcId)
              : findSchemeScopeOfId(srcId);
            const srcFrame = srcScope && srcScope.frame ? srcScope.frame : null;

            if (srcFrame) {
              // v0.5.7: the connection starts from a block inside a frame —
              // the FULL scheme machinery within its scheme (same as normal
              // *.gmem schemes); dropped outside its frame it becomes an
              // external assembly link (to a block / frame / root node).
              const pos = getGraphPos(e);
              const insideFrame =
                pos.x >= srcFrame.x && pos.x <= srcFrame.x + srcFrame.w &&
                pos.y >= srcFrame.y && pos.y <= srcFrame.y + srcFrame.h;
              const finishConnect = () => {
                connectingNode = null;
                tempEdgeEnd = null;
                connectSourcePort = null;
                connectSourceNode = null;
                removeTempEdge();
                clearConnectTargets();
              };
              if (!insideFrame) {
                const target = document.elementFromPoint(e.clientX, e.clientY);
                let hit = null;
                if (target && target.closest) {
                  const nodeG = target.closest(".node-group[data-node-id]");
                  const block = target.closest("[data-block-id]");
                  let fgEl = target.closest("[data-frame-id]");
                  while (fgEl && fgEl.parentElement) {
                    const outer = fgEl.parentElement.closest("[data-frame-id]");
                    if (outer) fgEl = outer;
                    else break;
                  }
                  if (nodeG && !nodeG.closest("[data-frame-id]")) {
                    // root node of the assembly
                    hit = { node: nodeG.getAttribute("data-node-id") };
                  } else if (block && fgEl) {
                    hit = {
                      frame: fgEl.getAttribute("data-frame-id"),
                      block: block.getAttribute("data-block-id"),
                    };
                  } else if (fgEl) {
                    hit = { frame: fgEl.getAttribute("data-frame-id"), block: null };
                  }
                }
                finishConnect();
                if (hit) {
                  asmCreateLink({ frame: srcFrame.id, block: srcId }, hit);
                } else {
                  renderGraph(); // dropped on empty canvas — just cancel
                }
                return;
              }
              // dropped inside its own scheme: connect to a block or
              // create a new block at the drop point (scheme coordinates)
              const cpos = asmContentPoint(srcFrame, pos.x, pos.y);
              const mx = cpos.x;
              const my = cpos.y;
              const d = srcScope.data;
              let targetNode = null;
              let minTargetDist = Infinity;
              for (const n of d.nodes || []) {
                if (n.id === srcId) continue;
                const b = getNodeBounds(n);
                const inflateX = b.w * 1.0;
                const inflateY = b.h * 1.0;
                if (
                  mx >= b.x - inflateX &&
                  mx <= b.x + b.w + inflateX &&
                  my >= b.y - inflateY &&
                  my <= b.y + b.h + inflateY
                ) {
                  const dist = Math.pow(mx - b.cx, 2) + Math.pow(my - b.cy, 2);
                  if (dist < minTargetDist) {
                    minTargetDist = dist;
                    targetNode = n;
                  }
                }
              }
              // Cancel zone (back to source)
              const srcNode = (d.nodes || []).find((n) => n.id === srcId);
              if (srcNode) {
                const srcBounds = getNodeBounds(srcNode);
                const cancelInflate = 30;
                const inCancelZone =
                  mx >= srcBounds.x - cancelInflate && mx <= srcBounds.x + srcBounds.w + cancelInflate &&
                  my >= srcBounds.y - cancelInflate && my <= srcBounds.y + srcBounds.h + cancelInflate;
                if (inCancelZone) {
                  finishConnect();
                  renderGraph();
                  return;
                }
              }
              if (targetNode) {
                const srcNodeRef = connectSourceNode;
                finishConnect();
                addEdge(srcId, targetNode.id, srcNodeRef, targetNode);
              } else {
                finishConnect();
                showNewNodeFromConnectionModal(srcId, mx, my, srcFrame);
              }
              return;
            }

            // v0.5.5: in an assembly a connection dragged from a root node
            // onto a frame block (or a frame body) creates an external link
            if (wAsm && wAsm.kind === "assembly") {
              const target = document.elementFromPoint(e.clientX, e.clientY);
              let hit = null;
              if (target && target.closest) {
                let nodeG = target.closest(".node-group[data-node-id]");
                const block = target.closest("[data-block-id]");
                // v0.5.6: a .node-group inside a frame is a FRAME BLOCK,
                // not a root node — treat it as a block target
                if (nodeG && nodeG.closest("[data-frame-id]")) nodeG = null;
                if (!nodeG && block) {
                  let fgEl = block.closest("[data-frame-id]");
                  while (fgEl && fgEl.parentElement) {
                    const outer = fgEl.parentElement.closest("[data-frame-id]");
                    if (outer) fgEl = outer;
                    else break;
                  }
                  if (fgEl) {
                    hit = {
                      frame: fgEl.getAttribute("data-frame-id"),
                      block: block.closest("[data-block-id]") &&
                        block.closest("[data-block-id]").getAttribute("data-block-id"),
                    };
                  }
                }
              }
              if (hit) {
                const from = { node: srcId };
                connectingNode = null;
                tempEdgeEnd = null;
                connectSourcePort = null;
                connectSourceNode = null;
                removeTempEdge();
                clearConnectTargets();
                asmCreateLink(from, hit);
                return;
              }
            }
            const pos = getGraphPos(e);
            const mx = pos.x;
            const my = pos.y;
            const w = ws();
            let targetNode = null;
            let minTargetDist = Infinity;
            for (const n of w.nodes) {
              if (n.id === connectingNode) continue;
              const b = getNodeBounds(n);
              const inflateX = b.w * 1.0;
              const inflateY = b.h * 1.0;
              if (
                mx >= b.x - inflateX &&
                mx <= b.x + b.w + inflateX &&
                my >= b.y - inflateY &&
                my <= b.y + b.h + inflateY
              ) {
                const dist = Math.pow(mx - b.cx, 2) + Math.pow(my - b.cy, 2);
                if (dist < minTargetDist) {
                  minTargetDist = dist;
                  targetNode = n;
                }
              }
            }

            // Check if connection is dragged back to source (cancel zone)
            const srcNode = getNodeById(connectingNode);
            if (srcNode) {
              const srcBounds = getNodeBounds(srcNode);
              const cancelInflate = 30;
              const inCancelZone = mx >= srcBounds.x - cancelInflate && mx <= srcBounds.x + srcBounds.w + cancelInflate &&
                                    my >= srcBounds.y - cancelInflate && my <= srcBounds.y + srcBounds.h + cancelInflate;
              if (inCancelZone) {
                // Cancel - connection dragged back to source
                connectingNode = null;
                tempEdgeEnd = null;
                connectSourcePort = null;
                connectSourceNode = null;
                removeTempEdge();
                clearConnectTargets();
                renderGraph();
                return;
              }
            }

            if (targetNode) {
              addEdge(connectingNode, targetNode.id, connectSourceNode, targetNode);
              connectingNode = null;
              tempEdgeEnd = null;
              connectSourcePort = null;
              connectSourceNode = null;
              removeTempEdge();
              clearConnectTargets();
            } else {
              // Dropped on empty area - create new node with modal
              const sourceId = connectingNode;
              const dropX = mx;
              const dropY = my;

              connectingNode = null;
              tempEdgeEnd = null;
              connectSourcePort = null;
              connectSourceNode = null;
              removeTempEdge();
              clearConnectTargets();

              showNewNodeFromConnectionModal(sourceId, dropX, dropY);
            }
          }
        });

        svg.addEventListener("mousedown", (e) => {
          // If ghost mode is active, don't start panning — user is about to paste
          if (ghostActive && e.button === 0) {
            return;
          }
          if (
            e.button === 0 &&
            e.target.closest("svg") === svg &&
            !e.target.closest(".node-group") &&
            !e.target.closest(".edge-hitarea") &&
            !e.target.closest(".edge-label-group") &&
            !e.target.closest(".subgraph-rect") &&
            !e.target.closest(".collapse-btn") &&
            !e.target.closest(".edge-arrow-zone") &&
            !e.target.closest("#add-node-area") &&
            !e.target.closest("#zoom-controls") &&
            // v0.5.13: клик по пиктограмме привязки — не панорама и не рамка
            !e.target.closest(".vp-lay-pict") &&
            !e.target.closest(".vp-lay-point")
          ) {
            if (e.shiftKey) {
              // Start area selection
              e.preventDefault();
              const startGraphPos = getGraphPos(e);
              selectionRect = { startX: startGraphPos.x, startY: startGraphPos.y };

              const selRectEl = document.createElementNS("http://www.w3.org/2000/svg", "rect");
              selRectEl.id = "selection-rect";
              selRectEl.setAttribute("x", startGraphPos.x);
              selRectEl.setAttribute("y", startGraphPos.y);
              selRectEl.setAttribute("width", 0);
              selRectEl.setAttribute("height", 0);
              document.getElementById("edge-controls-layer").appendChild(selRectEl);

              const onMove = (ev) => {
                const curPos = getGraphPos(ev);
                const x = Math.min(startGraphPos.x, curPos.x);
                const y = Math.min(startGraphPos.y, curPos.y);
                const w = Math.abs(curPos.x - startGraphPos.x);
                const h = Math.abs(curPos.y - startGraphPos.y);
                selRectEl.setAttribute("x", x);
                selRectEl.setAttribute("y", y);
                selRectEl.setAttribute("width", w);
                selRectEl.setAttribute("height", h);
              };

              const onUp = (ev) => {
                document.removeEventListener("mousemove", onMove);
                document.removeEventListener("mouseup", onUp);

                const curPos = getGraphPos(ev);
                const x1 = Math.min(startGraphPos.x, curPos.x);
                const y1 = Math.min(startGraphPos.y, curPos.y);
                const x2 = Math.max(startGraphPos.x, curPos.x);
                const y2 = Math.max(startGraphPos.y, curPos.y);

                // Select all nodes overlapping the rectangle (not just fully contained)
                const w = ws();
                const nodesInRect = w.nodes.filter(n => {
                  const b = getNodeBounds(n);
                  // AABB overlap check: nodes partially within the rect are also selected
                  return b.x < x2 && (b.x + b.w) > x1 && b.y < y2 && (b.y + b.h) > y1;
                });

                // v0.5.8: in an assembly the rectangle also captures blocks of
                // the schemes on the field (frame content coordinates are
                // converted to the common canvas space) — the unified engine
                // treats them like any other blocks; each is deleted/moved in
                // its own scheme
                if (w.kind === "assembly") {
                  const visit = (frames) => {
                    (frames || []).forEach((fr) => {
                      if (fr.collapsed || !fr.data) return;
                      const ox = fr.x + ASM_PAD - (fr._ox || 0);
                      const oy = fr.y + ASM_HDR + ASM_PAD - (fr._oy || 0);
                      (fr.data.nodes || []).forEach((n) => {
                        const b = getNodeBounds(n);
                        const ax = b.x + ox;
                        const ay = b.y + oy;
                        if (ax < x2 && ax + b.w > x1 && ay < y2 && ay + b.h > y1) {
                          nodesInRect.push(n);
                        }
                      });
                    });
                  };
                  visit(w.frames);
                }

                selectedNodes = nodesInRect.map(n => n.id);
                selectedNodeRefs = nodesInRect.slice();
                selectedEdge = null;
                selectedEdgeRef = null;
                selectedSubgraph = null;
                selectedSubgraphRef = null;

                selRectEl.remove();
                selectionRect = null;

                renderGraph();
                renderGantt();
                updatePanel();
                updateSelectionInfo();
                updateSubgraphButton();
              };

              document.addEventListener("mousemove", onMove);
              document.addEventListener("mouseup", onUp);
            } else {
              // Existing panning behavior
              const startX = e.clientX,
                startY = e.clientY;
              const startTx = ws().graphTransform.x,
                startTy = ws().graphTransform.y;
              const onMove = (ev) => {
                ws().graphTransform.x = startTx + (ev.clientX - startX);
                ws().graphTransform.y = startTy + (ev.clientY - startY);
                renderGraph();
              };
              const onUp = () => {
                document.removeEventListener("mousemove", onMove);
                document.removeEventListener("mouseup", onUp);
              };
              document.addEventListener("mousemove", onMove);
              document.addEventListener("mouseup", onUp);
            }
          }
        });

        svg.addEventListener("click", (e) => {
          // If ghost mode is active, paste blocks at click position
          if (ghostActive && ghostBlocks) {
            if (
              !e.target.closest("#add-node-area") &&
              !e.target.closest("#zoom-controls")
            ) {
              const pos = getGraphPos(e);
              pasteGhostBlocks(pos.x, pos.y);
              return;
            }
          }
          if (
            !e.target.closest(".ghost-node") &&
            !e.target.closest(".node-group") &&
            !e.target.closest(".edge-hitarea") &&
            !e.target.closest(".edge-label-group") &&
            !e.target.closest(".edge-arrow-zone") &&
            !e.target.closest(".subgraph-rect") &&
            !e.target.closest(".collapse-btn") &&
            !e.target.closest("#add-node-area") &&
            !e.target.closest("#zoom-controls")
          ) {
            clearSelection();
          }
        });

        svg.addEventListener(
          "wheel",
          (e) => {
            e.preventDefault();
            const gt = ws().graphTransform;
            const rect = svg.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            const factor = e.deltaY < 0 ? 1.1 : 0.9;
            const newScale = Math.max(0.1, Math.min(5, gt.scale * factor));
            const ratio = newScale / gt.scale;
            gt.x = mx - (mx - gt.x) * ratio;
            gt.y = my - (my - gt.y) * ratio;
            gt.scale = newScale;
            renderGraph();
            saveState();
          },
          { passive: false },
        );

        document.addEventListener("click", (e) => {
          document.getElementById("context-menu").style.display = "none";
          if (_popupRebuilding) return;
          const popup = document.getElementById("note-popup");
          if (
            popup.style.display === "block" &&
            !popup.contains(e.target) &&
            !e.target.closest(".info-btn")
          ) {
            closeNotePopup();
          }
        });

        // Header buttons
        document.getElementById("btn-new-ws").onclick = () => {
          // Save chat of current workspace before switching
          if (typeof saveChatHistory === 'function') saveChatHistory();
          state.workspaces.push(newWorkspace());
          state.activeWsIndex = state.workspaces.length - 1;
          selectedNodes = [];
          selectedNodeRefs = [];
          renderTabs();
          renderGraph();
          renderGantt();
          clearSelection();
          saveState();
          // Load (empty) chat for the new workspace
          if (typeof loadChatHistory === 'function') loadChatHistory();
        };

        // v0.5.5: "Create assembly" toolbar button
        const btnNewAsm = document.getElementById("btn-new-asm");
        if (btnNewAsm) {
          btnNewAsm.onclick = () => {
            const asm = window.vpCreateAssembly();
            showToast("Создана сборка: " + asm.name);
          };
        }

        document.getElementById("btn-save-ws").onclick = () => {
          saveWorkspaceToDisk(false);
        };

        const btnSaveAs = document.getElementById("btn-save-as-ws");
        if (btnSaveAs && fsAccessSupported) {
          btnSaveAs.style.display = "";
          btnSaveAs.onclick = () => {
            saveWorkspaceToDisk(true);
          };
        }

        document.getElementById("btn-load-ws").onclick = () => {
          // v0.5.7: the "Открыть" button shows the SAME recent-files window
          // that opens on app start (with «Обзор...» for a disk file)
          if (typeof window.showStartupDialog === "function" && window.vpNative) {
            window.showStartupDialog();
          } else {
            openWorkspaceFromDisk();
          }
        };

        document.getElementById("file-input").onchange = (e) => {
          const file = e.target.files[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = (ev) => {
            try {
              const data = JSON.parse(ev.target.result);
              if (data.nodes) {
                // Assign IDs to nodes that don't have them (auto n1, n2, ... based on position)
                let nextNodeNum = 1;
                const idxToNodeId = {}; // 1-based index -> nodeId
                const nodes = (data.nodes || []).map((n, i) => {
                  // If node has no id, auto-generate from position
                  if (!n.id) {
                    n.id = "n" + nextNodeNum;
                  }
                  // Track index-based mapping for compact connection format
                  idxToNodeId[i + 1] = n.id;
                  // Also track n-prefix index (n1=1, n2=2, etc.)
                  const idNumMatch = n.id.match(/^n(\d+)$/);
                  if (idNumMatch) {
                    const num = parseInt(idNumMatch[1]);
                    idxToNodeId[num] = n.id;
                    nextNodeNum = Math.max(nextNodeNum, num + 1);
                  } else {
                    nextNodeNum++;
                  }
                  return normalizeNode(n);
                });

                // Resolve numeric subgraphId references in nodes
                nodes.forEach(n => {
                  if (n.subgraphId && typeof n.subgraphId === "number") {
                    n.subgraphId = "sg" + n.subgraphId;
                  }
                });

                // Parse edges: support connections (string or object) and old edges format
                let edges;
                if (data.connections && Array.isArray(data.connections)) {
                  edges = data.connections.map((c, i) => {
                    if (typeof c === "string") {
                      const edge = connectionStringToEdge(c, i);
                      // Resolve numeric indices to node ids
                      const resolveRef = (ref) => {
                        if (idxToNodeId[ref]) return idxToNodeId[ref];
                        if (ref.startsWith("n")) return ref; // already a node id
                        return ref;
                      };
                      edge.from = resolveRef(edge.from);
                      edge.to = resolveRef(edge.to);
                      return edge;
                    }
                    return normalizeEdge({...c});
                  });
                } else if (data.edges && Array.isArray(data.edges)) {
                  edges = data.edges.map(e => normalizeEdge({...e}));
                } else {
                  edges = [];
                }

                // Resolve subgraphs - support numeric nodeIds (compact format)
                const subgraphs = (data.subgraphs || []).map((s, i) => {
                  if (!s.id) s.id = "sg" + (i + 1);
                  // Resolve numeric nodeIds to actual node ids
                  if (s.nodeIds) {
                    s.nodeIds = s.nodeIds.map(nid => {
                      if (typeof nid === "number" && idxToNodeId[nid]) return idxToNodeId[nid];
                      return nid;
                    });
                  }
                  return normalizeSubgraph(s);
                });

                // Reconstruct subgraphId for nodes from subgraph.nodeIds
                subgraphs.forEach(sg => {
                  if (sg.nodeIds) {
                    sg.nodeIds.forEach(nid => {
                      const n = nodes.find(nd => nd.id === nid);
                      if (n) n.subgraphId = sg.id;
                    });
                  }
                });

                const newWs = {
                  wsId: generateWsId(),
                  name: file.name.replace(".json", ""),
                  nodes: nodes,
                  edges: edges,
                  subgraphs: subgraphs,
                  nextId: 1,
                  unsaved: false,
                  graphTransform: data.graphTransform || {
                    x: 0,
                    y: 0,
                    scale: 1,
                  },
                  ganttConfig: Object.assign({
                    startDate: new Date().toISOString().split("T")[0],
                    endDate: new Date(Date.now() + 30 * 86400000)
                      .toISOString()
                      .split("T")[0],
                    zoom: 1,
                    scrollY: 0,
                    weekStart: 1,
                    weekendDays: [0, 6],
                    weekendsEnabled: true, // v0.6.5
                    timeMode: "dates",
                  }, data.ganttConfig || {}),
                };
                // Auto-compute nextId from existing IDs
                computeNextId(newWs);

                state.workspaces.push(newWs);
                state.activeWsIndex = state.workspaces.length - 1;
                selectedNodes = [];
                selectedNodeRefs = [];
                renderTabs();
                renderGraph();
                renderGantt();
                clearSelection();
                saveState();
                // Load (empty) chat for the imported workspace
                if (typeof loadChatHistory === 'function') loadChatHistory();
              }
            } catch (err) {
              alert("Ошибка загрузки: " + err.message);
            }
          };
          reader.readAsText(file);
          e.target.value = "";
        };

        // v0.6.5: на месте переключателя темы — общее меню настроек
        document.getElementById("app-settings-btn").onclick = () => openAppSettings();

        document.getElementById("btn-undo").onclick = () => undo();
        document.getElementById("btn-redo").onclick = () => redo();

        document.getElementById("btn-json-editor").onclick = () => openJsonEditor();
        // v0.6.5: кнопка «Обновить» — пересчёт групп раскладки;
        // Ctrl+клик — отладочное меню движка раскладки (раньше была
        // отдельная кнопка #btn-layout-debug)
        const recalcGroupsBtn = document.getElementById("btn-recalc-groups");
        if (recalcGroupsBtn) {
          recalcGroupsBtn.onclick = (e) => {
            if (e && e.ctrlKey) {
              if (window.VPLayout) window.VPLayout.openDebugMenu();
              return;
            }
            recalcLayoutGroupsAction();
          };
        }
        // v0.6.5: обработчики полей меню настроек
        setupAppSettingsControls();

        document.addEventListener("keydown", (e) => {
          if (e.key === "Delete" || e.key === "Backspace") {
            if (
              document.activeElement.tagName === "INPUT" ||
              document.activeElement.tagName === "TEXTAREA"
            )
              return;
            // Don't delete blocks when popup is open
            const popup = document.getElementById("note-popup");
            if (popup && popup.style.display === "block") return;
            if (selectedNodes.length > 0) {
              deleteSelectedNodes();
              e.preventDefault();
            } else if (selectedEdge) {
              deleteEdge(selectedEdge, selectedEdgeRef);
              e.preventDefault();
            } else if (selectedSubgraph) {
              deleteSubgraph(selectedSubgraph, selectedSubgraphRef);
              e.preventDefault();
            }
          }
          if (e.ctrlKey && e.code === "KeyS") {
            e.preventDefault();
            saveWorkspaceToDisk(e.shiftKey);
          }
          if (e.ctrlKey && e.code === "KeyZ") {
            if (document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
              e.preventDefault();
              undo();
            }
          }
          if (e.ctrlKey && e.code === "KeyY") {
            if (document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
              e.preventDefault();
              redo();
            }
          }
          // v0.5.7: Ctrl+F — jump to the search field with a visible flash
          if ((e.ctrlKey || e.metaKey) && e.code === "KeyF") {
            e.preventDefault();
            const searchInput = document.getElementById("search-input");
            if (searchInput) {
              searchInput.focus();
              searchInput.select();
              const cont = document.getElementById("search-container");
              if (cont) {
                cont.classList.remove("search-flash");
                void cont.offsetWidth; // restart the CSS animation
                cont.classList.add("search-flash");
                clearTimeout(cont._searchFlashTimer);
                cont._searchFlashTimer = setTimeout(
                  () => cont.classList.remove("search-flash"),
                  1500,
                );
              }
            }
          }
          if (e.ctrlKey && e.code === "KeyC") {
            if (document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA") {
              if (selectedNodes.length > 0) {
                e.preventDefault();
                copySelectedToClipboard();
              }
            }
          }
          if (e.key === "Escape") {
            if (ghostActive) {
              cancelGhostMode();
            }
          }
        });

        document
          .getElementById("gantt-start")
          .addEventListener("change", (e) => {
            ws().ganttConfig.startDate = e.target.value;
            markUnsaved();
            renderGantt();
            saveState();
          });
        document.getElementById("gantt-end").addEventListener("change", (e) => {
          ws().ganttConfig.endDate = e.target.value;
          markUnsaved();
          renderGantt();
          saveState();
        });

        window.addEventListener("beforeunload", () => {
          saveState();
        });
      }

      // ==================== GHOST BLOCKS (Ctrl+C/V) ====================

      function copySelectedToClipboard() {
        const w = ws();
        if (selectedNodes.length === 0) return;

        const nodes = selectedNodes.map(id => getNodeById(id)).filter(Boolean);
        if (nodes.length === 0) return;

        // Collect edges between selected nodes
        const selectedSet = new Set(selectedNodes);
        const edges = w.edges.filter(e =>
          selectedSet.has(e.from) && selectedSet.has(e.to)
        );

        clipboardData = {
          // v0.5.7: deep-enough clone (attachments must not be shared with
          // the originals) + edge notePos cloned too
          nodes: nodes.map(n => cloneBlockForCopy(n)),
          edges: edges.map(e => ({ ...e, notePos: e.notePos ? { ...e.notePos } : undefined })),
        };

        // Immediately activate ghost mode
        ghostBlocks = clipboardData;
        ghostActive = true;
        // Initialize ghost cursor to center of selected nodes
        let avgX = 0, avgY = 0;
        nodes.forEach(n => { avgX += n.x; avgY += n.y; });
        ghostCursorPos = { x: avgX / nodes.length, y: avgY / nodes.length };
        renderGhostLayer();
      }

      function cancelGhostMode() {
        ghostActive = false;
        ghostBlocks = null;
        ghostCursorPos = null;
        const ghostLayer = document.getElementById("ghost-layer");
        if (ghostLayer) ghostLayer.innerHTML = "";
      }

      function pasteGhostBlocks(graphX, graphY) {
        if (!ghostBlocks || ghostBlocks.nodes.length === 0) return;
        const w = ws();

        // Calculate center of ghost nodes
        let minGX = Infinity, minGY = Infinity;
        ghostBlocks.nodes.forEach(n => {
          minGX = Math.min(minGX, n.x);
          minGY = Math.min(minGY, n.y);
        });

        // Create new nodes with offsets
        const idMap = {};
        const newNodes = [];
        ghostBlocks.nodes.forEach(n => {
          // v0.5.7: deep-enough clone (attachments must not be shared with
          // the clipboard originals)
          const newNode = cloneBlockForCopy(n);
          newNode.id = "n" + w.nextId++;
          newNode.x = n.x - minGX + graphX;
          newNode.y = n.y - minGY + graphY;
          newNode.subgraphId = null;
          delete newNode.textColor; delete newNode.highlightColors;
          if (newNode.shape !== "note") { delete newNode.w; delete newNode.h; }
          w.nodes.push(newNode);
          idMap[n.id] = newNode.id;
          newNodes.push(newNode);
        });

        // Create new edges between pasted nodes (preserve arrows, freeze
        // and the optional note position)
        ghostBlocks.edges.forEach(e => {
          if (idMap[e.from] && idMap[e.to]) {
            w.edges.push({
              id: "e" + w.nextId++,
              from: idMap[e.from],
              to: idMap[e.to],
              label: e.label || "",
              arrowStart: e.arrowStart || "none",
              arrowEnd: e.arrowEnd === "none" ? "none" : "arrow",
              freeze: e.freeze === true,
              ...(e.notePos ? { notePos: { ...e.notePos } } : {}),
            });
          }
        });

        // Select the newly pasted nodes
        selectedNodes = Object.values(idMap);
        // v0.5.7: fixed ReferenceError — collect the created node objects
        selectedNodeRefs = newNodes.slice();
        selectedEdge = null;
        selectedEdgeRef = null;
        selectedSubgraph = null;
        selectedSubgraphRef = null;

        cancelGhostMode();
        markUnsaved();
        renderGraph();
        updatePanel();
      }

      function renderGhostLayer() {
        const ghostLayer = document.getElementById("ghost-layer");
        if (!ghostLayer) return;
        ghostLayer.innerHTML = "";

        if (!ghostActive || !ghostBlocks || !ghostCursorPos) return;

        const w = ws();
        const nodes = ghostBlocks.nodes;
        if (nodes.length === 0) return;

        // Calculate center offset of ghost nodes relative to cursor
        let minGX = Infinity, minGY = Infinity;
        nodes.forEach(n => {
          minGX = Math.min(minGX, n.x);
          minGY = Math.min(minGY, n.y);
        });

        nodes.forEach(n => {
          const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
          g.setAttribute("class", "node-group ghost-node");
          const gx = n.x - minGX + ghostCursorPos.x;
          const gy = n.y - minGY + ghostCursorPos.y;
          g.setAttribute("transform", `translate(${gx},${gy})`);

          const shape = n.shape || "rect";
          if (shape === "note") {
            const nw = n.w || 160, nh = n.h || 100;
            const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            rect.setAttribute("x", 0);
            rect.setAttribute("y", 0);
            rect.setAttribute("width", nw);
            rect.setAttribute("height", nh);
            rect.setAttribute("class", "node-shape");
            g.appendChild(rect);
          } else if (shape === "cir") {
            const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            circle.setAttribute("cx", 0);
            circle.setAttribute("cy", 0);
            circle.setAttribute("r", Math.max(NODE_W, NODE_H)/2);
            circle.setAttribute("class", "node-shape");
            g.appendChild(circle);
          } else if (shape === "dia") {
            const poly = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
            const hw = NODE_W/2, hh = NODE_H/2;
            poly.setAttribute("points", `0,${-hh} ${hw},0 0,${hh} ${-hw},0`);
            poly.setAttribute("class", "node-shape");
            g.appendChild(poly);
          } else if (shape === "hex") {
            const poly = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
            const hw = NODE_W/2, hh = NODE_H/2;
            poly.setAttribute("points", `${-hw*0.7},${-hh} ${hw*0.7},${-hh} ${hw},0 ${hw*0.7},${hh} ${-hw*0.7},${hh} ${-hw},0`);
            poly.setAttribute("class", "node-shape");
            g.appendChild(poly);
          } else if (shape === "par") {
            const poly = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
            const hw = NODE_W/2, hh = NODE_H/2;
            poly.setAttribute("points", `${-hw+10},${-hh} ${hw},${-hh} ${hw-10},${hh} ${-hw},${hh}`);
            poly.setAttribute("class", "node-shape");
            g.appendChild(poly);
          } else if (shape === "sta") {
            const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            rect.setAttribute("x", -NODE_W/2);
            rect.setAttribute("y", -NODE_H/2);
            rect.setAttribute("width", NODE_W);
            rect.setAttribute("height", NODE_H);
            rect.setAttribute("rx", NODE_H/2);
            rect.setAttribute("ry", NODE_H/2);
            rect.setAttribute("class", "node-shape");
            g.appendChild(rect);
          } else {
            // rect, rnd
            const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            rect.setAttribute("x", -NODE_W/2);
            rect.setAttribute("y", -NODE_H/2);
            rect.setAttribute("width", NODE_W);
            rect.setAttribute("height", NODE_H);
            if (shape === "rnd") {
              rect.setAttribute("rx", 8);
              rect.setAttribute("ry", 8);
            }
            rect.setAttribute("class", "node-shape");
            g.appendChild(rect);
          }

          // Name text
          const txt = document.createElementNS("http://www.w3.org/2000/svg", "text");
          txt.setAttribute("class", "node-text");
          txt.setAttribute("text-anchor", "middle");
          txt.setAttribute("dominant-baseline", "central");
          txt.setAttribute("y", shape === "note" ? "0" : "0");
          txt.textContent = n.name || "";
          g.appendChild(txt);

          ghostLayer.appendChild(g);
        });
      }

      // ==================== SNAP GUIDE LINES ====================

      function renderSnapGuides() {
        const guidesLayer = document.getElementById("snap-guides-layer");
        if (!guidesLayer) return;
        guidesLayer.innerHTML = "";

        if (snapGuideLines.length === 0) return;

        const gt = ws().graphTransform;
        const svg = document.getElementById("graph-svg");
        const svgRect = svg.getBoundingClientRect();
        const invS = 1 / gt.scale;
        const viewLeft = -gt.x * invS;
        const viewTop = -gt.y * invS;
        const viewRight = viewLeft + svgRect.width * invS;
        const viewBottom = viewTop + svgRect.height * invS;

        snapGuideLines.forEach(guide => {
          // v0.5.9: a guide value is expressed in the coordinate space of the
          // scheme owning the snapped node — map it onto the assembly canvas
          // coordinates (root scheme values pass through unchanged)
          let v = guide.value;
          if (guide.scope && guide.scope.frame) {
            const p = schemeAbsPointForScope(guide.scope, guide.value, guide.value);
            v = guide.axis === 'x' ? p.x : p.y;
          }
          const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
          line.setAttribute("class", "snap-guide-line");
          if (guide.axis === 'x') {
            line.setAttribute("x1", v);
            line.setAttribute("y1", viewTop - 1000);
            line.setAttribute("x2", v);
            line.setAttribute("y2", viewBottom + 1000);
          } else {
            line.setAttribute("x1", viewLeft - 1000);
            line.setAttribute("y1", v);
            line.setAttribute("x2", viewRight + 1000);
            line.setAttribute("y2", v);
          }
          guidesLayer.appendChild(line);
        });
      }

      function clearSnapGuides() {
        snapGuideLines = [];
        const guidesLayer = document.getElementById("snap-guides-layer");
        if (guidesLayer) guidesLayer.innerHTML = "";
      }

      // ==================== JSON EDITOR ====================
      function getWorkspaceExportJSON() {
        const w = ws();
        // v0.5.5: assembly export for the AI agent — same structure as
        // scheme files plus frames (with their own nodes/connections) so
        // the agent can edit both the root and the schemes inside.
        if (w.kind === "assembly") {
          const base = serializeSchemeData(w.nodes, w.edges, w.subgraphs, w.name, w.arguments, w.layoutGroups);
          base.kind = "assembly";
          base.frames = (w.frames || []).map((f) => {
            const obj = {
              id: f.id,
              name: f.name,
              path: f.path,
              kind: f.kind === "assembly" ? "assembly" : "detail",
              collapsed: !!f.collapsed,
            };
            if (f.data && f.kind !== "assembly") {
              const inner = serializeSchemeData(f.data.nodes, f.data.edges, f.data.subgraphs, f.name, null, f.data.layoutGroups);
              obj.nodes = inner.nodes;
              obj.connections = inner.connections;
              if (inner.subgraphs) obj.subgraphs = inner.subgraphs;
            } else if (f.data && f.kind === "assembly") {
              obj.frames = (f.data.frames || []).map((nf) => ({ id: nf.id, name: nf.name, path: nf.path }));
              obj.groups = f.data.groups || [];
              obj.links = f.data.links || [];
              if (f.data.nodes && f.data.nodes.length) {
                const inner = serializeSchemeData(f.data.nodes, f.data.edges, f.data.subgraphs, f.name, null, f.data.layoutGroups);
                obj.nodes = inner.nodes;
                obj.connections = inner.connections;
              }
            }
            return obj;
          });
          base.groups = (w.groups || []).map((g) => ({ id: g.id, name: g.name, frameIds: g.frameIds }));
          base.links = (w.links || []).map((l) => {
            const obj = {
              from: l.from && l.from.node ? { node: l.from.node } : { frame: l.from.frame, block: l.from.block },
              to: l.to && l.to.node ? { node: l.to.node } : { frame: l.to.frame, block: l.to.block },
            };
            if (l.label) obj.label = l.label;
            if (l.freeze) obj.freeze = true;
            if (l.notePos) obj.notePos = l.notePos;
            if (l.arrowStart && l.arrowStart !== "none") obj.arrowStart = l.arrowStart;
            if (l.arrowEnd && l.arrowEnd !== "arrow") obj.arrowEnd = l.arrowEnd;
            return obj;
          });
          base.ganttConfig = exportGanttConfig(w); // v0.6.5: настройки времени схемы сохраняются целиком
          base.kanbanConfig = w.kanbanConfig;
          // v0.5.7: color notes belong to the document
          base.highlightNotes = (w.highlightNotes && Object.keys(w.highlightNotes).length > 0) ? w.highlightNotes : undefined;
          base.noteAnchor = "corner";
          return JSON.stringify(base, null, 2);
        }
        const exportNodes = w.nodes.map(n => {
          const obj = { id: n.id, name: n.name, shape: n.shape, x: Math.round(n.x), y: Math.round(n.y) };
          if (n.fill) obj.fill = n.fill;
          if (n.note) obj.note = n.note;
          if (n.todos && n.todos.length > 0) {
            obj.todos = n.todos.map(t => {
              const to = { text: t.text, done: t.done };
              if (t.priority) to.priority = true;
              if (t.todoTimed) { to.todoTimed = true; to.todoStart = t.todoStart; to.todoDuration = t.todoDuration; }
              return to;
            });
          }
          if (n.ganttStart !== 0) obj.ganttStart = n.ganttStart;
          if (n.ganttDuration !== 3) obj.ganttDuration = n.ganttDuration;
          if (n.inGantt === false) obj.inGantt = false;
          if (n.kanbanColumn) obj.kanbanColumn = n.kanbanColumn;
          if (n.kanbanExpanded) obj.kanbanExpanded = true;
          // Optional v0.4.1 flags (exported only when non-default)
          if (n.trackOverdue) obj.trackOverdue = true;
          if (n.noteCollapsed) obj.noteCollapsed = true;
          if (n.shape === "note" && n.w) obj.w = n.w;
          if (n.shape === "note" && n.h) obj.h = n.h;
          // Electron attachments (links to local files)
          if (n.attachments && n.attachments.length > 0) {
            obj.attachments = n.attachments.map(a => ({
              name: a.name,
              path: a.path,
              comment: a.comment || "",
            }));
          }
          // v0.5.11: значения аргументов блока
          if (n.args && Object.keys(n.args).length > 0) obj.args = n.args;
          // v0.6.0b: состояние согласования действий нейросети
          if (n.coordination) obj.coordination = n.coordination;
          return obj;
        });
        const exportConnections = w.edges.map(e => {
          // v0.5.7: object form for frozen links AND links with a positioned
          // note (notePos) — the parser treats all options as optional.
          if (e.freeze || e.notePos) {
            const obj = { from: e.from, to: e.to };
            if (e.freeze) obj.freeze = true;
            if (e.label) obj.label = e.label;
            if (e.notePos) obj.notePos = e.notePos;
            if (e.arrowStart === "arrow") obj.arrowStart = "arrow";
            if (e.arrowEnd !== "arrow") obj.arrowEnd = e.arrowEnd;
            return obj;
          }
          let conn;
          if (e.arrowStart === "arrow" && e.arrowEnd === "arrow") conn = e.from + "<->" + e.to;
          else if (e.arrowStart === "arrow") conn = e.from + "<-" + e.to;
          else if (e.arrowEnd !== "arrow") conn = e.from + "-" + e.to;
          else conn = e.from + " " + e.to;
          if (e.label) conn += ":" + e.label;
          return conn;
        });
        const exportSubgraphs = w.subgraphs.map(s => {
          const obj = { id: s.id, name: s.name, nodeIds: s.nodeIds };
          if (s.collapsed) obj.collapsed = true;
          if (s.fill) obj.fill = s.fill;
          if (s.ganttColor) obj.ganttColor = s.ganttColor;
          return obj;
        });
        return JSON.stringify({
          name: w.name,
          nodes: exportNodes,
          connections: exportConnections,
          subgraphs: exportSubgraphs.length > 0 ? exportSubgraphs : undefined,
          // v0.6.5: настройки времени схемы сохраняются целиком
          ganttConfig: exportGanttConfig(w),
          kanbanConfig: w.kanbanConfig,
          highlightNotes: (w.highlightNotes && Object.keys(w.highlightNotes).length > 0) ? w.highlightNotes : undefined,
          noteAnchor: "corner",
          // v0.5.13: группы раскладки — в JSON для ИИ-агента
          layoutGroups: (w.layoutGroups && w.layoutGroups.length > 0) ? w.layoutGroups : undefined }, null, 2);
      }

      function simpleLineDiff(left, right) {
        const leftLines = left.split('\n');
        const rightLines = right.split('\n');
        // Simple LCS-based diff
        const m = leftLines.length, n = rightLines.length;
        // Build LCS table
        const dp = [];
        for (let i = 0; i <= m; i++) {
          dp[i] = [];
          for (let j = 0; j <= n; j++) {
            if (i === 0 || j === 0) dp[i][j] = 0;
            else if (leftLines[i-1] === rightLines[j-1]) dp[i][j] = dp[i-1][j-1] + 1;
            else dp[i][j] = Math.max(dp[i-1][j], dp[i][j-1]);
          }
        }
        // Backtrack to find diff
        const result = [];
        let i = m, j = n;
        while (i > 0 || j > 0) {
          if (i > 0 && j > 0 && leftLines[i-1] === rightLines[j-1]) {
            result.unshift({ type: 'common', leftLine: leftLines[i-1], rightLine: rightLines[j-1] });
            i--; j--;
          } else if (j > 0 && (i === 0 || dp[i][j-1] >= dp[i-1][j])) {
            result.unshift({ type: 'add', rightLine: rightLines[j-1] });
            j--;
          } else {
            result.unshift({ type: 'del', leftLine: leftLines[i-1] });
            i--;
          }
        }
        return result;
      }

      let jeCurrentSnapshot = null;

      function openJsonEditor() {
        const overlay = document.getElementById("json-editor-overlay");
        const textarea = document.getElementById("je-textarea");
        const select = document.getElementById("je-snapshot-select");
        const errorEl = document.getElementById("json-editor-error");
        const restoreBtn = document.getElementById("je-restore-btn");
        const singleView = document.getElementById("je-single-view");
        const diffView = document.getElementById("je-diff-view");

        jeCurrentSnapshot = getWorkspaceExportJSON();
        textarea.value = jeCurrentSnapshot;
        errorEl.textContent = "";
        restoreBtn.style.display = "none";

        // Populate snapshot dropdown
        select.innerHTML = '<option value="current">Текущее состояние</option>';
        const w = ws();
        if (w && w.undoBuffer) {
          w.undoBuffer.forEach((entry, i) => {
            const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
            const timeStr = ts.toLocaleTimeString();
            const opt = document.createElement("option");
            opt.value = i;
            const aiPrefix = entry.isAi ? "🤖 " : "";
            opt.textContent = `${aiPrefix}Снимок ${i + 1} (${timeStr})`;
            select.appendChild(opt);
          });
        }
        select.value = "current";

        singleView.style.display = "";
        diffView.style.display = "none";

        overlay.classList.add("active");
        textarea.focus();

        select.onchange = () => {
          const val = select.value;
          if (val === "current") {
            singleView.style.display = "";
            diffView.style.display = "none";
            textarea.value = jeCurrentSnapshot;
            restoreBtn.style.display = "none";
          } else {
            singleView.style.display = "none";
            diffView.style.display = "flex";
            restoreBtn.style.display = "";
            const idx = parseInt(val);
            const entry = w.undoBuffer[idx];
            if (entry) {
              const leftJson = JSON.stringify(JSON.parse(entry.data), null, 2);
              const rightJson = jeCurrentSnapshot;
              const diff = simpleLineDiff(leftJson, rightJson);
              const leftPanel = document.getElementById("je-diff-left");
              const rightPanel = document.getElementById("je-diff-right");
              leftPanel.innerHTML = "";
              rightPanel.innerHTML = "";
              diff.forEach(d => {
                if (d.type === 'common') {
                  leftPanel.appendChild(document.createTextNode(d.leftLine + '\n'));
                  rightPanel.appendChild(document.createTextNode(d.rightLine + '\n'));
                } else if (d.type === 'del') {
                  const span = document.createElement('span');
                  span.className = 'je-diff-line-del';
                  span.textContent = d.leftLine + '\n';
                  leftPanel.appendChild(span);
                } else if (d.type === 'add') {
                  const span = document.createElement('span');
                  span.className = 'je-diff-line-add';
                  span.textContent = d.rightLine + '\n';
                  rightPanel.appendChild(span);
                }
              });
            }
          }
        };

        restoreBtn.onclick = () => {
          const val = select.value;
          if (val === "current") return;
          const idx = parseInt(val);
          const entry = w.undoBuffer[idx];
          if (entry) {
            pushUndo();
            restoreFromSnapshot(entry.data);
            closeJsonEditor();
          }
        };

        document.getElementById("je-apply-btn").onclick = () => {
          try {
            const data = JSON.parse(textarea.value);
            if (!data || !data.nodes) throw new Error("Неверный формат: нет nodes");
            pushUndo();
            // Parse nodes
            const nodes = (data.nodes || []).map(n => normalizeNode({...n}));
            const edges = [];
            if (data.connections && Array.isArray(data.connections)) {
              data.connections.forEach((c, i) => {
                if (typeof c === "string") {
                  const edge = connectionStringToEdge(c, i);
                  edges.push(normalizeEdge(edge));
                } else {
                  edges.push(normalizeEdge({...c}));
                }
              });
            } else if (data.edges && Array.isArray(data.edges)) {
              data.edges.forEach(e => edges.push(normalizeEdge({...e})));
            }
            const subgraphs = (data.subgraphs || []).map(s => normalizeSubgraph({...s}));
            // Reconstruct subgraphId for nodes
            subgraphs.forEach(sg => {
              if (sg.nodeIds) sg.nodeIds.forEach(nid => {
                const n = nodes.find(nd => nd.id === nid);
                if (n) n.subgraphId = sg.id;
              });
            });
            w.nodes = nodes;
            w.edges = edges;
            w.subgraphs = subgraphs;
            if (data.name) w.name = data.name;
            computeNextId(w);
            markUnsaved();
            renderGraph();
            renderGantt();
            updatePanel();
            renderGlobalTodos();
            renderTabs();
            closeJsonEditor();
          } catch (err) {
            errorEl.textContent = "Ошибка: " + err.message;
          }
        };

        document.getElementById("je-cancel-btn").onclick = () => closeJsonEditor();
      }

      function closeJsonEditor() {
        document.getElementById("json-editor-overlay").classList.remove("active");
      }

      // ==================== EXPORT TO IMAGES ====================
      function getSvgString(svgNode) {
        const clone = svgNode.cloneNode(true);
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute(
          "data-theme",
          document.documentElement.getAttribute("data-theme") || "light",
        );

        const style = document.createElement("style");
        // v0.5.11: fix of the black background in the graph PNG/SVG export.
        // styles.css is attached through <link>, so the old
        // `document.querySelector("style")` picked the service <style> of the
        // highlight rules (no CSS variables in it). In the standalone SVG all
        // fill/stroke="var(--…)" attributes (and class rules) resolved to
        // nothing — every shape was painted with the default black fill.
        // Inline ALL stylesheet rules instead: the CSS variables defined under
        // :root match the <svg> root of the exported document, so var()
        // attributes and classes resolve correctly; [data-theme="light"]
        // rules match the clone's data-theme attribute.
        let _exportCss = "";
        for (const sheet of document.styleSheets) {
          try {
            if (!sheet || !sheet.cssRules) continue;
            _exportCss +=
              Array.from(sheet.cssRules)
                .map((r) => r.cssText)
                .join("\n") + "\n";
          } catch (err) {
            /* cross-origin sheets are skipped */
          }
        }
        style.textContent = _exportCss;
        clone.insertBefore(style, clone.firstChild);

        const w = ws();
        let minX = Infinity,
          minY = Infinity,
          maxX = -Infinity,
          maxY = -Infinity;
        w.nodes.forEach((n) => {
          const b = getNodeBounds(n);
          if (b.x < minX) minX = b.x;
          if (b.y < minY) minY = b.y;
          if (b.x + b.w > maxX) maxX = b.x + b.w;
          if (b.y + b.h > maxY) maxY = b.y + b.h;
        });
        if (minX === Infinity) {
          minX = 0;
          minY = 0;
          maxX = 800;
          maxY = 600;
        }

        const pad = 50;
        const vWidth = maxX - minX + pad * 2;
        const vHeight = maxY - minY + pad * 2;
        const vX = minX - pad;
        const vY = minY - pad;

        clone.setAttribute("viewBox", `${vX} ${vY} ${vWidth} ${vHeight}`);
        clone.setAttribute("width", vWidth);
        clone.setAttribute("height", vHeight);

        const bgRect = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "rect",
        );
        bgRect.setAttribute("x", vX);
        bgRect.setAttribute("y", vY);
        bgRect.setAttribute("width", vWidth);
        bgRect.setAttribute("height", vHeight);
        // v0.5.11: var() is not resolved in a standalone SVG attribute — use
        // the concrete computed color (the export runs in the light theme)
        bgRect.setAttribute(
          "fill",
          (getComputedStyle(document.documentElement)
            .getPropertyValue("--bg-primary")
            .trim() ||
            "#ffffff"),
        );
        clone.insertBefore(bgRect, clone.firstChild);

        const vp = clone.querySelector("#graph-viewport");
        if (vp) vp.setAttribute("transform", "");

        const serializer = new XMLSerializer();
        return serializer.serializeToString(clone);
      }

      function withLightExport(fn) {
        const prevTheme = state.theme;
        state.theme = "light";
        applyTheme();
        renderGantt();
        renderKanban();

        const result = fn();

        setTimeout(() => {
          state.theme = prevTheme;
          applyTheme();
          renderGantt();
          renderKanban();
        }, 300); // Give canvas rendering some time before switching back
        return result;
      }

      function exportGraphSVG() {
        withLightExport(() => {
          const svgString = getSvgString(document.getElementById("graph-svg"));
          const blob = new Blob([svgString], {
            type: "image/svg+xml;charset=utf-8",
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = ws().name + "_граф.svg";
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 100);
        });
      }

      function exportGraphPNG() {
        withLightExport(() => {
          const svgString = getSvgString(document.getElementById("graph-svg"));
          const canvas = document.createElement("canvas");
          const ctx = canvas.getContext("2d");
          const img = new Image();
          const blob = new Blob([svgString], {
            type: "image/svg+xml;charset=utf-8",
          });
          const url = URL.createObjectURL(blob);
          img.onload = function () {
            canvas.width = img.width;
            canvas.height = img.height;
            ctx.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            const a = document.createElement("a");
            a.download = ws().name + "_граф.png";
            a.href = canvas.toDataURL("image/png");
            a.click();
          };
          img.src = url;
        });
      }

      function exportGanttPNG() {
        withLightExport(() => {
          const canvas = document.getElementById("gantt-canvas");
          const a = document.createElement("a");
          a.download = ws().name + "_гант.png";
          a.href = canvas.toDataURL("image/png");
          a.click();
        });
      }

      // ==================== EXPORT TO FILE ====================
      function exportWorkspaceToFile() {
        const w = ws();

        // Export optimized format - only non-default values
        const exportNodes = w.nodes.map(n => {
          const obj = {
            id: n.id,
            name: n.name,
            shape: n.shape,
            x: Math.round(n.x),
            y: Math.round(n.y),
          };
          // Only include non-default optional fields
          if (n.fill) obj.fill = n.fill;
          if (n.note) obj.note = n.note;
          if (n.todos && n.todos.length > 0) {
            obj.todos = n.todos.map(t => {
              const to = { text: t.text, done: t.done };
              if (t.priority) to.priority = true;
              if (t.todoTimed) { to.todoTimed = true; to.todoStart = t.todoStart; to.todoDuration = t.todoDuration; }
              return to;
            });
          }
          if (n.ganttStart !== 0) obj.ganttStart = n.ganttStart;
          if (n.ganttDuration !== 3) obj.ganttDuration = n.ganttDuration;
          if (n.inGantt === false) obj.inGantt = false;
          if (n.kanbanColumn) obj.kanbanColumn = n.kanbanColumn;
          if (n.kanbanExpanded) obj.kanbanExpanded = true;
          // Optional v0.4.1 flags (exported only when non-default)
          if (n.trackOverdue) obj.trackOverdue = true;
          if (n.noteCollapsed) obj.noteCollapsed = true;
          if (n.shape === "note" && n.w) obj.w = n.w;
          if (n.shape === "note" && n.h) obj.h = n.h;
          // Electron attachments (links to local files)
          if (n.attachments && n.attachments.length > 0) {
            obj.attachments = n.attachments.map(a => ({
              name: a.name,
              path: a.path,
              comment: a.comment || "",
            }));
          }
          // v0.5.11: значения аргументов блока
          if (n.args && Object.keys(n.args).length > 0) obj.args = n.args;
          return obj;
        });

        // Compact connections: "n1->n2", "n1-n2", "n1<->n2", "n1<-n2"
        // Default arrow (->) is the most common, written as "n1 n2"
        const exportConnections = w.edges.map(e => {
          // v0.5.7: object form for frozen links AND links with a positioned
          // note (notePos) — the parser treats all options as optional.
          if (e.freeze || e.notePos) {
            const obj = { from: e.from, to: e.to };
            if (e.freeze) obj.freeze = true;
            if (e.label) obj.label = e.label;
            if (e.notePos) obj.notePos = e.notePos;
            if (e.arrowStart === "arrow") obj.arrowStart = "arrow";
            if (e.arrowEnd !== "arrow") obj.arrowEnd = e.arrowEnd;
            return obj;
          }
          let conn;
          if (e.arrowStart === "arrow" && e.arrowEnd === "arrow") {
            conn = e.from + "<->" + e.to;
          } else if (e.arrowStart === "arrow") {
            conn = e.from + "<-" + e.to;
          } else if (e.arrowEnd !== "arrow") {
            conn = e.from + "-" + e.to;
          } else {
            // Default: arrow at end (->) — shortest notation
            conn = e.from + " " + e.to;
          }
          if (e.label) conn += ":" + e.label;
          return conn;
        });

        const exportSubgraphs = w.subgraphs.map(s => {
          const obj = {
            id: s.id,
            name: s.name,
            nodeIds: s.nodeIds,
          };
          if (s.collapsed) obj.collapsed = true;
          if (s.fill) obj.fill = s.fill;
          if (s.ganttColor) obj.ganttColor = s.ganttColor;
          return obj;
        });

        const data = JSON.stringify(
          {
            name: w.name,
            nodes: exportNodes,
            connections: exportConnections,
            subgraphs: exportSubgraphs.length > 0 ? exportSubgraphs : undefined,
            ganttConfig: exportGanttConfig(w), // v0.6.5: настройки времени схемы сохраняются целиком
            kanbanConfig: w.kanbanConfig,
            // v0.5.7: color notes belong to the document
            highlightNotes: (w.highlightNotes && Object.keys(w.highlightNotes).length > 0) ? w.highlightNotes : undefined,
            // v0.5.11: определения аргументов схемы (отдельная область сохранения)
            arguments: (w.arguments && w.arguments.length > 0) ? w.arguments : undefined,
            // v0.4.2: notes are stored with top-left corner anchoring
            noteAnchor: "corner",
          },
          null,
          2,
        );
        const blob = new Blob([data], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = w.name.replace(/[^a-zA-Zа-яА-Я0-9\s_-]/g, "") + ".json";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        w.unsaved = false;
        renderTabs();
        saveState();
      }

      // ==================== FILE SYSTEM ACCESS API ====================
      function getWorkspaceExportData(w) {
        // v0.5.5: assembly (*.gmemas) — a scheme-type file of its own:
        // the same structure as scheme files (name/nodes/connections/
        // subgraphs) plus assembly-only sections (kind/frames/groups/
        // links). Frames keep only addresses + layout of the inserted
        // *.gmem / *.gmemas files (their content lives in those files).
        if (w.kind === "assembly") {
          const base = serializeSchemeData(w.nodes, w.edges, w.subgraphs, w.name, w.arguments, w.layoutGroups);
          base.kind = "assembly";
          base.frames = (w.frames || []).map((f) => {
            const obj = {
              id: f.id,
              path: f.path,
              name: f.name,
              x: Math.round(f.x),
              y: Math.round(f.y),
            };
            if (f.kind === "assembly") obj.kind = "assembly";
            if (f.collapsed) obj.collapsed = true;
            return obj;
          });
          base.groups = (w.groups || []).map((g) => ({
            id: g.id,
            name: g.name,
            frameIds: g.frameIds,
          }));
          base.links = (w.links || []).map((l) => {
            // v0.5.8: links carry the same optional fields as scheme
            // connections (freeze / positioned note / arrow toggles)
            const obj = {
              from: l.from && l.from.node
                ? { node: l.from.node }
                : { frame: l.from && l.from.frame, block: l.from && l.from.block },
              to: l.to && l.to.node
                ? { node: l.to.node }
                : { frame: l.to && l.to.frame, block: l.to && l.to.block },
            };
            if (l.label) obj.label = l.label;
            if (l.freeze) obj.freeze = true;
            if (l.notePos) obj.notePos = l.notePos;
            if (l.arrowStart && l.arrowStart !== "none") obj.arrowStart = l.arrowStart;
            if (l.arrowEnd && l.arrowEnd !== "arrow") obj.arrowEnd = l.arrowEnd;
            return obj;
          });
          base.graphTransform = w.graphTransform;
          if (w.treeCollapsed && Object.keys(w.treeCollapsed).length > 0) {
            base.treeCollapsed = w.treeCollapsed;
          }
          // v0.6.4: свёрнутое состояние панели дерева сборки
          if (w.treePanelCollapsed) base.treePanelCollapsed = true;
          base.ganttConfig = exportGanttConfig(w); // v0.6.5: настройки времени схемы сохраняются целиком
          base.kanbanConfig = w.kanbanConfig;
          base.deeplinkProtocols = (w.deeplinkProtocols && Object.keys(w.deeplinkProtocols).length > 0) ? w.deeplinkProtocols : undefined;
          base.noteAnchor = "corner";
          return JSON.stringify(base, null, 2);
        }
        const exportNodes = w.nodes.map(n => {
          const obj = { id: n.id, name: n.name, shape: n.shape, x: Math.round(n.x), y: Math.round(n.y) };
          if (n.fill) obj.fill = n.fill;
          if (n.note) obj.note = n.note;
          if (n.todos && n.todos.length > 0) {
            obj.todos = n.todos.map(t => {
              const to = { text: t.text, done: t.done };
              if (t.priority) to.priority = true;
              if (t.todoTimed) { to.todoTimed = true; to.todoStart = t.todoStart; to.todoDuration = t.todoDuration; }
              return to;
            });
          }
          if (n.ganttStart !== 0) obj.ganttStart = n.ganttStart;
          if (n.ganttDuration !== 3) obj.ganttDuration = n.ganttDuration;
          if (n.inGantt === false) obj.inGantt = false;
          if (n.kanbanColumn) obj.kanbanColumn = n.kanbanColumn;
          if (n.kanbanExpanded) obj.kanbanExpanded = true;
          // Optional v0.4.1 flags (exported only when non-default)
          if (n.trackOverdue) obj.trackOverdue = true;
          if (n.noteCollapsed) obj.noteCollapsed = true;
          if (n.shape === "note" && n.w) obj.w = n.w;
          if (n.shape === "note" && n.h) obj.h = n.h;
          // Electron attachments (links to local files)
          if (n.attachments && n.attachments.length > 0) {
            obj.attachments = n.attachments.map(a => ({
              name: a.name,
              path: a.path,
              comment: a.comment || "",
            }));
          }
          // v0.5.11: значения аргументов блока
          if (n.args && Object.keys(n.args).length > 0) obj.args = n.args;
          return obj;
        });
        const exportConnections = w.edges.map(e => {
          // v0.5.7: object form for frozen links AND links with a positioned
          // note (notePos) — the parser treats all options as optional.
          if (e.freeze || e.notePos) {
            const obj = { from: e.from, to: e.to };
            if (e.freeze) obj.freeze = true;
            if (e.label) obj.label = e.label;
            if (e.notePos) obj.notePos = e.notePos;
            if (e.arrowStart === "arrow") obj.arrowStart = "arrow";
            if (e.arrowEnd !== "arrow") obj.arrowEnd = e.arrowEnd;
            return obj;
          }
          let conn;
          if (e.arrowStart === "arrow" && e.arrowEnd === "arrow") conn = e.from + "<->" + e.to;
          else if (e.arrowStart === "arrow") conn = e.from + "<-" + e.to;
          else if (e.arrowEnd !== "arrow") conn = e.from + "-" + e.to;
          else conn = e.from + " " + e.to;
          if (e.label) conn += ":" + e.label;
          return conn;
        });
        const exportSubgraphs = w.subgraphs.map(s => {
          const obj = { id: s.id, name: s.name, nodeIds: s.nodeIds };
          if (s.collapsed) obj.collapsed = true;
          if (s.fill) obj.fill = s.fill;
          if (s.ganttColor) obj.ganttColor = s.ganttColor;
          return obj;
        });
        return JSON.stringify({
          name: w.name,
          nodes: exportNodes,
          connections: exportConnections,
          subgraphs: exportSubgraphs.length > 0 ? exportSubgraphs : undefined,
          ganttConfig: exportGanttConfig(w), // v0.6.5: настройки времени схемы сохраняются целиком
          kanbanConfig: w.kanbanConfig,
          // v0.5.11: определения аргументов схемы (отдельная область сохранения)
          arguments: (w.arguments && w.arguments.length > 0) ? w.arguments : undefined,
          // v0.5.13: паттерновые группы раскладки — сохраняются в файл,
          // при открытии НЕ пересчитываются (иначе схема «соберётся в другой форме»)
          layoutGroups: (w.layoutGroups && w.layoutGroups.length > 0) ? w.layoutGroups : undefined,
          // v0.5.7: color notes (Управление выделениями) belong to the document
          highlightNotes: (w.highlightNotes && Object.keys(w.highlightNotes).length > 0) ? w.highlightNotes : undefined,
          // v0.5.2: rules for custom URL protocols (deeplinks), exported only when present
          deeplinkProtocols: (w.deeplinkProtocols && Object.keys(w.deeplinkProtocols).length > 0) ? w.deeplinkProtocols : undefined,
          // v0.4.2: notes are stored with top-left corner anchoring
          noteAnchor: "corner",
        }, null, 2);
      }

      async function saveWorkspaceToDisk(forceSaveAs) {
        const w = ws();
        if (!w) return;
        const dataStr = getWorkspaceExportData(w);

        if (!fsAccessSupported) {
          // Fallback for browsers without File System Access API
          const blob = new Blob([dataStr], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = w.name.replace(/[^a-zA-Zа-яА-Я0-9\s_-]/g, "") + ".json";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          w.unsaved = false;
          renderTabs();
          saveState();
          return;
        }

        try {
          const existingHandle = workspaceFileHandles[w.wsId];
          if (existingHandle && !forceSaveAs) {
            // Verify permission
            const perm = await existingHandle.queryPermission({ mode: "readwrite" });
            if (perm !== "granted") {
              const req = await existingHandle.requestPermission({ mode: "readwrite" });
              if (req !== "granted") {
                showToast("Нет разрешения на запись файла");
                return;
              }
            }
            const writable = await existingHandle.createWritable();
            await writable.write(dataStr);
            await writable.close();
            w.unsaved = false;
            renderTabs();
            saveState();
            showToast("Сохранено: " + existingHandle.name);
          } else {
            // Save As - show picker
            const handle = await window.showSaveFilePicker({
              suggestedName: w.name.replace(/[^a-zA-Zа-яА-Я0-9\s_-]/g, "") + ".json",
              types: [{
                description: "JSON файл",
                accept: { "application/json": [".json"] }
              }]
            });
            const writable = await handle.createWritable();
            await writable.write(dataStr);
            await writable.close();
            workspaceFileHandles[w.wsId] = handle;
            w.unsaved = false;
            renderTabs();
            saveState();
            showToast("Сохранено: " + handle.name);
          }
        } catch (err) {
          if (err.name !== "AbortError") {
            console.error("Save error:", err);
            showToast("Ошибка сохранения: " + err.message);
          }
        }
      }

      async function openWorkspaceFromDisk() {
        if (!fsAccessSupported) {
          // Fallback to file input
          document.getElementById("file-input").click();
          return;
        }
        try {
          const [handle] = await window.showOpenFilePicker({
            types: [{
              description: "JSON файл",
              accept: { "application/json": [".json"] }
            }],
            multiple: false
          });
          const file = await handle.getFile();
          const text = await file.text();
          try {
            const data = JSON.parse(text);
            if (!data || !data.nodes) {
              showToast("Неверный формат JSON: нет nodes");
              return;
            }
            importWorkspaceData(data, file.name.replace(".json", ""));
            // Store handle for the newly created workspace
            const newWs = state.workspaces[state.activeWsIndex];
            if (newWs) workspaceFileHandles[newWs.wsId] = handle;
            renderTabs();
            showToast("Открыто: " + handle.name);
          } catch (err) {
            showToast("Ошибка чтения JSON: " + err.message);
          }
        } catch (err) {
          if (err.name !== "AbortError") {
            console.error("Open error:", err);
          }
        }
      }

      // ==================== TEMP EDGE ====================
      function renderTempEdge() {
        removeTempEdge();
        if (!connectingNode || !tempEdgeEnd || !connectSourcePort) return;
        const line = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "line",
        );
        line.id = "temp-edge";
        line.setAttribute("x1", connectSourcePort.x);
        line.setAttribute("y1", connectSourcePort.y);
        line.setAttribute("x2", tempEdgeEnd.x);
        line.setAttribute("y2", tempEdgeEnd.y);
        line.setAttribute("marker-end", "url(#arrow-default)");
        document.getElementById("edges-layer").appendChild(line);
      }

      function removeTempEdge() {
        const el = document.getElementById("temp-edge");
        if (el) el.remove();
      }

      // v0.5.7: scope-aware — candidates are the nodes of the scheme the
      // connection source belongs to (frame blocks connect within their
      // own scheme, root nodes within the assembly root)
      // v0.5.9: cross-scheme targets are highlighted too — a connection
      // dragged from a root block onto a frame block (and vice versa) glows
      // the same way an ordinary same-scheme target does, mirroring the
      // targets the mouseup handler actually accepts (root nodes, frame
      // blocks, frame bodies for frame sources).
      function highlightConnectTarget(e) {
        clearConnectTargets();
        if (!connectingNode) return;
        const w = ws();
        if (!w) return;
        const srcScope = connectSourceNode
          ? findSchemeScopeOfObj(connectSourceNode) || findSchemeScopeOfId(connectingNode)
          : findSchemeScopeOfId(connectingNode);
        const inFrame = !!(srcScope && srcScope.frame);
        const pos = getGraphPos(e);

        // Nearest candidate inside its inflated bounds wins; every candidate
        // is tested in the coordinate space of ITS scheme
        let best = null; // { kind: 'node'|'frame', node?, frame?, dist }
        const considerNode = (n, scope, px, py) => {
          if (!n || n.id == null) return;
          // identity match: source block never highlights as its own target
          // (returning to it is the cancel zone — handled separately)
          if (n === connectSourceNode) return;
          const b = getNodeBounds(n);
          const inflateX = b.w * 1.0;
          const inflateY = b.h * 1.0;
          if (
            px >= b.x - inflateX &&
            px <= b.x + b.w + inflateX &&
            py >= b.y - inflateY &&
            py <= b.y + b.h + inflateY
          ) {
            const dist = Math.pow(px - b.cx, 2) + Math.pow(py - b.cy, 2);
            if (!best || dist < best.dist) best = { kind: "node", node: n, scope: scope, dist: dist };
          }
        };
        const considerFrameBody = (fr, px, py) => {
          // distance to the frame rect (0 when the pointer is inside)
          const dx = Math.max(fr.x - px, 0, px - (fr.x + fr.w));
          const dy = Math.max(fr.y - py, 0, py - (fr.y + fr.h));
          const dist = dx * dx + dy * dy;
          if (!best || dist < best.dist) best = { kind: "frame", frame: fr, dist: dist };
        };

        if (inFrame) {
          const fr = srcScope.frame;
          const insideFrame =
            pos.x >= fr.x && pos.x <= fr.x + fr.w &&
            pos.y >= fr.y && pos.y <= fr.y + fr.h;
          if (insideFrame) {
            // inside its own scheme — same-scheme candidates only (the
            // cancel zone glow on the source is handled by mousemove)
            const cpos = asmContentPoint(fr, pos.x, pos.y);
            (srcScope.data.nodes || []).forEach((n) =>
              considerNode(n, srcScope, cpos.x, cpos.y),
            );
          } else {
            // outside the source frame — the mouseup handler creates an
            // EXTERNAL link: root nodes, blocks of other frames, frame bodies
            (w.nodes || []).forEach((n) => considerNode(n, { frame: null, data: w }, pos.x, pos.y));
            (w.frames || []).forEach((other) => {
              if (other === fr || other.collapsed) return;
              const cp = asmContentPoint(other, pos.x, pos.y);
              ((other.data && other.data.nodes) || []).forEach((n) =>
                considerNode(n, { frame: other, data: other.data }, cp.x, cp.y),
              );
              considerFrameBody(other, pos.x, pos.y);
            });
          }
        } else {
          // source is a root node / root scheme — root candidates plus
          // blocks of the frames (mouseup accepts { frame, block } here)
          (w.nodes || []).forEach((n) => considerNode(n, { frame: null, data: w }, pos.x, pos.y));
          (w.frames || []).forEach((other) => {
            if (other.collapsed || !other.data) return;
            const cp = asmContentPoint(other, pos.x, pos.y);
            (other.data.nodes || []).forEach((n) =>
              considerNode(n, { frame: other, data: other.data }, cp.x, cp.y),
            );
          });
        }

        if (best && best.kind === "node") {
          // glow the DOM group of the target — it may live inside a frame
          const g = findNodeGroupForNode(best.node);
          if (g) g.classList.add("connect-target");
        } else if (best && best.kind === "frame") {
          const el = document.querySelector('[data-frame-id="' + best.frame.id + '"]');
          if (el) el.classList.add("connect-target-frame");
        }
      }

      function clearConnectTargets() {
        document
          .querySelectorAll(".connect-target")
          .forEach((el) => el.classList.remove("connect-target"));
        // v0.5.9: cross-scheme frame-body targets
        document
          .querySelectorAll(".connect-target-frame")
          .forEach((el) => el.classList.remove("connect-target-frame"));
      }

      // ==================== ZOOM ====================
      function zoomGraph(factor) {
        const gt = ws().graphTransform;
        const svg = document.getElementById("graph-svg");
        const rect = svg.getBoundingClientRect();
        const cx = rect.width / 2,
          cy = rect.height / 2;
        const newScale = Math.max(0.1, Math.min(5, gt.scale * factor));
        const ratio = newScale / gt.scale;
        gt.x = cx - (cx - gt.x) * ratio;
        gt.y = cy - (cy - gt.y) * ratio;
        gt.scale = newScale;
        renderGraph();
        saveState();
      }

      function resetZoom() {
        ws().graphTransform = { x: 0, y: 0, scale: 1 };
        renderGraph();
        saveState();
      }

      // ==================== GANTT CHART ====================
      let ganttDragging = null;
      let ganttResizing = null;
      let ganttDragStart = 0;
      let ganttDragOrigStart = 0;
      let ganttDragOrigDuration = 0;
      let ganttHoverRowIdx = -1;
      let ganttHoverResizeSide = null;
      let ganttHoverBookmark = null;
      let ganttReorderTargetIdx = -1;
      // Todo bar drag state
      let ganttTodoResizing = null; // { nodeId, todoIdx, side }
      // v0.4.1: multi-selection anchor (for Shift range select) and clickable Gantt links
      let ganttShiftAnchorId = null;
      let ganttLinkHitZones = [];

      // Distance from point to segment (for Gantt link hit-testing)
      function distToSegment(px, py, a, b) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) return Math.sqrt((px - a.x) ** 2 + (py - a.y) ** 2);
        let t = ((px - a.x) * dx + (py - a.y) * dy) / lenSq;
        t = Math.max(0, Math.min(1, t));
        const cx = a.x + t * dx;
        const cy = a.y + t * dy;
        return Math.sqrt((px - cx) ** 2 + (py - cy) ** 2);
      }

      // Find a Gantt link under the cursor (only links of selected nodes are drawn)
      function hitTestGanttLink(mx, my) {
        for (const zone of ganttLinkHitZones) {
          for (let i = 0; i < zone.pts.length - 1; i++) {
            if (distToSegment(mx, my, zone.pts[i], zone.pts[i + 1]) <= 5) {
              return zone;
            }
          }
        }
        return null;
      }

      // Selection for Gantt rows with Ctrl (toggle) and Shift (range) — like a file explorer
      function applyGanttRowSelection(nodeId, ctrl, shift) {
        const w = ws();
        const gnodes = getGanttNodes(w);
        const clickedIdx = gnodes.findIndex((n) => n.id === nodeId);
        if ((ctrl || shift) && shift && ganttShiftAnchorId && clickedIdx >= 0) {
          // Shift: range from anchor to clicked row
          const anchorIdx = gnodes.findIndex((n) => n.id === ganttShiftAnchorId);
          if (anchorIdx >= 0) {
            const from = Math.min(anchorIdx, clickedIdx);
            const to = Math.max(anchorIdx, clickedIdx);
            selectedNodes = gnodes.slice(from, to + 1).map((n) => n.id);
          } else {
            selectedNodes = [nodeId];
            ganttShiftAnchorId = nodeId;
          }
        } else if (ctrl) {
          // Ctrl: toggle clicked row
          const pos = selectedNodes.indexOf(nodeId);
          if (pos >= 0) {
            if (selectedNodes.length > 1) selectedNodes.splice(pos, 1);
          } else {
            selectedNodes.push(nodeId);
          }
          ganttShiftAnchorId = nodeId;
        } else {
          if (!selectedNodes.includes(nodeId)) selectedNodes = [nodeId];
          ganttShiftAnchorId = nodeId;
        }
        selectedEdge = null;
        selectedSubgraph = null;
        renderGraph();
        renderGantt();
        updatePanel();
        updateSelectionInfo();
        updateSubgraphButton();
      }

      // Proportional rescaling of timed todos when parent duration changes
      function rescaleTimedTodos(node, oldDuration, newDuration) {
        if (!node.todos || oldDuration <= 0 || newDuration <= 0) return;
        const ratio = newDuration / oldDuration;
        node.todos.forEach(t => {
          if (t.todoTimed) {
            t.todoStart = Math.round(t.todoStart * ratio);
            t.todoDuration = Math.max(1, Math.round(t.todoDuration * ratio));
            // Clamp: todo must fit within parent
            if (t.todoStart + t.todoDuration > newDuration) {
              t.todoDuration = Math.max(1, newDuration - t.todoStart);
            }
            if (t.todoStart >= newDuration) {
              t.todoStart = Math.max(0, newDuration - 1);
            }
          }
        });
      }

      // Check if any Gantt bar extends beyond the current end date and auto-extend it
      function autoExtendGanttEndDate() {
        const w = ws();
        const gc = w.ganttConfig;
        if (!gc) return;
        const startDate = new Date(gc.startDate);
        const endDate = new Date(gc.endDate);
        const totalDays = Math.max(1, (endDate - startDate) / 86400000);
        let maxEndDay = 0;
        w.nodes.forEach(n => {
          if (n.inGantt === false || n.shape === "note") return;
          const endDay = (n.ganttStart || 0) + (n.ganttDuration || 3);
          if (endDay > maxEndDay) maxEndDay = endDay;
        });
        if (maxEndDay > totalDays) {
          const newEndDate = new Date(startDate.getTime() + maxEndDay * 86400000);
          gc.endDate = newEndDate.toISOString().split("T")[0];
        }
      }

      function updateGanttModeButton() {
        const btn = document.getElementById("gantt-mode-btn");
        if (!btn) return;
        const unitsMode = ws().ganttConfig.timeMode === "units";
        const T = window.VPI18N ? window.VPI18N.t : (s) => s;
        btn.classList.toggle("units", unitsMode);
        btn.textContent = unitsMode ? "🔢 " + T("у.е.") : "📅 " + T("Даты");
      }

      // Toggle between calendar dates and conditional time units
      function toggleGanttTimeMode() {
        const gc = ws().ganttConfig;
        gc.timeMode = gc.timeMode === "units" ? "dates" : "units";
        markUnsaved();
        saveState();
        updateGanttModeButton();
        renderGraph();
        renderGantt();
        updatePanel();
        if (state.interfaceMode === "kanban") renderKanban();
        showToast(gc.timeMode === "units"
          ? (window.VPI18N ? window.VPI18N.t("Режим оси времени: условные единицы (у.е.)") : "Режим оси времени: условные единицы (у.е.)")
          : (window.VPI18N ? window.VPI18N.t("Режим оси времени: календарные даты") : "Режим оси времени: календарные даты"));
      }

      function renderGantt() {
        const w = ws();
        const gc = w.ganttConfig;
        const unitsMode = gc.timeMode === "units";
        if (!unitsMode) autoExtendGanttEndDate();
        updateGanttModeButton();

        const panel = document.getElementById("gantt-panel");
        const isCollapsed = panel.classList.contains("collapsed");

        // In units mode the calendar date inputs are hidden
        const startInput = document.getElementById("gantt-start");
        const endInput = document.getElementById("gantt-end");
        const startLabel = document.getElementById("gantt-start-label");
        const endLabel = document.getElementById("gantt-end-label");
        const bookmarkBtn = document.getElementById("gantt-bookmark-btn");
        [startInput, endInput, startLabel, endLabel, bookmarkBtn].forEach((el) => {
          if (el) el.style.display = unitsMode ? "none" : "";
        });
        if (!unitsMode) {
          startInput.value = gc.startDate;
          endInput.value = gc.endDate;
        }

        if (isCollapsed) return;

        const canvas = document.getElementById("gantt-canvas");
        const body = document.getElementById("gantt-body");
        const bw = body.clientWidth;
        const bh = body.clientHeight;
        if (bw <= 0 || bh <= 0) return;

        let totalDays;
        let startDate = null;
        if (unitsMode) {
          // Conditional time units: scale derived from the tasks themselves
          let maxEnd = 10;
          w.nodes.forEach((n) => {
            if (n.inGantt === false || n.shape === "note") return;
            maxEnd = Math.max(maxEnd, (n.ganttStart || 0) + (n.ganttDuration || 3));
          });
          totalDays = Math.max(10, maxEnd + 5);
        } else {
          startDate = new Date(gc.startDate);
          const endDate = new Date(gc.endDate);
          totalDays = Math.max(1, (endDate - startDate) / 86400000);
        }
        const pxPerDay = ((bw - 160) / totalDays) * (gc.zoom || 1);
        const rowH = 32;
        const headerH = 56;

        let currentY = headerH;
        const renderedRows = [];
        const ganttNodes = getGanttNodes(w);
        ganttNodes.forEach((node, i) => {
          const hasTodos = node.todos && node.todos.length > 0;
          const taskHR =
            rowH +
            (node.ganttExpanded && hasTodos ? node.todos.length * 20 : 0);
          renderedRows.push({
            node,
            idx: i,
            y: currentY,
            h: taskHR,
            isEven: i % 2 === 0,
          });
          currentY += taskHR;
        });

        const totalH = currentY;
        const totalW = Math.max(bw, 160 + totalDays * pxPerDay);

        canvas.width = totalW;
        canvas.height = Math.max(totalH, bh);
        canvas.style.width = totalW + "px";
        canvas.style.height = Math.max(totalH, bh) + "px";

        const ctx = canvas.getContext("2d");
        const isLight = state.theme === "light";
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        ctx.fillStyle = isLight ? "#f0f2f5" : "#1a1a2e";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.strokeStyle = isLight
          ? "rgba(208,213,221,0.4)"
          : "rgba(15,52,96,0.3)";
        ctx.lineWidth = 1;
        for (let d = 0; d <= totalDays; d++) {
          const x = 160 + d * pxPerDay;
          ctx.beginPath();
          ctx.moveTo(x, headerH);
          ctx.lineTo(x, canvas.height);
          ctx.stroke();

          const step = Math.max(1, Math.ceil(65 / pxPerDay));
          if (d % step === 0) {
            ctx.fillStyle = isLight ? "#667085" : "#555";
            ctx.font = "10px sans-serif";
            ctx.textAlign = "center";
            let label;
            if (unitsMode) {
              label = String(d);
            } else {
              const date = new Date(startDate.getTime() + d * 86400000);
              label = date.toLocaleDateString(dateLocale(), {
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
              });
            }
            ctx.fillText(label, x, headerH - 6);
          }
        }

        // Axis caption in units mode
        if (unitsMode) {
          ctx.fillStyle = isLight ? "#667085" : "#555";
          ctx.font = "bold 10px sans-serif";
          ctx.textAlign = "left";
          ctx.fillText("у.е. →", 8, headerH - 6);
        }

        renderedRows.forEach(({ node, idx, y, h, isEven }) => {
          if (isEven) {
            ctx.fillStyle = isLight
              ? "rgba(240,242,245,0.5)"
              : "rgba(26,26,46,0.3)";
            ctx.fillRect(0, y, canvas.width, h);
          }

          const isLinked =
            selectedNodeRefs.length > 0 &&
            selectedNodeRefs.some((sel) => isNodeLinkedObj(node, sel));
          const isSelected = selectedNodes.includes(node.id);

          if (isSelected) {
            ctx.fillStyle = isLight
              ? "rgba(46,111,217,0.15)"
              : "rgba(26,74,138,0.4)";
            ctx.fillRect(0, y, canvas.width, h);
          } else if (isLinked) {
            ctx.fillStyle = isLight
              ? "rgba(46,111,217,0.08)"
              : "rgba(26,74,138,0.15)";
            ctx.fillRect(0, y, canvas.width, h);
          }

          ctx.fillStyle = isNodeOverdue(node)
            ? (isLight ? "#dc2626" : "#ff6b6b")
            : (isLight ? "#344054" : "#aaa");
          ctx.font = "11px sans-serif";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(node.name, 8, y + rowH / 2, 130);

          if (node.todos && node.todos.length > 0) {
            ctx.fillStyle = isLight ? "#2e6fd9" : "#8ab4f8";
            ctx.fillText(node.ganttExpanded ? "▼" : "▶", 145, y + rowH / 2);
          }

          const barX = 160 + (node.ganttStart || 0) * pxPerDay;
          const barW = Math.max(4, (node.ganttDuration || 3) * pxPerDay);
          const barY = y + 4;
          const barH = rowH - 8;

          // v0.5.7: unified color — bars use the block color (node.fill);
          // the old per-node ganttColor was merged into fill on load.
          // Only the subgraph-level override ("перекрывает") remains.
          let customColor = null;
          let isCollapsedSg = false;
          if (node.subgraphId) {
            const sg = getSubgraphById(node.subgraphId);
            if (sg) {
              if (sg.ganttColor) customColor = colorToHex(sg.ganttColor);
              if (sg.collapsed) isCollapsedSg = true;
            }
          }

          // Apply global alpha to mute everything
          ctx.globalAlpha = isCollapsedSg ? 0.35 : 0.75;

          if (customColor) {
            ctx.fillStyle = customColor;
            roundRect(ctx, barX, barY, barW, barH, 4);
            ctx.fill();
            ctx.strokeStyle = customColor;
          } else {
            // v0.5.7: defensive finite guards — legacy files with missing
            // gantt fields must not crash the canvas with NaN coords
            const gx = Number.isFinite(barX) ? barX : 160;
            const gy = Number.isFinite(barY) ? barY : 0;
            const gw = Number.isFinite(barW) ? Math.max(4, barW) : 4;
            const gh = Number.isFinite(barH) ? barH : rowH - 8;
            const grad = ctx.createLinearGradient(gx, gy, gx, gy + gh);
            if (isSelected) {
              grad.addColorStop(0, isLight ? "#2e6fd9" : "#2a5a9a");
              grad.addColorStop(1, isLight ? "#1a4a8a" : "#1a4a8a");
            } else if (isLinked) {
              grad.addColorStop(0, isLight ? "#98b8e8" : "#1a3a6a");
              grad.addColorStop(1, isLight ? "#7aa3d8" : "#0f2a5a");
            } else {
              const bg = node.fill ? colorToHex(node.fill) : (isLight ? "#b8d4ff" : "#1a4a8a");
              grad.addColorStop(0, bg);
              grad.addColorStop(1, bg);
            }
            ctx.fillStyle = grad;
            roundRect(ctx, gx, gy, gw, gh, 4);
            ctx.fill();
            ctx.strokeStyle = isSelected
              ? isLight
                ? "#2e6fd9"
                : "#8ab4f8"
              : isLinked
                ? isLight
                  ? "#98b8e8"
                  : "#8ab4f888"
                : isLight
                  ? "rgba(102,112,133,0.5)"
                  : "rgba(255,255,255,0.2)";
          }

          ctx.globalAlpha = 1.0; // Reset

          ctx.lineWidth = isSelected ? 2 : 1;
          roundRect(ctx, barX, barY, barW, barH, 4);
          ctx.stroke();

          // Frozen task indicator: cyan edge strip + snowflake
          if (isNodeFrozen(node.id)) {
            ctx.fillStyle = "#00b8d4";
            ctx.globalAlpha = 0.9;
            ctx.fillRect(barX, barY, 3, barH);
            if (barW > 26) {
              ctx.font = "10px sans-serif";
              ctx.textAlign = "right";
              ctx.textBaseline = "middle";
              ctx.fillStyle = isLight ? "#0891b2" : "#22d3ee";
              ctx.fillText("❄", barX + barW - 5, barY + barH / 2);
              ctx.textAlign = "left";
            }
            ctx.globalAlpha = 1.0;
          }

          if (barW > 30) {
            ctx.fillStyle = isLight ? "#1d2939" : "#ccc";
            ctx.font = "10px sans-serif";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(node.name, barX + 6, barY + barH / 2, barW - 12);
          }

          if (isSelected) {
            ctx.fillStyle = isLight
              ? "rgba(46,111,217,0.3)"
              : "rgba(138,180,248,0.3)";
            ctx.fillRect(barX - 2, barY, 6, barH);
            ctx.fillRect(barX + barW - 4, barY, 6, barH);
          }

          if (ganttHoverRowIdx === idx && ganttHoverResizeSide) {
            ctx.strokeStyle = isLight
              ? "rgba(46,111,217,0.8)"
              : "rgba(138,180,248,0.8)";
            ctx.lineWidth = 2;
            ctx.shadowColor = ctx.strokeStyle;
            ctx.shadowBlur = 6;
            if (ganttHoverResizeSide === "left") {
              ctx.strokeRect(barX - 2, barY, 4, barH);
            } else {
              ctx.strokeRect(barX + barW - 2, barY, 4, barH);
            }
            ctx.shadowBlur = 0;
          }

          if (
            ganttHoverRowIdx === idx &&
            !ganttHoverResizeSide &&
            !ganttDragging &&
            !ganttResizing
          ) {
            ctx.fillStyle = isLight
              ? "rgba(46,111,217,0.05)"
              : "rgba(138,180,248,0.05)";
            ctx.fillRect(0, y, 160, h);
          }

          if (ganttReorderTargetIdx === idx) {
            ctx.strokeStyle = isLight ? "#2e6fd9" : "#8ab4f8";
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(canvas.width, y);
            ctx.stroke();
          }

          if (node.ganttExpanded && node.todos && node.todos.length > 0) {
            const barX = 160 + (node.ganttStart || 0) * pxPerDay;
            node.todos.forEach((todo, tidx) => {
              const todoY = y + rowH + tidx * 20;
              if (todo.todoTimed) {
                // Render as a mini Gantt bar
                const todoBarX = 160 + (node.ganttStart + todo.todoStart) * pxPerDay;
                const todoBarW = Math.max(4, todo.todoDuration * pxPerDay);
                const todoBarY = todoY + 2;
                const todoBarH = 16;

                // Bar fill
                const isTodoSelected = isSelected;
                if (todo.done) {
                  ctx.fillStyle = isLight ? "#6bcb77" : "#2a6a3a";
                } else {
                  ctx.fillStyle = isLight ? "#d4e4ff" : "#1a3a6a";
                }
                roundRect(ctx, todoBarX, todoBarY, todoBarW, todoBarH, 3);
                ctx.fill();

                // Bar border
                ctx.strokeStyle = todo.done
                  ? (isLight ? "#16a34a" : "#6bcb77")
                  : (isLight ? "#2e6fd9" : "#2a5a9a");
                ctx.lineWidth = 1;
                roundRect(ctx, todoBarX, todoBarY, todoBarW, todoBarH, 3);
                ctx.stroke();

                // Bar text
                if (todoBarW > 30) {
                  ctx.fillStyle = isLight ? "#1d2939" : "#ccc";
                  ctx.font = "9px sans-serif";
                  ctx.textAlign = "left";
                  ctx.textBaseline = "middle";
                  ctx.fillText(todo.text, todoBarX + 4, todoBarY + todoBarH / 2, todoBarW - 8);
                }

                // Resize handles when selected
                if (isTodoSelected) {
                  ctx.fillStyle = isLight ? "rgba(46,111,217,0.3)" : "rgba(138,180,248,0.3)";
                  ctx.fillRect(todoBarX - 2, todoBarY, 5, todoBarH);
                  ctx.fillRect(todoBarX + todoBarW - 3, todoBarY, 5, todoBarH);
                }

                // Hover resize indicator for todo bars
                if (ganttHoverRowIdx === idx && ganttHoverResizeSide) {
                  ctx.strokeStyle = isLight
                    ? "rgba(46,111,217,0.8)"
                    : "rgba(138,180,248,0.8)";
                  ctx.lineWidth = 2;
                  ctx.shadowColor = ctx.strokeStyle;
                  ctx.shadowBlur = 6;
                  if (ganttHoverResizeSide === "todo-left") {
                    ctx.strokeRect(todoBarX - 2, todoBarY, 4, todoBarH);
                  } else if (ganttHoverResizeSide === "todo-right") {
                    ctx.strokeRect(todoBarX + todoBarW - 2, todoBarY, 4, todoBarH);
                  }
                  ctx.shadowBlur = 0;
                }

                // Left side text (name)
                ctx.fillStyle = isLight ? "#475467" : "#aaa";
                ctx.font = "11px sans-serif";
                ctx.textAlign = "left";
                ctx.textBaseline = "middle";
                ctx.fillText(
                  (todo.done ? "☑ " : "☐ ") + todo.text,
                  20,
                  todoY + 10,
                  130,
                );
              } else {
                // Original rendering: just checkbox + text
                ctx.fillStyle = isLight ? "#475467" : "#aaa";
                ctx.font = "11px sans-serif";
                // Left side text
                ctx.fillText(
                  (todo.done ? "☑ " : "☐ ") + todo.text,
                  20,
                  todoY + 10,
                  130,
                );
                // Right side (chart) text
                ctx.fillText(
                  (todo.done ? "☑ " : "☐ ") + todo.text,
                  barX + 6,
                  todoY + 10,
                  Math.max(20, totalW - barX - 10),
                );
              }
            });
          }
        });

        // Draw Gantt links for selected nodes.
        // Frozen links are cyan (not yellow/amber) and clickable to toggle freeze.
        ganttLinkHitZones = [];
        if (selectedNodes.length > 0) {
          ctx.lineWidth = 1.5;

          w.edges.forEach(edge => {
            const isSourceSelected = selectedNodes.includes(edge.from);
            const isTargetSelected = selectedNodes.includes(edge.to);
            if (isSourceSelected || isTargetSelected) {
              const srcRow = renderedRows.find(r => r.node.id === edge.from);
              const tgtRow = renderedRows.find(r => r.node.id === edge.to);
              if (srcRow && tgtRow) {
                const srcX = 160 + (srcRow.node.ganttStart + srcRow.node.ganttDuration) * pxPerDay;
                const srcY = srcRow.y + 16;
                const tgtX = 160 + (tgtRow.node.ganttStart || 0) * pxPerDay;
                const tgtY = tgtRow.y + 16;

                ctx.strokeStyle = edge.freeze
                  ? (isLight ? "#0891b2" : "#22d3ee")
                  : (isLight ? "#d97706" : "#f59e0b");

                ctx.beginPath();
                ctx.moveTo(srcX, srcY);

                const pts = [{ x: srcX, y: srcY }];
                const addPt = (px2, py2) => { ctx.lineTo(px2, py2); pts.push({ x: px2, y: py2 }); };

                if (srcX < tgtX - 15) {
                  addPt(srcX + 10, srcY);
                  addPt(srcX + 10, tgtY);
                  addPt(tgtX, tgtY);
                } else {
                  addPt(srcX + 10, srcY);
                  addPt(srcX + 10, srcY + 20);
                  addPt(tgtX - 10, srcY + 20);
                  addPt(tgtX - 10, tgtY);
                  addPt(tgtX, tgtY);
                }
                ctx.stroke();

                ganttLinkHitZones.push({ edgeId: edge.id, pts });

                ctx.fillStyle = ctx.strokeStyle;
                ctx.beginPath();
                ctx.moveTo(tgtX, tgtY);
                ctx.lineTo(tgtX - 6, tgtY - 4);
                ctx.lineTo(tgtX - 6, tgtY + 4);
                ctx.fill();

                // Snowflake marker at the middle of a frozen link
                if (edge.freeze) {
                  const mid = pts[Math.floor(pts.length / 2)];
                  ctx.fillStyle = isLight ? "#0891b2" : "#22d3ee";
                  ctx.font = "bold 11px sans-serif";
                  ctx.textAlign = "center";
                  ctx.textBaseline = "middle";
                  ctx.fillText("❄", (srcX + tgtX) / 2, (srcY + tgtY) / 2 - 8);
                }
              }
            }
          });
        }

        // Today marker (calendar dates mode only)
        if (!unitsMode) {
          const today = new Date();
          const todayDay = (today - startDate) / 86400000;
          if (todayDay >= 0 && todayDay <= totalDays) {
            const tx = 160 + todayDay * pxPerDay;
            ctx.strokeStyle = "rgba(255,107,107,0.5)";
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(tx, 0);
            ctx.lineTo(tx, canvas.height);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }

        // Draw Bookmarks (calendar dates mode only)
        if (!unitsMode && gc.bookmarks && gc.bookmarks.length > 0) {
          gc.bookmarks.forEach((bm) => {
            const bmDate = new Date(bm.date);
            const bmDay = (bmDate - startDate) / 86400000;
            if (bmDay >= 0 && bmDay <= totalDays) {
              const tx = 160 + bmDay * pxPerDay;

              ctx.strokeStyle = bm.color || "#6bcb77";
              ctx.lineWidth = 2;
              ctx.setLineDash([2, 4]);
              ctx.beginPath();
              ctx.moveTo(tx, headerH);
              ctx.lineTo(tx, canvas.height);
              ctx.stroke();
              ctx.setLineDash([]);

              ctx.fillStyle = bm.color || "#6bcb77";
              ctx.beginPath();
              ctx.moveTo(tx - 6, headerH);
              ctx.lineTo(tx + 6, headerH);
              ctx.lineTo(tx, headerH + 6);
              ctx.fill();

              ctx.font = "bold 10px sans-serif";
              const textW = ctx.measureText(bm.name).width;
              // Draw bookmark label above the date row
              if (ganttHoverBookmark && ganttHoverBookmark.date === bm.date && ganttHoverBookmark.name === bm.name) {
                ctx.fillStyle = isLight ? "rgba(0,0,0,0.1)" : "rgba(255,255,255,0.2)";
                roundRect(ctx, tx - textW / 2 - 8, 4, textW + 16, 18, 4);
                ctx.fill();
                ctx.strokeStyle = isLight ? "#ccc" : "#555";
                ctx.lineWidth = 1;
                roundRect(ctx, tx - textW / 2 - 8, 4, textW + 16, 18, 4);
                ctx.stroke();
              }
              ctx.fillStyle = isLight ? "#1d2939" : "#fff";
              ctx.textAlign = "center";
              ctx.fillText(bm.name, tx, 17);
            }
          });
        }
      }

      function showBookmarkModal(bm) {
        const modal = document.createElement("div");
        modal.className = "popup-overlay note-popup";
        modal.style.position = "absolute";
        modal.style.left = "50%";
        modal.style.top = "50%";
        modal.style.transform = "translate(-50%, -50%)";
        modal.style.zIndex = "3000";
        modal.style.width = "280px";
        modal.style.padding = "20px";
        modal.style.background = state.theme === "light" ? "#fff" : "#1e1e2d";
        modal.style.border = state.theme === "light" ? "1px solid #ccc" : "1px solid #444";
        modal.style.borderRadius = "8px";
        modal.style.boxShadow = "0 8px 24px rgba(0,0,0,0.2)";
        modal.style.color = state.theme === "light" ? "#000" : "#fff";
        modal.style.fontFamily = "sans-serif";
        
        modal.onmousedown = (e) => e.stopPropagation();

        const title = document.createElement("h3");
        title.textContent = bm ? "Редактировать закладку" : "Новая закладка";
        title.style.marginTop = "0";
        title.style.marginBottom = "15px";
        modal.appendChild(title);

        const nameLabel = document.createElement("label");
        nameLabel.textContent = "Название:";
        nameLabel.style.display = "block";
        nameLabel.style.fontSize = "12px";
        nameLabel.style.marginBottom = "5px";
        modal.appendChild(nameLabel);

        const nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.value = bm ? bm.name : "Веха";
        nameInput.style.width = "100%";
        nameInput.style.marginBottom = "15px";
        nameInput.style.padding = "6px";
        nameInput.style.border = state.theme === "light" ? "1px solid #ccc" : "1px solid #555";
        nameInput.style.background = state.theme === "light" ? "#fff" : "#2a2a3e";
        nameInput.style.color = state.theme === "light" ? "#000" : "#fff";
        nameInput.style.borderRadius = "4px";
        modal.appendChild(nameInput);

        const dateLabel = document.createElement("label");
        dateLabel.textContent = "Дата (ГГГГ-ММ-ДД):";
        dateLabel.style.display = "block";
        dateLabel.style.fontSize = "12px";
        dateLabel.style.marginBottom = "5px";
        modal.appendChild(dateLabel);

        const dateInput = document.createElement("input");
        dateInput.type = "text";
        dateInput.value = bm ? bm.date : new Date().toISOString().split("T")[0];
        dateInput.style.width = "100%";
        dateInput.style.marginBottom = "15px";
        dateInput.style.padding = "6px";
        dateInput.style.border = state.theme === "light" ? "1px solid #ccc" : "1px solid #555";
        dateInput.style.background = state.theme === "light" ? "#fff" : "#2a2a3e";
        dateInput.style.color = state.theme === "light" ? "#000" : "#fff";
        dateInput.style.borderRadius = "4px";
        modal.appendChild(dateInput);

        const colorsLabel = document.createElement("label");
        colorsLabel.textContent = "Цвет:";
        colorsLabel.style.display = "block";
        colorsLabel.style.fontSize = "12px";
        colorsLabel.style.marginBottom = "5px";
        modal.appendChild(colorsLabel);

        const colorsDiv = document.createElement("div");
        colorsDiv.style.display = "flex";
        colorsDiv.style.gap = "8px";
        colorsDiv.style.flexWrap = "wrap";
        colorsDiv.style.marginBottom = "20px";
        
        const presetColors = ["#4d96ff", "#6bcb77", "#ff6b6b", "#feca57", "#9b59b6", "#34495e"];
        let selectedColor = bm ? bm.color : presetColors[0];
        
        presetColors.forEach(cp => {
          const cBtn = document.createElement("div");
          cBtn.style.width = "20px";
          cBtn.style.height = "20px";
          cBtn.style.borderRadius = "50%";
          cBtn.style.background = cp;
          cBtn.style.cursor = "pointer";
          cBtn.style.border = cp === selectedColor ? "2px solid " + (state.theme === "light" ? "#000" : "#fff") : "2px solid transparent";
          
          cBtn.onclick = () => {
            Array.from(colorsDiv.children).forEach(child => {
              child.style.border = "2px solid transparent";
            });
            cBtn.style.border = "2px solid " + (state.theme === "light" ? "#000" : "#fff");
            selectedColor = cp;
          };
          colorsDiv.appendChild(cBtn);
        });
        modal.appendChild(colorsDiv);

        const btnDiv = document.createElement("div");
        btnDiv.style.display = "flex";
        btnDiv.style.justifyContent = "flex-end";
        btnDiv.style.gap = "10px";

        if (bm) {
          const delBtn = document.createElement("button");
          delBtn.textContent = "Удалить";
          delBtn.style.background = "#ff6b6b";
          delBtn.style.color = "#fff";
          delBtn.style.border = "none";
          delBtn.style.padding = "6px 12px";
          delBtn.style.borderRadius = "4px";
          delBtn.style.cursor = "pointer";
          delBtn.style.marginRight = "auto";
          delBtn.onclick = () => {
            const w = ws();
            w.ganttConfig.bookmarks = w.ganttConfig.bookmarks.filter((b) => b.id !== bm.id);
            document.body.removeChild(modal);
            markUnsaved();
            renderGantt();
            saveState();
          };
          btnDiv.appendChild(delBtn);
        }

        const cancelBtn = document.createElement("button");
        cancelBtn.textContent = "Отмена";
        cancelBtn.style.background = "transparent";
        cancelBtn.style.color = state.theme === "light" ? "#000" : "#fff";
        cancelBtn.style.border = state.theme === "light" ? "1px solid #ccc" : "1px solid #555";
        cancelBtn.style.padding = "6px 12px";
        cancelBtn.style.borderRadius = "4px";
        cancelBtn.style.cursor = "pointer";
        cancelBtn.onclick = () => {
          document.body.removeChild(modal);
        };
        btnDiv.appendChild(cancelBtn);

        const saveBtn = document.createElement("button");
        saveBtn.textContent = "Сохранить";
        saveBtn.style.background = "#4d96ff";
        saveBtn.style.color = "#fff";
        saveBtn.style.border = "none";
        saveBtn.style.padding = "6px 12px";
        saveBtn.style.borderRadius = "4px";
        saveBtn.style.cursor = "pointer";
        saveBtn.onclick = () => {
          const w = ws();
          if (!w.ganttConfig.bookmarks) w.ganttConfig.bookmarks = [];
          
          if (bm) {
            bm.name = nameInput.value || "Веха";
            bm.date = dateInput.value || new Date().toISOString().split("T")[0];
            bm.color = selectedColor;
          } else {
            w.ganttConfig.bookmarks.push({
              id: "b" + Date.now(),
              date: dateInput.value || new Date().toISOString().split("T")[0],
              name: nameInput.value || "Веха",
              color: selectedColor,
            });
          }
          
          document.body.removeChild(modal);
          markUnsaved();
          renderGantt();
          saveState();
        };
        btnDiv.appendChild(saveBtn);
        
        modal.appendChild(btnDiv);
        document.body.appendChild(modal);
        
        // Focus the input when opening wrapper
        setTimeout(() => { nameInput.focus(); nameInput.select(); }, 50);
      }

      function addGanttBookmark() {
        showBookmarkModal(null);
      }

      function openBookmarkEditor(bm) {
        showBookmarkModal(bm);
      }

      function roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h - r);
        ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        ctx.lineTo(x + r, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
      }

      // v0.5.7: scope-aware — frame blocks are "linked" via their own
      // scheme edges (dashed halo around related blocks)
      // v0.5.8: identity-based "related blocks" check — works for BOTH
      // normal edges (within the same scheme) AND cross-scheme links of
      // assemblies (resolved by the block's owning scope, so duplicated
      // ids between the root and frames stay unambiguous).
      // node — the node OBJECT; selObj — the selected node object (from
      // selectedNodeRefs) or an id string (legacy calls).
      function isNodeLinkedObj(node, selObj) {
        if (!node || !selObj) return false;
        let sel = selObj;
        if (typeof selObj === "string") sel = getNodeById(selObj);
        if (!sel || typeof sel !== "object") return false;
        const nid = node.id;
        const sid = sel.id;
        if (nid === sid) return false;
        // 1) internal edges: only when both blocks live in the SAME scheme
        const nodeScope = schemeScopeOfNodeObj(node);
        const selScope = schemeScopeOfNodeObj(sel);
        const sameScheme =
          nodeScope && selScope && nodeScope.data === selScope.data;
        if (sameScheme) {
          const edges = nodeScope.data.edges || [];
          if (
            edges.some(
              (e) =>
                (e.from === sid && e.to === nid) ||
                (e.to === sid && e.from === nid),
            )
          )
            return true;
        }
        // 2) cross-scheme links of the assembly
        const w = ws();
        if (w && w.kind === "assembly") {
          return (w.links || []).some((l) =>
            asmLinkEndpointTouches(l.from, node)
              ? asmLinkEndpointTouches(l.to, sel)
              : asmLinkEndpointTouches(l.to, node)
                ? asmLinkEndpointTouches(l.from, sel)
                : false,
          );
        }
        return false;
      }

      function ganttZoom(factor) {
        ws().ganttConfig.zoom = Math.max(
          0.1,
          Math.min(10, (ws().ganttConfig.zoom || 1) * factor),
        );
        renderGantt();
        saveState();
      }

      function ganttFit() {
        const w = ws();
        const body = document.getElementById("gantt-body");
        const bw = body.clientWidth - 160;
        const ganttNodes = getGanttNodes(w);
        if (ganttNodes.length === 0 || bw <= 0) return;
        const maxEnd = Math.max(
          ...ganttNodes.map((n) => n.ganttStart + n.ganttDuration),
        );
        if (isUnitsMode()) {
          // In units mode zoom = 1 fits maxEnd + 5 units exactly
          w.ganttConfig.zoom = 1;
        } else {
          const totalDays = Math.max(1, maxEnd + 5);
          w.ganttConfig.zoom =
            bw /
            (totalDays *
              (bw /
                Math.max(
                  1,
                  (new Date(w.ganttConfig.endDate) -
                    new Date(w.ganttConfig.startDate)) /
                    86400000,
                )));
          if (isNaN(w.ganttConfig.zoom) || w.ganttConfig.zoom <= 0)
            w.ganttConfig.zoom = 1;
        }
        renderGantt();
        saveState();
      }

      function setupGanttInteractions() {
        const body = document.getElementById("gantt-body");
        const canvas = document.getElementById("gantt-canvas");

        canvas.addEventListener("mousemove", (e) => {
          if (ganttDragging || ganttResizing) return;
          const w = ws();
          const gc = w.ganttConfig;
          const unitsMode = gc.timeMode === "units";
          const rect = canvas.getBoundingClientRect();
          const mx = e.clientX - rect.left;
          const my = e.clientY - rect.top;
          const headerH = 56;
          const rowH = 32;
          const ganttNodes = getGanttNodes(w);
          let totalDays;
          let startDate = null;
          if (unitsMode) {
            let maxEnd = 10;
            w.nodes.forEach((n) => {
              if (n.inGantt === false || n.shape === "note") return;
              maxEnd = Math.max(maxEnd, (n.ganttStart || 0) + (n.ganttDuration || 3));
            });
            totalDays = Math.max(10, maxEnd + 5);
          } else {
            startDate = new Date(gc.startDate);
            const endDate = new Date(gc.endDate);
            totalDays = Math.max(1, (endDate - startDate) / 86400000);
          }
          const bw = body.clientWidth;
          const pxPerDay = ((bw - 160) / totalDays) * (gc.zoom || 1);

          let newHoverBookmark = null;
          if (!unitsMode && my < headerH && gc.bookmarks && gc.bookmarks.length > 0) {
            for (const bm of gc.bookmarks) {
              const bmDate = new Date(bm.date);
              const bmDay = (bmDate - startDate) / 86400000;
              const tx = 160 + bmDay * pxPerDay;
              if (Math.abs(mx - tx) < 40 && my < 22) {
                newHoverBookmark = bm;
                break;
              }
            }
          }

          let rowNode = null;
          let rowStart = headerH;
          let rowIdx = -1;
          for (let i = 0; i < ganttNodes.length; i++) {
            const hasTodos = ganttNodes[i].todos && ganttNodes[i].todos.length > 0;
            const taskHR =
              rowH +
              (ganttNodes[i].ganttExpanded && hasTodos
                ? ganttNodes[i].todos.length * 20
                : 0);
            if (my >= rowStart && my <= rowStart + taskHR) {
              rowNode = ganttNodes[i];
              rowIdx = i;
              break;
            }
            rowStart += taskHR;
          }

          let newHoverRowIdx = -1;
          let newHoverResizeSide = null;

          if (rowNode && mx > 150) {
            newHoverRowIdx = rowIdx;
            const barX = 160 + (rowNode.ganttStart || 0) * pxPerDay;
            const barW = Math.max(4, (rowNode.ganttDuration || 3) * pxPerDay);
            // Check todo bar hover first (if expanded and over todo area)
            let todoHoverSide = null;
            if (rowNode.ganttExpanded && rowNode.todos && my >= rowStart + rowH) {
              const tidx = Math.floor((my - (rowStart + rowH)) / 20);
              if (tidx >= 0 && tidx < rowNode.todos.length) {
                const todo = rowNode.todos[tidx];
                if (todo.todoTimed) {
                  const todoBarX = 160 + (rowNode.ganttStart + todo.todoStart) * pxPerDay;
                  const todoBarW = Math.max(4, todo.todoDuration * pxPerDay);
                  const todoBarY = rowStart + rowH + tidx * 20 + 2;
                  const todoBarH = 16;
                  if (my >= todoBarY && my <= todoBarY + todoBarH) {
                    if (mx >= todoBarX - 4 && mx <= todoBarX + 4) todoHoverSide = "todo-left";
                    else if (mx >= todoBarX + todoBarW - 4 && mx <= todoBarX + todoBarW + 4) todoHoverSide = "todo-right";
                  }
                }
              }
            }
            if (todoHoverSide) {
              newHoverResizeSide = todoHoverSide;
            } else if (my >= rowStart + 4 && my <= rowStart + rowH - 4) {
              if (mx >= barX - 4 && mx <= barX + 4) newHoverResizeSide = "left";
              else if (mx >= barX + barW - 4 && mx <= barX + barW + 4)
                newHoverResizeSide = "right";
            }
          } else if (rowNode && mx <= 150) {
            newHoverRowIdx = rowIdx;
          }

          if (newHoverBookmark) canvas.style.cursor = "pointer";
          else if (newHoverResizeSide && (newHoverResizeSide.startsWith("todo-") || newHoverResizeSide === "left" || newHoverResizeSide === "right")) canvas.style.cursor = "ew-resize";
          else if (newHoverRowIdx >= 0 && mx <= 150)
            canvas.style.cursor = "ns-resize";
          else if (newHoverRowIdx >= 0 && mx > 150 && !newHoverResizeSide)
            canvas.style.cursor = "pointer";
          else if (hitTestGanttLink(mx, my))
            canvas.style.cursor = "pointer";
          else canvas.style.cursor = "default";

          if (
            ganttHoverBookmark !== newHoverBookmark ||
            ganttHoverRowIdx !== newHoverRowIdx ||
            ganttHoverResizeSide !== newHoverResizeSide
          ) {
            ganttHoverBookmark = newHoverBookmark;
            ganttHoverRowIdx = newHoverRowIdx;
            ganttHoverResizeSide = newHoverResizeSide;
            renderGantt();
          }
        });

        canvas.addEventListener("mouseleave", () => {
          if (!ganttDragging && !ganttResizing) {
            if (ganttHoverRowIdx !== -1 || ganttHoverBookmark !== null) {
              ganttHoverRowIdx = -1;
              ganttHoverResizeSide = null;
              ganttHoverBookmark = null;
              renderGantt();
            }
          }
        });

        canvas.addEventListener("mousedown", (e) => {
          const w = ws();
          const gc = w.ganttConfig;
          const unitsMode = gc.timeMode === "units";
          const rect = canvas.getBoundingClientRect();
          const mx = e.clientX - rect.left;
          const my = e.clientY - rect.top;
          const headerH = 56;
          const rowH = 32;
          const ganttNodes = getGanttNodes(w);
          let totalDays;
          let startDate = null;
          if (unitsMode) {
            let maxEnd = 10;
            w.nodes.forEach((n) => {
              if (n.inGantt === false || n.shape === "note") return;
              maxEnd = Math.max(maxEnd, (n.ganttStart || 0) + (n.ganttDuration || 3));
            });
            totalDays = Math.max(10, maxEnd + 5);
          } else {
            startDate = new Date(gc.startDate);
            const endDate = new Date(gc.endDate);
            totalDays = Math.max(1, (endDate - startDate) / 86400000);
          }
          const bw = body.clientWidth;
          const pxPerDay = ((bw - 160) / totalDays) * (gc.zoom || 1);

          let rowNode = null;
          let rowStart = headerH;
          let rowIdx = -1;
          for (let i = 0; i < ganttNodes.length; i++) {
            const hasTodos = ganttNodes[i].todos && ganttNodes[i].todos.length > 0;
            const taskHR =
              rowH +
              (ganttNodes[i].ganttExpanded && hasTodos
                ? ganttNodes[i].todos.length * 20
                : 0);
            if (my >= rowStart && my <= rowStart + taskHR) {
              rowNode = ganttNodes[i];
              rowIdx = i;
              break;
            }
            rowStart += taskHR;
          }

          if (!rowNode) {
            if (!unitsMode && my < headerH && gc.bookmarks && gc.bookmarks.length > 0) {
              for (const bm of gc.bookmarks) {
                const bmDate = new Date(bm.date);
                const bmDay = (bmDate - startDate) / 86400000;
                const tx = 160 + bmDay * pxPerDay;
                if (Math.abs(mx - tx) < 40 && my < 22) {
                  openBookmarkEditor(bm);
                  return;
                }
              }
            }
            // Click on a dependency link toggles the freeze flag
            const linkHit = hitTestGanttLink(mx, my);
            if (linkHit) {
              const edge = getEdgeById(linkHit.edgeId);
              if (edge) {
                edge.freeze = !edge.freeze;
                markUnsaved();
                saveState();
                renderGraph();
                renderGantt();
                updatePanel();
              }
              return;
            }
            clearSelection();
            return;
          }

          if (
            mx >= 135 &&
            mx <= 155 &&
            my >= rowStart &&
            my <= rowStart + 32 &&
            rowNode.todos &&
            rowNode.todos.length > 0
          ) {
            rowNode.ganttExpanded = !rowNode.ganttExpanded;
            markUnsaved();
            renderGantt();
            return;
          }

          if (
            rowNode.ganttExpanded &&
            rowNode.todos &&
            rowNode.todos.length > 0 &&
            my > rowStart + 32
          ) {
            const tidx = Math.floor((my - (rowStart + 32)) / 20);
            if (tidx >= 0 && tidx < rowNode.todos.length) {
              const todo = rowNode.todos[tidx];
              if (todo.todoTimed && mx > 150) {
                // Click on a timed todo bar in Gantt chart area
                applyGanttRowSelection(rowNode.id, false, false);
                const todoBarX = 160 + (rowNode.ganttStart + todo.todoStart) * pxPerDay;
                const todoBarW = Math.max(4, todo.todoDuration * pxPerDay);
                const todoBarY = rowStart + 32 + tidx * 20 + 2;
                const todoBarH = 16;

                if (mx >= todoBarX - 4 && mx <= todoBarX + 4 && my >= todoBarY && my <= todoBarY + todoBarH) {
                  // Left resize handle
                  ganttTodoResizing = { nodeId: rowNode.id, todoIdx: tidx, side: "left" };
                  ganttDragStart = mx;
                  ganttDragOrigStart = todo.todoStart;
                  ganttDragOrigDuration = todo.todoDuration;
                } else if (mx >= todoBarX + todoBarW - 4 && mx <= todoBarX + todoBarW + 4 && my >= todoBarY && my <= todoBarY + todoBarH) {
                  // Right resize handle
                  ganttTodoResizing = { nodeId: rowNode.id, todoIdx: tidx, side: "right" };
                  ganttDragStart = mx;
                  ganttDragOrigStart = todo.todoStart;
                  ganttDragOrigDuration = todo.todoDuration;
                } else if (mx >= todoBarX && mx <= todoBarX + todoBarW && my >= todoBarY && my <= todoBarY + todoBarH) {
                  // Click on bar body - toggle done
                  todo.done = !todo.done;
                  markUnsaved();
                  renderGantt();
                  renderGraph();
                  if (selectedNodes.length === 1 && selectedNodes[0] === rowNode.id)
                    renderTodoList(rowNode);
                }
              } else if (mx <= 150) {
                // Click on left side (name) - toggle done
                todo.done = !todo.done;
                markUnsaved();
                renderGantt();
                renderGraph();
                if (selectedNodes.length === 1 && selectedNodes[0] === rowNode.id)
                  renderTodoList(rowNode);
              }
              return;
            }
          }

          const node = rowNode;
          const barX = 160 + (node.ganttStart || 0) * pxPerDay;
          const barW = Math.max(4, (node.ganttDuration || 3) * pxPerDay);
          const barY = rowStart + 4;
          const barH = rowH - 8;

          if (
            mx >= barX - 4 &&
            mx <= barX + barW + 4 &&
            my >= barY &&
            my <= barY + barH
          ) {
            // Selection with Ctrl/Shift (like a file explorer), drag follows
            applyGanttRowSelection(node.id, e.ctrlKey || e.metaKey, e.shiftKey);

            if (mx >= barX - 4 && mx <= barX + 4) {
              ganttResizing = {
                nodeId: node.id,
                side: "left",
                frozenOrigStarts: captureFrozenOrigStarts(node.id),
              };
              ganttDragStart = mx;
              ganttDragOrigStart = node.ganttStart;
              ganttDragOrigDuration = node.ganttDuration;
            } else if (mx >= barX + barW - 4 && mx <= barX + barW + 4) {
              ganttResizing = {
                nodeId: node.id,
                side: "right",
                frozenOrigStarts: captureFrozenOrigStarts(node.id),
              };
              ganttDragStart = mx;
              ganttDragOrigStart = node.ganttStart;
              ganttDragOrigDuration = node.ganttDuration;
            } else {
              ganttDragging = { nodeId: node.id, origStarts: {} };
              // Capture original starts of all selected nodes AND their frozen
              // dependents (transitively) so dragging shifts them idempotently
              Object.assign(ganttDragging.origStarts, captureFrozenOrigStarts(node.id));
              const captured = new Set(selectedNodes);
              selectedNodes.forEach((id) => {
                const n = getNodeById(id);
                if (n) ganttDragging.origStarts[id] = n.ganttStart || 0;
              });
              let frontier = [...selectedNodes];
              while (frontier.length > 0) {
                const next = [];
                ws().edges.forEach((fe) => {
                  if (fe.freeze && frontier.includes(fe.from) && !captured.has(fe.to)) {
                    const dep = getNodeById(fe.to);
                    if (dep && dep.inGantt !== false && dep.shape !== "note") {
                      ganttDragging.origStarts[fe.to] = dep.ganttStart || 0;
                      captured.add(fe.to);
                      next.push(fe.to);
                    }
                  }
                });
                frontier = next;
              }
              ganttDragStart = mx;
            }
          } else {
            // Click on a dependency link toggles the freeze flag
            const linkHit = hitTestGanttLink(mx, my);
            if (linkHit) {
              const edge = getEdgeById(linkHit.edgeId);
              if (edge) {
                edge.freeze = !edge.freeze;
                markUnsaved();
                saveState();
                renderGraph();
                renderGantt();
                updatePanel();
              }
              return;
            }
            // Clicks in the row-label column (mx <= 150) belong to the
            // vertical reorder handler: NEVER clear the multi-selection
            // there, otherwise a group vertical drag would move only one row.
            if (mx > 150) clearSelection();
          }
        });

        document.addEventListener("mousemove", (e) => {
          if (!ganttDragging && !ganttResizing && !ganttTodoResizing) return;
          const w = ws();
          const gc = w.ganttConfig;
          const body = document.getElementById("gantt-body");
          const canvas = document.getElementById("gantt-canvas");
          const rect = canvas.getBoundingClientRect();
          const mx = e.clientX - rect.left;
          const unitsMode = gc.timeMode === "units";
          let totalDays;
          if (unitsMode) {
            let maxEnd = 10;
            w.nodes.forEach((n) => {
              if (n.inGantt === false || n.shape === "note") return;
              maxEnd = Math.max(maxEnd, (n.ganttStart || 0) + (n.ganttDuration || 3));
            });
            totalDays = Math.max(10, maxEnd + 5);
          } else {
            const startDate = new Date(gc.startDate);
            const endDate = new Date(gc.endDate);
            totalDays = Math.max(1, (endDate - startDate) / 86400000);
          }
          const bw = body.clientWidth;
          const pxPerDay = ((bw - 160) / totalDays) * (gc.zoom || 1);
          const deltaDays = (mx - ganttDragStart) / pxPerDay;

          if (ganttDragging) {
            // Move all selected rows together, plus their frozen dependents
            // (all origins captured at drag start — idempotent across mousemove events)
            Object.keys(ganttDragging.origStarts).forEach((id) => {
              const n = getNodeById(id);
              if (!n) return;
              n.ganttStart = Math.max(0, Math.round(ganttDragging.origStarts[id] + deltaDays));
            });
            renderGantt();
          } else if (ganttResizing) {
            const node = getNodeById(ganttResizing.nodeId);
            if (node) {
              const oldDur = node.ganttDuration;
              let frozenDelta = null;
              if (ganttResizing.side === "left") {
                const newStart = Math.max(
                  0,
                  Math.round(ganttDragOrigStart + deltaDays),
                );
                const newDuration =
                  ganttDragOrigStart + ganttDragOrigDuration - newStart;
                if (newDuration >= 1) {
                  node.ganttStart = newStart;
                  node.ganttDuration = newDuration;
                  // Shifting the START of the mother task shifts the start
                  // (and thus the end) of frozen dependents by the same delta
                  frozenDelta = newStart - ganttDragOrigStart;
                  // Rescale timed todos proportionally
                  if (newDuration !== oldDur) {
                    rescaleTimedTodos(node, ganttDragOrigDuration, newDuration);
                  }
                }
              } else {
                const newDuration = Math.max(
                  1,
                  Math.round(ganttDragOrigDuration + deltaDays),
                );
                node.ganttDuration = newDuration;
                // Shifting the END of the mother task shifts the frozen
                // dependents by the same delta (their duration is preserved)
                frozenDelta = newDuration - ganttDragOrigDuration;
                // Rescale timed todos proportionally
                if (newDuration !== oldDur) {
                  rescaleTimedTodos(node, ganttDragOrigDuration, newDuration);
                }
              }
              // Move the frozen dependents (transitively) by the same delta.
              // Idempotent: origins were captured at mousedown.
              if (frozenDelta !== null && ganttResizing.frozenOrigStarts) {
                Object.keys(ganttResizing.frozenOrigStarts).forEach((id) => {
                  const dep = getNodeById(id);
                  if (!dep) return;
                  dep.ganttStart = Math.max(
                    0,
                    Math.round(ganttResizing.frozenOrigStarts[id] + frozenDelta),
                  );
                });
              }
              renderGantt();
            }
          } else if (ganttTodoResizing) {
            const node = getNodeById(ganttTodoResizing.nodeId);
            if (node && node.todos && node.todos[ganttTodoResizing.todoIdx]) {
              const todo = node.todos[ganttTodoResizing.todoIdx];
              const origStart = ganttDragOrigStart;
              const origDur = ganttDragOrigDuration;
              if (ganttTodoResizing.side === "left") {
                const newStart = Math.max(0, Math.round(origStart + deltaDays));
                const newDur = origStart + origDur - newStart;
                if (newDur >= 1) {
                  todo.todoStart = newStart;
                  todo.todoDuration = newDur;
                }
              } else {
                const newEnd = Math.max(origStart + 1, Math.round(origStart + origDur + deltaDays));
                todo.todoDuration = newEnd - origStart;
              }
              // Auto-expand parent if todo exceeds parent boundary
              if (todo.todoStart + todo.todoDuration > node.ganttDuration) {
                node.ganttDuration = todo.todoStart + todo.todoDuration;
              }
              markUnsaved();
              renderGantt();
            }
          }
        });

        document.addEventListener("mouseup", () => {
          if (ganttDragging || ganttResizing || ganttTodoResizing) {
            if (!isUnitsMode()) autoExtendGanttEndDate();
            markUnsaved();
            saveState();
            // Update panel if node is selected
            if (ganttTodoResizing) {
              const node = getNodeById(ganttTodoResizing.nodeId);
              if (node && selectedNodes.length === 1 && selectedNodes[0] === node.id) {
                renderTodoList(node);
              }
            }
            if (ganttDragging && selectedNodes.length > 0) updatePanel();
          }
          ganttDragging = null;
          ganttResizing = null;
          ganttTodoResizing = null;
        });
      }

      function setupGanttReorder() {
        const canvas = document.getElementById("gantt-canvas");
        let reorderDrag = null;

        canvas.addEventListener("mousedown", (e) => {
          const w = ws();
          const rect = canvas.getBoundingClientRect();
          const mx = e.clientX - rect.left;
          const my = e.clientY - rect.top;
          const headerH = 56;
          const rowH = 32;
          const ganttNodes = getGanttNodes(w);

          if (mx < 150 && mx > 0) {
            let rowStart = headerH;
            let rowIdx = -1;
            for (let i = 0; i < ganttNodes.length; i++) {
              const gn = ganttNodes[i];
              const hasTodos = gn.todos && gn.todos.length > 0;
              const taskHR =
                rowH +
                (gn.ganttExpanded && hasTodos ? gn.todos.length * 20 : 0);
              if (my >= rowStart && my <= rowStart + taskHR) {
                rowIdx = i;
                break;
              }
              rowStart += taskHR;
            }

            if (
              rowIdx >= 0 &&
              rowIdx < ganttNodes.length &&
              my <= rowStart + rowH
            ) {
              const clicked = ganttNodes[rowIdx];
              reorderDrag = {
                fromIdx: rowIdx,
                startY: my,
                clickedId: clicked.id,
                ctrl: e.ctrlKey || e.metaKey,
                shift: e.shiftKey,
                moved: false,
              };
              e.stopPropagation();
            }
          }
        });

        document.addEventListener("mousemove", (e) => {
          if (!reorderDrag) return;
          const w = ws();
          const canvas = document.getElementById("gantt-canvas");
          const rect = canvas.getBoundingClientRect();
          const my = e.clientY - rect.top;
          const headerH = 56;
          const rowH = 32;
          const ganttNodes = getGanttNodes(w);

          if (Math.abs(my - reorderDrag.startY) > 3) reorderDrag.moved = true;

          let rowStart = headerH;
          let toIdx = ganttNodes.length - 1;
          for (let i = 0; i < ganttNodes.length; i++) {
            const gn = ganttNodes[i];
            const hasTodos = gn.todos && gn.todos.length > 0;
            const taskHR =
              rowH +
              (gn.ganttExpanded && hasTodos ? gn.todos.length * 20 : 0);
            if (my >= rowStart && my <= rowStart + taskHR) {
              toIdx = i;
              break;
            }
            rowStart += taskHR;
          }
          toIdx = Math.max(0, Math.min(ganttNodes.length - 1, toIdx));

          if (ganttReorderTargetIdx !== toIdx) {
            ganttReorderTargetIdx = toIdx;
            renderGantt();
          }
        });

        document.addEventListener("mouseup", (e) => {
          if (!reorderDrag) return;
          const w = ws();
          const canvas = document.getElementById("gantt-canvas");
          const rect = canvas.getBoundingClientRect();
          const my = e.clientY - rect.top;
          const headerH = 56;
          const rowH = 32;
          const ganttNodes = getGanttNodes(w);

          let rowStart = headerH;
          let toIdx = ganttNodes.length - 1;
          for (let i = 0; i < ganttNodes.length; i++) {
            const gn = ganttNodes[i];
            const hasTodos = gn.todos && gn.todos.length > 0;
            const taskHR =
              rowH +
              (gn.ganttExpanded && hasTodos ? gn.todos.length * 20 : 0);
            if (my >= rowStart && my <= rowStart + taskHR) {
              toIdx = i;
              break;
            }
            rowStart += taskHR;
          }
          toIdx = Math.max(0, Math.min(ganttNodes.length - 1, toIdx));

          if (!reorderDrag.moved) {
            // Simple click on the row label: selection (Ctrl toggle / Shift range)
            applyGanttRowSelection(reorderDrag.clickedId, reorderDrag.ctrl, reorderDrag.shift);
          } else {
            // Group move: if the clicked row is part of a multi-selection,
            // all selected rows move together (non-consecutive rows are
            // collected into one contiguous block without gaps).
            let movingIds;
            if (
              selectedNodes.includes(reorderDrag.clickedId) &&
              selectedNodes.length > 1
            ) {
              movingIds = ganttNodes.map((n) => n.id).filter((id) => selectedNodes.includes(id));
            } else {
              movingIds = [reorderDrag.clickedId];
            }
            const movingSet = new Set(movingIds);
            const movingNodes = ganttNodes.filter((n) => movingSet.has(n.id));

            const targetNode = ganttNodes[toIdx];
            const rest = w.nodes.filter((n) => !movingSet.has(n.id));
            let insertAtRest;
            if (targetNode && !movingSet.has(targetNode.id)) {
              insertAtRest = rest.indexOf(targetNode);
            } else {
              // Target is part of the moving group: anchor to the first
              // non-moving row at or after the target position
              let anchor = null;
              for (let i = toIdx; i < ganttNodes.length; i++) {
                if (!movingSet.has(ganttNodes[i].id)) {
                  anchor = ganttNodes[i];
                  break;
                }
              }
              insertAtRest = anchor ? rest.indexOf(anchor) : rest.length;
            }
            if (insertAtRest < 0 || insertAtRest === undefined) insertAtRest = rest.length;
            rest.splice(insertAtRest, 0, ...movingNodes);

            // Frozen dependents follow their mothers when rows are moved:
            // every row frozen (transitively) to a moved row is re-inserted
            // right below it, so frozen groups stay together.
            const movedIdList = movingNodes.map((n) => n.id);
            movedIdList.forEach((mid) => {
              const depIds = getFrozenDependents(mid)
                .map((n) => n.id)
                .filter((id) => !movedIdList.includes(id));
              if (depIds.length === 0) return;
              const depSet = new Set(depIds);
              const depNodes = [];
              const withoutDeps = rest.filter((n) => {
                if (depSet.has(n.id)) { depNodes.push(n); return false; }
                return true;
              });
              if (depNodes.length === 0) return;
              const mi = withoutDeps.findIndex((n) => n.id === mid);
              if (mi >= 0) {
                withoutDeps.splice(mi + 1, 0, ...depNodes);
                rest.length = 0;
                rest.push(...withoutDeps);
              }
            });

            w.nodes = rest;

            markUnsaved();
            renderGraph();
            saveState();
          }
          reorderDrag = null;
          ganttReorderTargetIdx = -1;
          renderGantt();
        });
      }

      function setupGanttResize() {
        const handle = document.getElementById("gantt-resize");
        const panel = document.getElementById("gantt-panel");
        let resizing = false;
        let startY = 0;
        let startH = 0;

        handle.addEventListener("mousedown", (e) => {
          e.preventDefault();
          resizing = true;
          startY = e.clientY;
          startH = panel.offsetHeight;
        });

        document.addEventListener("mousemove", (e) => {
          if (!resizing) return;
          const delta = startY - e.clientY;
          const newH = Math.max(
            100,
            Math.min(window.innerHeight - 100, startH + delta),
          );
          panel.style.height = newH + "px";
          renderGantt();
        });

        document.addEventListener("mouseup", () => {
          if (resizing) {
            resizing = false;
            renderGantt();
          }
        });
      }

      function setupGanttToggle() {
        const btn = document.getElementById("gantt-toggle");
        const panel = document.getElementById("gantt-panel");
        const content = document.getElementById("gantt-content");

        // v0.5.11: собственный значок диаграмм Ганта в заголовке бара
        // (вместо слов «Диаграмма Ганта»)
        const GANTT_ICON_HTML =
          '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" style="display:block;">' +
          '<rect x="1.5" y="2.5" width="9" height="3" rx="1" fill="currentColor" />' +
          '<rect x="4.5" y="6.5" width="10" height="3" rx="1" fill="currentColor" opacity="0.85" />' +
          '<rect x="2.5" y="10.5" width="7" height="3" rx="1" fill="currentColor" opacity="0.7" />' +
          "</svg>";
        const setToggleLabel = (expanded) => {
          // v0.5.12: кроме значка — надпись «Диаграммы Ганта»
          btn.innerHTML =
            GANTT_ICON_HTML +
            '<span style="font-size:11px;">Диаграммы Ганта</span>' +
            '<span style="font-size:9px;">' +
            (expanded ? "▼" : "▲") +
            "</span>";
          btn.title = "Диаграммы Ганта (показать/скрыть)";
        };
        setToggleLabel(true);

        btn.addEventListener("click", () => {
          const isCollapsed = panel.classList.contains("collapsed");
          if (isCollapsed) {
            panel.classList.remove("collapsed");
            content.style.display = "flex";
            setToggleLabel(true);
            panel.style.height = "280px";
          } else {
            panel.classList.add("collapsed");
            content.style.display = "none";
            setToggleLabel(false);
          }
          setTimeout(() => renderGantt(), 50);
        });
      }

      let activeInlineEdit = null;

      // v0.5.7: ref — the node object (identity-based scope resolution)
      function startInlineEditNode(nodeId, ref) {
        const node = ref || getNodeById(nodeId);
        if (!node) return;
        if (activeInlineEdit) finishInlineEdit();

        const input = document.createElement("input");
        input.type = "text";
        input.value = node.name;
        input.className = "inline-edit-input";
        input.style.cssText = `position:absolute;z-index:1000;font-size:12px;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--accent);border-radius:3px;padding:2px 4px;outline:none;text-align:center;pointer-events:auto;`;
        
        input.onmousedown = (e) => e.stopPropagation();

        const w = ws();
        const gt = w.graphTransform;
        // v0.5.7: scope-aware — a block inside an assembly frame is
        // positioned relative to its frame origin (recomputed live so the
        // input follows frame drags)
        const editScope = schemeScopeOfNodeObj(node);
        const isNote = node.shape === "note";
        const nodeW = isNote
          ? (node.noteCollapsed ? NOTE_SPINE_W : (node.w || 160))
          : NODE_W;
        const nodeH = isNote
          ? (node.noteCollapsed ? NOTE_SPINE_H : (node.h || 100))
          : NODE_H;
        const updatePos = () => {
          let offX = 0, offY = 0;
          if (editScope && editScope.frame) {
            offX = editScope.frame.x + ASM_PAD - (editScope.frame._ox || 0);
            offY = editScope.frame.y + ASM_HDR + ASM_PAD - (editScope.frame._oy || 0);
          }
          if (isNote) {
            // Notes are anchored at their top-left corner
            input.style.left = (node.x + offX) * gt.scale + gt.x + "px";
            input.style.top = (node.y + offY + nodeH / 2) * gt.scale + gt.y + "px";
          } else {
            input.style.left =
              (node.x + offX) * gt.scale + gt.x - (nodeW * gt.scale) / 2 + "px";
            input.style.top =
              (node.y + offY) * gt.scale + gt.y + "px";
          }
          input.style.width = nodeW * gt.scale + "px";
          input.style.transform = "translateY(-50%)";
        };
        updatePos();

        document.getElementById("graph-area").appendChild(input);
        setTimeout(() => {
          input.focus();
          input.select();
        }, 10);

        const finish = () => {
          if (!input.parentElement) return;
          const newName = input.value.trim();
          if (newName && newName !== node.name) {
            node.name = newName;
            markUnsaved();
            renderGraph();
            renderGantt();
            updatePanel();
          }
          input.remove();
          activeInlineEdit = null;
        };

        input.onblur = finish;
        input.onkeydown = (ev) => {
          ev.stopPropagation();
          if (ev.key === "Enter") finish();
          if (ev.key === "Escape") {
            input.remove();
            activeInlineEdit = null;
          }
        };
        activeInlineEdit = { type: "node", id: nodeId, input, updatePos };
      }

      // v0.5.7: ref — the edge object (identity-based scope resolution)
      function startInlineEditEdge(edgeId, ref) {
        const edge = ref || getEdgeById(edgeId);
        if (!edge) return;
        // v0.5.8: a cross-scheme link of an assembly — its endpoints are
        // {node}/{frame,block} objects resolved to virtual absolute nodes
        const isLink = edge.from && typeof edge.from === "object";
        let n1 = null;
        let n2 = null;
        let edgeScope0 = null;
        if (isLink) {
          n1 = asmLinkEndpointNode(edge.from);
          n2 = asmLinkEndpointNode(edge.to);
        } else {
          // endpoints resolve in the edge's OWN scheme (collision-safe)
          edgeScope0 =
            findSchemeScopeOfObj(edge) || findSchemeScopeOfId(edgeId);
          const scopeNodes0 = edgeScope0 ? edgeScope0.data.nodes || [] : ws().nodes;
          n1 = scopeNodes0.find((n) => n.id === edge.from);
          n2 = scopeNodes0.find((n) => n.id === edge.to);
        }
        if (!n1 || !n2) return;
        if (activeInlineEdit) finishInlineEdit();

        const input = document.createElement("input");
        input.type = "text";
        input.value = edge.label || "";
        input.className = "inline-edit-input";
        input.style.cssText = `position:absolute;z-index:1000;font-size:11px;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--accent);border-radius:3px;padding:2px 4px;outline:none;text-align:center;width:120px;pointer-events:auto;`;
        
        input.onmousedown = (e) => e.stopPropagation();

        const w = ws();
        const gt = w.graphTransform;
        // v0.5.7: scope-aware — an edge inside an assembly frame is
        // positioned relative to its frame origin (live)
        const editScope = edgeScope0;
        const updatePos = () => {
          let offX = 0, offY = 0;
          if (editScope && editScope.frame) {
            offX = editScope.frame.x + ASM_PAD - (editScope.frame._ox || 0);
            offY = editScope.frame.y + ASM_HDR + ASM_PAD - (editScope.frame._oy || 0);
          }
          const mx = (n1.x + n2.x) / 2 + offX;
          const my = (n1.y + n2.y) / 2 + offY;
          // v0.5.7: the inline editor follows the (positionable) note —
          // anchor + offset, not strictly the line center
          const lay = getEdgeNoteLayout(n1, n2, edge);
          const px = lay.x + offX;
          const py = lay.y + offY;
          input.style.left = px * gt.scale + gt.x - 60 + "px";
          input.style.top = py * gt.scale + gt.y - 10 + "px";
        };
        updatePos();

        document.getElementById("graph-area").appendChild(input);
        setTimeout(() => {
          input.focus();
          input.select();
        }, 10);

        const finish = () => {
          if (!input.parentElement) return;
          const newLabel = input.value.trim();
          if (newLabel !== edge.label) {
            edge.label = newLabel;
            markUnsaved();
            renderGraph();
            updatePanel();
          }
          input.remove();
          activeInlineEdit = null;
        };

        input.onblur = finish;
        input.onkeydown = (ev) => {
          ev.stopPropagation();
          if (ev.key === "Enter") finish();
          if (ev.key === "Escape") {
            input.remove();
            activeInlineEdit = null;
          }
        };
        activeInlineEdit = { type: "edge", id: edgeId, input, updatePos };
      }

      function finishInlineEdit() {
        if (activeInlineEdit) {
          activeInlineEdit.input.blur();
        }
      }

// ==================== AI CHAT MODULE ====================

// --- Left Panel Toggle ---
let leftPanelCollapsed = false;
let leftPanelResizing = false;
let leftPanelResizeStartX = 0;
let leftPanelResizeStartW = 0;

// v0.6.5: кнопка панели — ребёнок wrapper'а (CSS left:100%), движется
// вместе с панелью сама; остаётся только класс .collapsed
function toggleLeftPanel() {
  const panel = document.getElementById("left-panel");
  const btn = document.getElementById("left-panel-collapse-btn");
  const resize = document.getElementById("left-panel-resize");
  leftPanelCollapsed = !leftPanelCollapsed;
  if (leftPanelCollapsed) {
    panel.classList.add("collapsed");
    resize.style.display = "none";
    btn.textContent = "▶";
  } else {
    panel.classList.remove("collapsed");
    resize.style.display = "";
    btn.textContent = "◀";
  }
  btn.title = leftPanelCollapsed
    ? (window.VPI18N ? window.VPI18N.t("Развернуть панель") : "Развернуть панель")
    : (window.VPI18N ? window.VPI18N.t("Свернуть/развернуть панель") : "Свернуть/развернуть панель");
}

// --- Left Panel Resize ---
function setupLeftPanelResize() {
  const resizeHandle = document.getElementById("left-panel-resize");
  const panel = document.getElementById("left-panel");

  resizeHandle.addEventListener("mousedown", (e) => {
    if (leftPanelCollapsed) return;
    e.preventDefault();
    leftPanelResizing = true;
    leftPanelResizeStartX = e.clientX;
    leftPanelResizeStartW = panel.offsetWidth;
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";
  });

  document.addEventListener("mousemove", (e) => {
    if (!leftPanelResizing) return;
    const diff = e.clientX - leftPanelResizeStartX;
    const newW = Math.max(200, Math.min(600, leftPanelResizeStartW + diff));
    panel.style.width = newW + "px";
  });

  document.addEventListener("mouseup", () => {
    if (leftPanelResizing) {
      leftPanelResizing = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  });
}

// --- AI Settings Persistence ---
const AI_SETTINGS_KEY = "planner_ai_settings";

function loadAiSettings() {
  // Only loads text fields on startup; selects are populated after fetchModels
  try {
    const raw = window.vpStorage.get(AI_SETTINGS_KEY);
    if (raw) {
      const settings = JSON.parse(raw);
      const urlEl = document.getElementById("ai-api-url");
      const keyEl = document.getElementById("ai-api-key");
      if (urlEl && settings.apiUrl) urlEl.value = settings.apiUrl;
      if (keyEl && settings.apiKey) keyEl.value = settings.apiKey;
    }
  } catch (e) {
    console.warn("Failed to load AI settings", e);
  }
}

function saveAiSettings() {
  const settings = {
    apiUrl: document.getElementById("ai-api-url").value.trim(),
    apiKey: document.getElementById("ai-api-key").value.trim(),
    modelChat: document.getElementById("ai-model-chat").value,
    modelEmbed: document.getElementById("ai-model-embed").value,
  };
  try {
    window.vpStorage.set(AI_SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {
    console.warn("Failed to save AI settings", e);
  }
}

// Save only URL and key immediately (before fetch)
function saveAiSettingsUrlKey() {
  const settings = getAiSettings();
  settings.apiUrl = document.getElementById("ai-api-url").value.trim();
  settings.apiKey = document.getElementById("ai-api-key").value.trim();
  try {
    window.vpStorage.set(AI_SETTINGS_KEY, JSON.stringify(settings));
  } catch (e) {}
}

function getAiSettings() {
  try {
    const raw = window.vpStorage.get(AI_SETTINGS_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return { apiUrl: "", apiKey: "", modelChat: "", modelEmbed: "" };
}

// --- AI Settings Modal ---
function openAiSettings() {
  const overlay = document.getElementById("ai-settings-overlay");
  loadAiSettingsIntoForm();
  overlay.classList.add("active");
}

function closeAiSettings() {
  const overlay = document.getElementById("ai-settings-overlay");
  overlay.classList.remove("active");
}

function loadAiSettingsIntoForm() {
  const settings = getAiSettings();
  const urlEl = document.getElementById("ai-api-url");
  const keyEl = document.getElementById("ai-api-key");
  if (urlEl) urlEl.value = settings.apiUrl || "";
  if (keyEl) keyEl.value = settings.apiKey || "";
  // Auto-fetch models if we have a URL so selects get populated
  if (settings.apiUrl) {
    fetchAiModels().then(() => {
      // After models are loaded, restore selected values
      const chatEl = document.getElementById("ai-model-chat");
      const embedEl = document.getElementById("ai-model-embed");
      if (chatEl && settings.modelChat) chatEl.value = settings.modelChat;
      if (embedEl && settings.modelEmbed) embedEl.value = settings.modelEmbed;
    });
  }
}

// --- Fetch AI Models ---
async function fetchAiModels() {
  // Read URL and key directly from form (which was populated by loadAiSettingsIntoForm)
  const apiUrl = document.getElementById("ai-api-url").value.trim();
  const apiKey = document.getElementById("ai-api-key").value.trim();
  const statusEl = document.getElementById("ai-fetch-status");

  if (!apiUrl) {
    if (statusEl) { statusEl.textContent = "Укажите адрес сервера"; statusEl.className = "ai-settings-status error"; }
    return;
  }

  // Save URL/key immediately so they persist even if user doesn't click Save
  saveAiSettingsUrlKey();

  if (statusEl) { statusEl.textContent = "Загрузка..."; statusEl.className = "ai-settings-status"; }

  try {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = "Bearer " + apiKey;

    // Normalize URL: strip trailing slash
    const baseUrl = apiUrl.replace(/\/+$/, "");
    const resp = await fetch(baseUrl + "/models", { headers, signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const data = await resp.json();

    const models = (data.data || data.models || []).map(m => m.id || m.name || m).sort();
    if (models.length === 0) throw new Error("Модели не найдены");

    // Get saved model selections from the on-disk storage
    const savedSettings = getAiSettings();

    // Populate selects
    ["ai-model-chat", "ai-model-embed"].forEach(selectId => {
      const sel = document.getElementById(selectId);
      if (!sel) return;
      sel.innerHTML = '<option value="">-- выберите модель --</option>';
      models.forEach(m => {
        const opt = document.createElement("option");
        opt.value = m;
        opt.textContent = m;
        sel.appendChild(opt);
      });
    });

    // Restore saved model selections after populating options
    const chatEl = document.getElementById("ai-model-chat");
    const embedEl = document.getElementById("ai-model-embed");
    if (chatEl && savedSettings.modelChat && models.includes(savedSettings.modelChat)) chatEl.value = savedSettings.modelChat;
    if (embedEl && savedSettings.modelEmbed && models.includes(savedSettings.modelEmbed)) embedEl.value = savedSettings.modelEmbed;

    if (statusEl) { statusEl.textContent = "Найдено моделей: " + models.length; statusEl.className = "ai-settings-status ok"; }
  } catch (e) {
    if (statusEl) { statusEl.textContent = "Ошибка: " + e.message; statusEl.className = "ai-settings-status error"; }
  }
}

// --- System Prompt ---
// v0.6.0b: инструкции для нейросети вынесены в отдельный файл app/ai-prompt.js
// (публикует window.VPAIPROMPT) — текст промпта теперь можно править в любом
// текстовом редакторе, не трогая код приложения.
const AI_SYSTEM_PROMPT = (window.VPAIPROMPT && window.VPAIPROMPT.systemPrompt) || "";
if (!AI_SYSTEM_PROMPT) {
  console.warn("ai-prompt.js не загружен: системный промпт пуст. Проверьте <script src=\"ai-prompt.js\"> в index.html (должен идти ДО app.js).");
}

// --- Chat State ---
let chatMessages = [];
let aiGenerating = false;
let aiAbortController = null;
let lastAiSnapshot = null;
let schemeLocked = false;

// --- Chat History Persistence (per-workspace) ---
const CHAT_HISTORY_KEY_PREFIX = "planner_ai_chat_";

function getChatStorageKey() {
  const w = ws();
  if (!w || !w.wsId) return null;
  return CHAT_HISTORY_KEY_PREFIX + w.wsId;
}

function saveChatHistory() {
  const key = getChatStorageKey();
  if (!key) return;
  try {
    // Save last 100 messages max
    let toSave = chatMessages.slice(-100);
    let jsonStr = JSON.stringify(toSave);
    // If the record is too large for the storage (>4MB), strip rawResponse from older messages
    if (jsonStr.length > 4 * 1024 * 1024) {
      toSave = toSave.map((msg) => {
        // Keep rawResponse/debug only for the last 5 assistant messages
        if (msg.rawResponse || msg.debug) {
          const assistantMsgs = toSave.filter(m => m.role === "assistant" && (m.rawResponse || m.debug));
          const last5 = assistantMsgs.slice(-5);
          if (!last5.includes(msg)) {
            const copy = { ...msg };
            delete copy.rawResponse;
            delete copy.debug;
            return copy;
          }
        }
        return msg;
      });
      jsonStr = JSON.stringify(toSave);
    }
    window.vpStorage.set(key, jsonStr);
  } catch (e) {
    // If still too large, strip all rawResponse
    try {
      const toSave = chatMessages.slice(-100).map(msg => {
        if (msg.rawResponse || msg.debug) {
          const copy = { ...msg };
          delete copy.rawResponse;
          delete copy.debug;
          return copy;
        }
        return msg;
      });
      window.vpStorage.set(key, JSON.stringify(toSave));
    } catch (e2) {
      console.warn("Failed to save chat history", e2);
    }
  }
}

function loadChatHistory() {
  const key = getChatStorageKey();
  const container = document.getElementById("chat-messages");
  // Clear current messages display
  chatMessages = [];
  if (container) container.innerHTML = "";

  if (!key) return;

  try {
    // Try per-workspace key first
    let raw = window.vpStorage.get(key);
    // Fallback: migrate from global key if per-workspace key doesn't exist yet
    if (!raw) {
      const globalKey = "planner_ai_chat_history";
      raw = window.vpStorage.get(globalKey);
      if (raw) {
        // Migrate global chat to this workspace's key, then delete global
        window.vpStorage.set(key, raw);
        window.vpStorage.remove(globalKey);
      }
    }
    if (raw) {
      chatMessages = JSON.parse(raw);
      // Re-render loaded messages
      if (container) {
        chatMessages.forEach(msg => {
          renderChatMessage(msg.role, msg.content, msg.reasoning, false, msg.rawResponse, msg.debug);
        });
        container.scrollTop = container.scrollHeight;
      }
    }
  } catch (e) {
    console.warn("Failed to load chat history", e);
    chatMessages = [];
  }
}

function clearChatHistory() {
  if (aiGenerating) return; // Don't clear while AI is generating
  const key = getChatStorageKey();
  chatMessages = [];
  const container = document.getElementById("chat-messages");
  if (container) container.innerHTML = "";
  if (key) {
    try { window.vpStorage.remove(key); } catch(e) {}
  }
  // Reset AI snapshot so next message starts fresh
  lastAiSnapshot = null;
  const w = ws();
  if (w) lastAiSnapshot = getWorkspaceSnapshot(w);
}

// --- Lock/Unlock Scheme ---
function lockScheme() {
  schemeLocked = true;
  const graphArea = document.getElementById("graph-area");
  if (graphArea && !document.getElementById("scheme-locked-overlay")) {
    const overlay = document.createElement("div");
    overlay.id = "scheme-locked-overlay";
    overlay.className = "scheme-locked-overlay";
    overlay.innerHTML = "<span>🤖 Агент вносит изменения...</span>";
    graphArea.appendChild(overlay);
  }
}

function unlockScheme() {
  schemeLocked = false;
  const overlay = document.getElementById("scheme-locked-overlay");
  if (overlay) overlay.remove();
}

// --- Compute User Changes Since Last AI Response ---
function computeUserDiff() {
  if (!lastAiSnapshot) return null;
  try {
    const w = ws();
    if (!w) return null;
    const currentSnapshot = getWorkspaceSnapshot(w);
    if (currentSnapshot === lastAiSnapshot) return null;

    const before = JSON.parse(lastAiSnapshot);
    const after = JSON.parse(currentSnapshot);
    const diffs = [];

    // Find added nodes
    const beforeNodeIds = new Set(before.nodes.map(n => n.id));
    const afterNodeIds = new Set(after.nodes.map(n => n.id));
    after.nodes.forEach(n => {
      if (!beforeNodeIds.has(n.id)) {
        // v0.6.0b: без координат — расположение не входит в дифф
        diffs.push({ op: "add_node", node: { id: n.id, name: n.name, shape: n.shape, fill: n.fill, note: n.note, todos: n.todos, inGantt: n.inGantt, ganttStart: n.ganttStart, ganttDuration: n.ganttDuration } });
      }
    });

    // Find removed nodes
    before.nodes.forEach(n => {
      if (!afterNodeIds.has(n.id)) {
        diffs.push({ op: "remove_node", id: n.id });
      }
    });

    // Find updated nodes
    const afterNodeMap = {};
    after.nodes.forEach(n => { afterNodeMap[n.id] = n; });
    before.nodes.forEach(beforeNode => {
      const afterNode = afterNodeMap[beforeNode.id];
      if (!afterNode) return;
      const changes = {};
      // v0.6.0b: x/y исключены — координаты вычисляет программа
      const fieldsToCheck = ["name", "shape", "fill", "note", "inGantt", "ganttStart", "ganttDuration"];
      fieldsToCheck.forEach(f => {
        const bv = f === "x" || f === "y" ? Math.round(beforeNode[f]) : beforeNode[f];
        const av = f === "x" || f === "y" ? Math.round(afterNode[f]) : afterNode[f];
        if (JSON.stringify(bv) !== JSON.stringify(av)) changes[f] = av;
      });
      // Check todos
      if (JSON.stringify(beforeNode.todos) !== JSON.stringify(afterNode.todos)) {
        changes.todos = afterNode.todos;
      }
      if (Object.keys(changes).length > 0) {
        diffs.push({ op: "update_node", id: beforeNode.id, changes });
      }
    });

    // Find added edges
    const beforeEdgeKeys = new Set(before.edges.map(e => e.from + "->" + e.to));
    const afterEdgeKeys = new Set(after.edges.map(e => e.from + "->" + e.to));
    after.edges.forEach(e => {
      const key = e.from + "->" + e.to;
      if (!beforeEdgeKeys.has(key)) {
        diffs.push({ op: "add_connection", from: e.from, to: e.to, arrowEnd: e.arrowEnd, arrowStart: e.arrowStart, label: e.label });
      }
    });

    // Find removed edges
    before.edges.forEach(e => {
      const key = e.from + "->" + e.to;
      if (!afterEdgeKeys.has(key)) {
        diffs.push({ op: "remove_connection", from: e.from, to: e.to });
      }
    });

    // Find added subgraphs
    const beforeSgIds = new Set(before.subgraphs.map(s => s.id));
    const afterSgIds = new Set(after.subgraphs.map(s => s.id));
    after.subgraphs.forEach(s => {
      if (!beforeSgIds.has(s.id)) {
        diffs.push({ op: "add_subgraph", subgraph: { id: s.id, name: s.name, nodeIds: s.nodeIds, collapsed: s.collapsed, fill: s.fill } });
      }
    });

    // Find removed subgraphs
    before.subgraphs.forEach(s => {
      if (!afterSgIds.has(s.id)) {
        diffs.push({ op: "remove_subgraph", id: s.id });
      }
    });

    // Find updated subgraphs
    const afterSgMap = {};
    after.subgraphs.forEach(s => { afterSgMap[s.id] = s; });
    before.subgraphs.forEach(beforeSg => {
      const afterSg = afterSgMap[beforeSg.id];
      if (!afterSg) return;
      const changes = {};
      const sgFields = ["name", "nodeIds", "collapsed", "fill"];
      sgFields.forEach(f => {
        if (JSON.stringify(beforeSg[f]) !== JSON.stringify(afterSg[f])) changes[f] = afterSg[f];
      });
      if (Object.keys(changes).length > 0) {
        diffs.push({ op: "update_subgraph", id: beforeSg.id, changes });
      }
    });

    // v0.5.13: changes of layout groups — the assistant should see how the
    // user/AI rearranged bindings (who is stacked where, modifiers, offsets)
    const beforeLg = before.layoutGroups || [];
    const afterLg = after.layoutGroups || [];
    const lgKey = (g) => JSON.stringify([g.id, g.parent, g.pattern, g.modifier, g.offset, g.radius, g.arcFrom, g.arcTo, g.members]);
    const beforeLgMap = {};
    beforeLg.forEach(g => { beforeLgMap[g.id] = g; });
    const afterLgMap = {};
    afterLg.forEach(g => { afterLgMap[g.id] = g; });
    afterLg.forEach(g => {
      if (!beforeLgMap[g.id]) {
        diffs.push({ op: "layout_group_add", group: { id: g.id, parent: g.parent, pattern: g.pattern, modifier: g.modifier, members: g.members.map(m => m.id) } });
      } else if (lgKey(beforeLgMap[g.id]) !== lgKey(g)) {
        diffs.push({ op: "layout_group_update", group: { id: g.id, parent: g.parent, pattern: g.pattern, modifier: g.modifier, members: g.members.map(m => m.id) } });
      }
    });
    beforeLg.forEach(g => {
      if (!afterLgMap[g.id]) {
        diffs.push({ op: "layout_group_remove", id: g.id });
      }
    });

    return diffs.length > 0 ? diffs : null;
  } catch (e) {
    console.warn("Failed to compute user diff", e);
    return null;
  }
}

// --- v0.6.0b: авто-размещение блока на свободном месте (спираль от центроида) ---
function autoPlaceFreeNode(w, node) {
  if (!w || !node) return;
  const others = (w.nodes || []).filter((n) => n !== node);
  if (!others.length) { node.x = 0; node.y = 0; return; }
  let cx = 0, cy = 0;
  others.forEach((n) => { cx += n.x; cy += n.y; });
  cx /= others.length;
  cy /= others.length;
  const selfW = node.shape === "note" ? (node.w || 160) : 120;
  const selfH = node.shape === "note" ? (node.h || 100) : 50;
  const overlaps = (x, y) => others.some((n) => {
    const nw = n.shape === "note" ? (n.w || 160) : 120;
    const nh = n.shape === "note" ? (n.h || 100) : 50;
    return Math.abs(n.x - x) < (nw + selfW) / 2 + 24 && Math.abs(n.y - y) < (nh + selfH) / 2 + 24;
  });
  if (!overlaps(cx, cy)) { node.x = Math.round(cx); node.y = Math.round(cy); return; }
  for (let r = 1; r <= 14; r++) {
    for (let k = 0; k < 10; k++) {
      const ang = (Math.PI * 2 * k) / 10 + r * 0.35;
      const x = cx + Math.cos(ang) * r * 140;
      const y = cy + Math.sin(ang) * r * 110;
      if (!overlaps(x, y)) { node.x = Math.round(x); node.y = Math.round(y); return; }
    }
  }
  node.x = Math.round(cx + 14 * 140);
  node.y = Math.round(cy);
}

// --- v0.6.0b: чтение файла схемы (*.gmem / *.gmemas) — обычный JSON или zip-архив ---
async function vpReadSchemeFile(path) {
  const nat = window.vpNative;
  if (!nat || !path) return { ok: false, error: "нет моста vpNative" };
  const r = await nat.readTextFile(path);
  if (!r.ok) return { ok: false, error: r.error || "ошибка чтения" };
  try {
    if (r.isZip && r.encoding === "base64" && window.VPFileFormat) {
      const bundle = await window.VPFileFormat.parseBundleBase64(r.content);
      return { ok: true, data: bundle.scheme, vectorsDb: bundle.vectorsDb };
    }
    return { ok: true, data: JSON.parse(r.content), vectorsDb: null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// --- v0.6.0b: запись файла схемы как zip-архива (scheme.json + vectors.db) ---
// vectorsDbBytes — ранее прочитанные байты vectors.db (сохраняются как есть);
// если их нет, база собирается заново из кэша векторов/текста блоков.
async function vpWriteSchemeFileData(path, data, vectorsDbBytes) {
  const nat = window.vpNative;
  if (!nat || !path) return { ok: false, error: "нет моста vpNative" };
  if (window.VPFileFormat && window.JSZip) {
    try {
      const bytes = await window.VPFileFormat.writeBundleBytes(data, vectorsDbBytes);
      return await nat.writeTextFile(path, { text: bytes, encoding: "base64" });
    } catch (e) {
      // фолбэк: прежний JSON, чтобы не потерять данные
      return await nat.writeTextFile(path, JSON.stringify(data, null, 2));
    }
  }
  return await nat.writeTextFile(path, JSON.stringify(data, null, 2));
}

// --- v0.6.0b: попап ответа пользователя на согласование (3 состояния спец-фильтра) ---
function closeCoordinationPopup() {
  const el = document.getElementById("coord-popup-overlay");
  if (el) el.remove();
}

function openCoordinationPopup(node) {
  if (!node) return;
  closeCoordinationPopup();
  const overlay = document.createElement("div");
  overlay.id = "coord-popup-overlay";
  overlay.style.cssText = "position:fixed;inset:0;z-index:2600;background:rgba(0,0,0,.12);";
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeCoordinationPopup();
  });
  const box = document.createElement("div");
  box.style.cssText =
    "position:absolute;left:50%;top:38%;transform:translate(-50%,-50%);" +
    "min-width:260px;max-width:340px;background:var(--modal-bg,#ffffff);color:var(--text-primary,#222);" +
    "border:1px solid var(--border-color,#d0d0d0);border-radius:10px;padding:14px;" +
    "box-shadow:0 10px 34px rgba(0,0,0,.28);font-size:12px;";
  const h = document.createElement("div");
  h.style.cssText = "font-weight:600;margin-bottom:4px;";
  h.textContent = "Согласование ИИ: " + (node.name || "");
  box.appendChild(h);
  const st = document.createElement("div");
  st.style.cssText = "color:var(--text-secondary,#777);margin-bottom:8px;";
  st.textContent =
    node.coordination === "pending" ? "Состояние: NULL — ждёт вашего ответа" :
    node.coordination === "approved" ? "Состояние: 1 — одобрено" :
    "Состояние: 0 — отклонено";
  box.appendChild(st);
  const ta = document.createElement("textarea");
  ta.placeholder = "Комментарий для нейросети (что ещё изменить)...";
  ta.style.cssText =
    "width:100%;min-height:64px;box-sizing:border-box;margin-bottom:8px;" +
    "border:1px solid var(--border-color,#d0d0d0);border-radius:6px;padding:6px;" +
    "font-size:12px;font-family:inherit;background:var(--input-bg,#fff);color:inherit;resize:vertical;";
  box.appendChild(ta);
  const hint = document.createElement("div");
  hint.style.cssText = "color:var(--text-muted,#999);margin-bottom:8px;font-size:11px;";
  hint.textContent = "Комментарий будет добавлен в примечание блока — нейросеть прочитает его на следующем шаге (get_review_results).";
  box.appendChild(hint);
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;";
  const mkBtn = (label, cls, fn) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.className = cls;
    b.style.cssText =
      "flex:1;padding:6px 8px;border:none;border-radius:6px;cursor:pointer;font-size:12px;white-space:nowrap;";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      fn();
    });
    row.appendChild(b);
    return b;
  };
  const applyState = (state, verb) => {
    try {
      if (typeof pushUndo === "function") pushUndo({});
      const comment = ta.value.trim();
      if (comment) {
        const sep = node.note ? "\n" : "";
        node.note = node.note + sep + "[Согласование " + verb + "]: " + comment;
      }
      node.coordination = state;
      if (typeof markUnsaved === "function") markUnsaved();
      if (typeof saveState === "function") saveState();
      if (typeof renderGraph === "function") renderGraph();
      if (typeof updatePanel === "function") updatePanel();
      if (typeof applyFilterGhosts === "function") applyFilterGhosts();
      if (typeof updateFilterCount === "function") updateFilterCount();
    } catch (e) { /* ignore */ }
    closeCoordinationPopup();
  };
  mkBtn("✓ Одобрить (1)", "coord-btn-approve", () => applyState("approved", "одобрено"));
  mkBtn("✗ Отклонить (0)", "coord-btn-reject", () => applyState("rejected", "отклонено"));
  mkBtn("Сбросить", "coord-btn-reset", () => {
    try {
      if (typeof pushUndo === "function") pushUndo({});
      delete node.coordination;
      if (typeof markUnsaved === "function") markUnsaved();
      if (typeof saveState === "function") saveState();
      if (typeof renderGraph === "function") renderGraph();
      if (typeof applyFilterGhosts === "function") applyFilterGhosts();
      if (typeof updateFilterCount === "function") updateFilterCount();
    } catch (e) { /* ignore */ }
    closeCoordinationPopup();
  });
  box.appendChild(row);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
}

// --- Apply Diff Changes ---
// --- Apply Diff Changes ---
// v0.5.5: ops may carry a "frame" parameter — id / name / path (or file
// basename) of a scheme inside an assembly. Ops with "frame" edit the
// scheme stored in that frame (*.gmem content, unsaved until the user
// saves the frame); ops without it edit the assembly root.
function applyAiDiff(diffArray) {
  const root = ws();
  if (!root) return;
  if (!Array.isArray(diffArray)) {
    console.warn("applyAiDiff: expected array, got", typeof diffArray);
    return;
  }

  // Map of AUTO_Nx temporary IDs to real IDs
  const autoIdMap = {};
  let autoIndex = 0;

  const resolveId = (id) => {
    if (!id) return id;
    if (id.startsWith("AUTO_N")) {
      return autoIdMap[id] || id;
    }
    return id;
  };

  // ---- edit target: assembly root (default) or a frame's scheme ----
  let w = root;
  let curFrame = null;
  let touched = false;

  function normRef(s) {
    return String(s || "").trim().toLowerCase();
  }

  function findFrameByRef(ref) {
    const frames = root.frames || [];
    const r = normRef(ref);
    if (!r) return null;
    let f = frames.find((x) => normRef(x.id) === r);
    if (f) return f;
    f = frames.find((x) => normRef(x.name) === r);
    if (f) return f;
    f = frames.find((x) => normRef(x.path) === r);
    if (f) return f;
    f = frames.find(
      (x) =>
        normRef(x.path).endsWith(r) ||
        normRef(asmBasename(x.path)) === r ||
        normRef(asmBasename(x.path).replace(/\.(gmemas|gmem|json)$/i, "")) === r,
    );
    if (f) return f;
    // nested frames inside assembly frames
    for (const outer of frames) {
      if (outer.kind !== "assembly" || !outer.data) continue;
      const nested = outer.data.frames || [];
      const nf = nested.find(
        (x) =>
          normRef(x.id) === r ||
          normRef(x.name) === r ||
          normRef(asmBasename(x.path)) === r,
      );
      if (nf) return nf;
    }
    return null;
  }

  function ensureTargetNextId() {
    if (typeof w.nextId !== "number") w.nextId = 1;
    (w.nodes || []).forEach((n) => {
      const m = /^n(\d+)$/.exec(String(n.id || ""));
      if (m) w.nextId = Math.max(w.nextId, parseInt(m[1], 10) + 1);
    });
  }

  function setTarget(op) {
    if (op && op.frame) {
      const f = findFrameByRef(op.frame);
      if (!f) {
        console.warn("applyAiDiff: frame not found:", op.frame);
        return false;
      }
      if (!f.data) f.data = emptyFrameData();
      if (!Array.isArray(f.data.nodes)) f.data.nodes = [];
      if (!Array.isArray(f.data.edges)) f.data.edges = [];
      if (!Array.isArray(f.data.subgraphs)) f.data.subgraphs = [];
      curFrame = f;
      w = f.data;
      ensureTargetNextId();
      return true;
    }
    curFrame = null;
    w = root;
    return true;
  }

  const tgtNodeById = (id) => (w.nodes || []).find((n) => n.id === id);
  const tgtSgById = (id) => (w.subgraphs || []).find((s) => s.id === id);

  diffArray.forEach(op => {
    if (!op || !op.op) return;
    if (!setTarget(op)) return;
    touched = true;

    switch (op.op) {
      case "add_node": {
        const nodeData = op.node || {};
        // Assign auto-generated ID
        const newId = "n" + w.nextId++;
        // v0.6.0b: координаты от нейросети запрещены — блок размещает
        // программа на свободном месте (расположение — только pattern+modifier)
        const newNode = createDefaultNode(nodeData.shape || "rect", 0, 0, nodeData.inGantt);
        newNode.id = newId;
        newNode.name = nodeData.name || newNode.name;
        newNode.shape = nodeData.shape || newNode.shape;
        autoPlaceFreeNode(w, newNode);
        newNode.fill = nodeData.fill || null;
        newNode.note = nodeData.note || "";
        newNode.inGantt = nodeData.inGantt !== undefined ? nodeData.inGantt : newNode.inGantt;
        newNode.ganttStart = nodeData.ganttStart !== undefined ? nodeData.ganttStart : 0;
        newNode.ganttDuration = nodeData.ganttDuration !== undefined ? nodeData.ganttDuration : 3;
        if (nodeData.todos && Array.isArray(nodeData.todos)) {
          newNode.todos = nodeData.todos.map(t => ({
            text: t.text || "",
            done: t.done || false,
            priority: t.priority || false,
            todoTimed: t.todoTimed || false,
            todoStart: t.todoStart || 0,
            todoDuration: t.todoDuration || 0,
          }));
        }
        if (newNode.shape === "note") {
          newNode.w = nodeData.w || 160;
          newNode.h = nodeData.h || 100;
          newNode.inGantt = false;
        }
        // Map AUTO_N0, AUTO_N1, etc. to actual IDs
        autoIdMap["AUTO_N" + autoIndex] = newId;
        autoIndex++;
        w.nodes.push(newNode);
        break;
      }

      case "remove_node": {
        const nodeId = resolveId(op.id);
        // Remove edges connected to this node
        w.edges = (w.edges || []).filter(e => e.from !== nodeId && e.to !== nodeId);
        // Remove from subgraphs
        (w.subgraphs || []).forEach(sg => {
          sg.nodeIds = sg.nodeIds.filter(nid => nid !== nodeId);
        });
        // Remove node
        w.nodes = (w.nodes || []).filter(n => n.id !== nodeId);
        // v0.5.13: чистим паттерновые группы (членство и якорь на удалённом)
        if (window.VPLayout) window.VPLayout.onNodeDeleted(w, nodeId);
        // Deselect if selected (root only)
        if (!curFrame) {
          selectedNodes = selectedNodes.filter(id => id !== nodeId);
        }
        break;
      }

      case "update_node": {
        const nodeId = resolveId(op.id);
        const node = tgtNodeById(nodeId);
        if (!node) { console.warn("update_node: node not found", nodeId); break; }
        const changes = op.changes || {};
        Object.keys(changes).forEach(key => {
          // v0.6.0b: x/y от нейросети запрещены и игнорируются —
          // расположение блока задаётся только pattern + modifier
          if (key === "x" || key === "y") return;
          if (key === "todos" && Array.isArray(changes.todos)) {
            node.todos = changes.todos.map(t => ({
              text: t.text || "",
              done: t.done || false,
              priority: t.priority || false,
              todoTimed: t.todoTimed || false,
              todoStart: t.todoStart || 0,
              todoDuration: t.todoDuration || 0,
            }));
          } else if (key === "fill") {
            node.fill = changes.fill || null;
          } else if (key in node) {
            node[key] = changes[key];
          }
        });
        break;
      }

      case "add_connection": {
        const fromId = resolveId(op.from);
        const toId = resolveId(op.to);
        if (!fromId || !toId) break;
        // Check if connection already exists
        const exists = (w.edges || []).find(e =>
          (e.from === fromId && e.to === toId) || (e.from === toId && e.to === fromId)
        );
        if (exists) break;
        const edge = {
          id: "e" + w.nextId++,
          from: fromId,
          to: toId,
          label: op.label || "",
          arrowStart: op.arrowStart === "arrow" ? "arrow" : "none",
          arrowEnd: op.arrowEnd === "arrow" || op.arrowEnd === undefined ? "arrow" : "none",
        };
        w.edges.push(edge);
        break;
      }

      case "remove_connection": {
        const fromId = resolveId(op.from);
        const toId = resolveId(op.to);
        w.edges = (w.edges || []).filter(e => !(e.from === fromId && e.to === toId) && !(e.from === toId && e.to === fromId));
        break;
      }

      case "add_subgraph": {
        const sgData = op.subgraph || {};
        const newId = "s" + w.nextId++;
        const resolvedNodeIds = (sgData.nodeIds || []).map(id => resolveId(id)).filter(id => tgtNodeById(id));
        const newSg = {
          id: newId,
          name: sgData.name || "Группа",
          nodeIds: resolvedNodeIds,
          collapsed: sgData.collapsed || false,
          fill: sgData.fill || null,
          ganttColor: null,
        };
        normalizeSubgraph(newSg);
        w.subgraphs.push(newSg);
        break;
      }

      case "remove_subgraph": {
        const sgId = resolveId(op.id);
        w.subgraphs = (w.subgraphs || []).filter(s => s.id !== sgId);
        break;
      }

      // ==================== v0.5.13: паттерновая раскладка ====================
      // Нейросеть выбирает ТОЛЬКО тип привязки и материнский блок; все
      // линейные величины (шаги, свободное место, радиусы, сдвиги существующих
      // блоков) вычисляет движок VPLayout. Опы должны идти ПОСЛЕ add_node.

      case "layout_place": {
        if (!window.VPLayout) break;
        const res = window.VPLayout.placeNodes({
          scope: { frame: curFrame, data: w },
          parent: resolveId(op.parent),
          pattern: op.pattern,
          modifier: op.modifier,
          nodeIds: (op.nodes || []).map(id => resolveId(id)),
          slot: op.slot,
          radialPrefer: op.radialPrefer,
        });
        if (!res.ok) {
          console.warn("layout_place failed:", res.error);
        } else {
          console.log("layout_place:", op.pattern, res.applied);
        }
        break;
      }

      case "layout_set_modifier": {
        if (!window.VPLayout) break;
        const res2 = window.VPLayout.setModifier(
          { frame: curFrame, data: w },
          (op.nodes || []).map(id => resolveId(id)),
          op.modifier,
        );
        if (!res2.ok) console.warn("layout_set_modifier failed:", res2.error);
        break;
      }

      case "layout_free": {
        if (!window.VPLayout) break;
        window.VPLayout.freeNodes(
          { frame: curFrame, data: w },
          (op.nodes || []).map(id => resolveId(id)),
        );
        break;
      }

      case "update_subgraph": {
        const sgId = resolveId(op.id);
        const sg = tgtSgById(sgId);
        if (!sg) { console.warn("update_subgraph: subgraph not found", sgId); break; }
        const changes = op.changes || {};
        Object.keys(changes).forEach(key => {
          if (key === "nodeIds" && Array.isArray(changes.nodeIds)) {
            sg.nodeIds = changes.nodeIds.map(id => resolveId(id)).filter(id => tgtNodeById(id));
          } else if (key in sg) {
            sg[key] = changes[key];
          }
        });
        break;
      }

      case "add_todo": {
        const nodeId = resolveId(op.nodeId);
        const node = tgtNodeById(nodeId);
        if (!node) { console.warn("add_todo: node not found", nodeId); break; }
        const todoData = op.todo || {};
        node.todos.push({
          text: todoData.text || "",
          done: todoData.done || false,
          priority: todoData.priority || false,
          todoTimed: todoData.todoTimed || false,
          todoStart: todoData.todoStart || 0,
          todoDuration: todoData.todoDuration || 0,
        });
        break;
      }

      case "remove_todo": {
        const nodeId = resolveId(op.nodeId);
        const node = tgtNodeById(nodeId);
        if (!node) break;
        const idx = op.index;
        if (typeof idx === "number" && idx >= 0 && idx < node.todos.length) {
          node.todos.splice(idx, 1);
        }
        break;
      }

      case "update_todo": {
        const nodeId = resolveId(op.nodeId);
        const node = tgtNodeById(nodeId);
        if (!node) break;
        const idx = op.index;
        if (typeof idx === "number" && idx >= 0 && idx < node.todos.length) {
          const changes = op.changes || {};
          Object.keys(changes).forEach(key => {
            node.todos[idx][key] = changes[key];
          });
        }
        break;
      }

      default:
        console.warn("applyAiDiff: unknown op", op.op);
    }
  });

  // v0.5.5: when the ops edited a scheme inside a frame, flag it unsaved
  // and refresh the frame geometry (the caller renders the canvas).
  if (touched && curFrame) {
    curFrame.unsaved = true;
    normalizeFrameGeometry(curFrame);
    renderAsmTree();
  }
}


// --- Chat Message Rendering ---
function renderChatMessage(role, content, reasoning, planPlaceholder, rawResponse, debug) {
  const container = document.getElementById("chat-messages");
  if (!container) return;

  const msgEl = document.createElement("div");
  msgEl.className = "chat-msg " + role;

  if (reasoning) {
    const reasoningEl = document.createElement("div");
    reasoningEl.className = "msg-reasoning";
    reasoningEl.textContent = "💭 Reasoning (click to expand)";
    const reasoningContent = document.createElement("div");
    reasoningContent.className = "msg-reasoning-content";
    reasoningContent.textContent = reasoning;
    reasoningEl.appendChild(reasoningContent);
    reasoningEl.onclick = () => {
      reasoningEl.classList.toggle("expanded");
    };
    msgEl.appendChild(reasoningEl);
  }

  if (content) {
    const contentEl = document.createElement("div");
    contentEl.className = "msg-content";
    contentEl.textContent = content;
    msgEl.appendChild(contentEl);
  }

  if (planPlaceholder) {
    const planEl = document.createElement("div");
    planEl.className = "msg-plan-placeholder";
    planEl.id = "plan-placeholder-current";
    planEl.innerHTML = 'Агент вносит изменения в схему...<div class="plan-timer" id="plan-timer"></div><div class="plan-speed" id="plan-speed"></div>';
    msgEl.appendChild(planEl);
  }

  // Raw response button for assistant messages (debug из истории или сырой текст)
  if (role === "assistant" && (rawResponse || debug)) {
    const rawBtn = document.createElement("button");
    rawBtn.className = "msg-raw-btn";
    rawBtn.title = "Сырой вывод нейросети: ответы, команды";
    rawBtn.textContent = "</> сырой вывод";
    rawBtn.onclick = (e) => {
      e.stopPropagation();
      openRawResponseViewer(debug || rawResponse);
    };
    msgEl.appendChild(rawBtn);
  }

  container.appendChild(msgEl);
  container.scrollTop = container.scrollHeight;
  return msgEl;
}

function addChatMessage(role, content, reasoning, planPlaceholder, rawResponse, debug) {
  const msg = { role, content: content || "", reasoning: reasoning || "", timestamp: Date.now() };
  if (rawResponse) msg.rawResponse = rawResponse;
  if (debug) msg.debug = debug;
  chatMessages.push(msg);
  renderChatMessage(role, content, reasoning, planPlaceholder, rawResponse, debug);
  saveChatHistory();
  return msg;
}

// --- Update streaming assistant message ---
function updateStreamingAssistant(contentEl, planPlaceholderEl, content, planActive, timerSeconds, tokenSpeed) {
  if (contentEl) {
    contentEl.textContent = content;
  }
  if (planPlaceholderEl) {
    planPlaceholderEl.style.display = planActive ? "" : "none";
    const timerEl = planPlaceholderEl.querySelector(".plan-timer");
    const speedEl = planPlaceholderEl.querySelector(".plan-speed");
    if (timerEl && timerSeconds !== undefined) {
      timerEl.textContent = timerSeconds > 0 ? `⏱ ${timerSeconds}с` : "";
    }
    if (speedEl && tokenSpeed !== undefined) {
      speedEl.textContent = tokenSpeed > 0 ? `${tokenSpeed.toFixed(1)} токенов/с` : "";
    }
  }
  // Scroll to bottom
  const container = document.getElementById("chat-messages");
  if (container) container.scrollTop = container.scrollHeight;
}

// --- Send Chat Message ---
// --- v0.6.0b: извлечение tool-вызовов из сырого ответа ---
// Известные имена diff-операций plan_json (add_node — это ОПЕРАЦИЯ, а не инструмент).
const AI_DIFF_OP_NAMES = [
  "add_node", "remove_node", "update_node", "add_connection", "remove_connection",
  "add_subgraph", "remove_subgraph", "update_subgraph",
  "add_todo", "remove_todo", "update_todo",
  "layout_place", "layout_set_modifier", "layout_free",
];

// Нормализация: {"name":"add_node",...} → {"op":"add_node",...} (модель часто
// путает формат вызова инструмента с форматом diff-операции).
function normalizeDiffOpObj(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (typeof obj.op === "string" && AI_DIFF_OP_NAMES.includes(obj.op)) return obj;
  if (typeof obj.name === "string" && AI_DIFF_OP_NAMES.includes(obj.name)) {
    const converted = Object.assign({}, obj);
    converted.op = converted.name;
    delete converted.name;
    return converted;
  }
  return null;
}

function mcpToolNames() {
  return (window.VPMCP && window.VPMCP.toolNames) ? window.VPMCP.toolNames : [];
}

// --- v0.6.0b: нативный function calling (OpenAI tools API) ---
// Если сервер поддерживает параметр tools (LM Studio, Ollama, OpenAI-совместимые),
// инструменты публикуются нативно и модель вызывает их через delta.tool_calls —
// такие вызовы видны в логах сервера как настоящие вызовы инструментов.
// Если сервер tools отклоняет — автоматический откат на текстовый протокол.

let nativeToolsDisabled = false; // переключается при первом отказе сервера

// Аккумулятор нативных tool_calls из стриминговых delta-чанков
function createNativeToolAccumulator() {
  const acc = {};
  return {
    feed(delta) {
      const dcs = delta && delta.tool_calls;
      if (!Array.isArray(dcs)) return;
      for (const tc of dcs) {
        const idx = (typeof tc.index === "number") ? tc.index : Object.keys(acc).length;
        if (!acc[idx]) acc[idx] = { id: "", name: "", arguments: "" };
        if (tc.id) acc[idx].id = tc.id;
        if (tc.function && tc.function.name) acc[idx].name += tc.function.name;
        if (tc.function && tc.function.arguments) acc[idx].arguments += tc.function.arguments;
      }
    },
    hasAny() { return Object.keys(acc).length > 0; },
    calls() {
      return Object.keys(acc).sort((a, b) => a - b).map(k => acc[k]).filter(c => c.name);
    },
  };
}

// Нативные tool_calls → формат вызовов приложения
function parseNativeToolCalls(nativeCalls) {
  const calls = [];
  for (const nc of nativeCalls) {
    if (!nc || !nc.name) continue;
    let args = {};
    const rawArgs = nc.arguments || "{}";
    try {
      args = JSON.parse(rawArgs);
    } catch (e) {
      try {
        args = JSON.parse(rawArgs.replace(/,\s*([}\]])/g, "$1"));
      } catch (e2) {
        args = { __raw: String(rawArgs).slice(0, 300) };
      }
    }
    calls.push({
      name: String(nc.name),
      args: (args && typeof args === "object") ? args : {},
      toolCallId: nc.id || ("call_" + calls.length),
      native: true,
    });
  }
  return calls;
}

// Попытка разобрать один JSON-объект (с ремонтом типовых ошибок)
function tryParseSingleObj(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    try {
      return JSON.parse(text.replace(/,\s*([}\]])/g, "$1").replace(/'/g, '"'));
    } catch (e2) {
      return null;
    }
  }
}

// v0.6.0b fix: похоже ли сырой ответ на содержащий операции изменений
function looksLikeDiffOpsText(raw) {
  if (!raw) return false;
  if (/"op"\s*:/.test(raw)) return true;
  return /"name"\s*:\s*"(add_node|remove_node|update_node|add_connection|remove_connection|add_subgraph|remove_subgraph|update_subgraph|add_todo|remove_todo|update_todo|layout_place|layout_set_modifier|layout_free)"/.test(raw);
}

// v0.6.0b fix: скрыть «голые» JSON-строки операций/вызовов из видимого чата
function stripBareJsonLines(text) {
  if (!text) return text;
  const lines = text.split("\n").filter(line => {
    const t = line.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return true;
    const obj = tryParseSingleObj(t);
    if (obj && typeof obj === "object" && (obj.op || obj.name)) return false;
    return true;
  });
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractToolCalls(raw) {
  const calls = [];
  if (!raw) return calls;
  const re = /\u003Ctool_call>([\s\S]*?)\u003C\/tool_call>/g;
  let m;
  const taggedRanges = [];
  while ((m = re.exec(raw)) !== null) {
    taggedRanges.push([m.index, m.index + m[0].length]);
    const txt = m[1].trim();
    let obj = null;
    try {
      obj = JSON.parse(txt);
    } catch (e) {
      try {
        let repaired = txt.replace(/,\s*([}\]])/g, "$1").replace(/'/g, '"');
        obj = JSON.parse(repaired);
      } catch (e2) {
        obj = null;
      }
    }
    if (obj && obj.name) {
      const diffOp = normalizeDiffOpObj(obj);
      if (diffOp && !mcpToolNames().includes(String(obj.name))) {
        // Модель выдала diff-операцию (например add_node) внутри tool_call —
        // это не инструмент, спасаем как операцию plan_json.
        calls.push({ name: "__diff_op__", args: {}, diffOp: diffOp });
      } else {
        calls.push({
          name: String(obj.name),
          args: obj.arguments || obj.args || obj.parameters || {},
        });
      }
    } else {
      calls.push({ name: "__parse_error__", args: { raw: txt.slice(0, 300) } });
    }
  }

  // v0.6.0b fix: «голые» вызовы БЕЗ тегов <tool_call> — модель пишет
  // строки {"name":"add_node","node":{...}} или {"name":"scheme_overview",...}
  // простым текстом (смешение старого протокола v0.5.x с MCP).
  const toolNames = mcpToolNames();
  if (toolNames.length || AI_DIFF_OP_NAMES.length) {
    // Вырезаем размеченные <tool_call>-диапазоны, чтобы не считать дважды
    let rest = "";
    let last = 0;
    for (const range of taggedRanges) {
      rest += raw.substring(last, range[0]);
      last = range[1];
    }
    rest += raw.substring(last);

    const objRe = /\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g;
    let om;
    const seen = new Set();
    while ((om = objRe.exec(rest)) !== null) {
      const obj = tryParseSingleObj(om[0]);
      if (!obj || typeof obj !== "object") continue;
      // Внешний объект diff-операции: {"op":...} или {"name":"add_node","node":{...}}
      const diffOp = normalizeDiffOpObj(obj);
      if (diffOp) {
        const key = "op:" + JSON.stringify(diffOp);
        if (!seen.has(key)) {
          seen.add(key);
          calls.push({ name: "__diff_op__", args: {}, diffOp: diffOp });
        }
        continue;
      }
      // Настоящий MCP-инструмент, написанный без тега
      if (typeof obj.name === "string" && toolNames.includes(obj.name)) {
        const argsCopy = Object.assign({}, obj);
        delete argsCopy.name;
        const key = "tool:" + obj.name + ":" + JSON.stringify(argsCopy);
        if (!seen.has(key)) {
          seen.add(key);
          calls.push({
            name: obj.name,
            args: obj.arguments || obj.args || obj.parameters || argsCopy,
          });
        }
      }
    }
  }
  return calls;
}

// --- v0.6.0b: сырые данные для отладочного просмотра (кнопка «сырой вывод») ---
// Сериализация в строку с обрезкой, чтобы не раздувать чат и хранилище.
function aiDebugStr(obj, limit) {
  let s;
  try {
    s = (typeof obj === "string") ? obj : JSON.stringify(obj, null, 2);
    if (s === undefined) s = String(obj);
  } catch (e) {
    s = String(obj);
  }
  if (limit && s.length > limit) {
    s = s.slice(0, limit) + "\n… (обрезано, всего " + s.length + " символов)";
  }
  return s;
}

// Запись журнала инструментов: кроме краткой сводки хранит сырые
// аргументы и результат — по ним видно, что именно передала нейросеть.
function makeToolLogEntry(tc, res, round) {
  return {
    name: tc.name,
    ok: !res.error,
    summary: summarizeToolResult(tc.name, res),
    args: aiDebugStr(tc && tc.args, 2000),
    result: aiDebugStr(res, 4000),
    round: round,
  };
}

function makeRescuedLogEntry(op, round) {
  return {
    name: op.op,
    ok: true,
    summary: "операция восстановлена из текста",
    args: aiDebugStr(op, 2000),
    result: "diff-операция plan_json — исполняется вместе с финальным <plan_json>",
    round: round,
  };
}

// --- v0.6.0b: краткая сводка результата инструмента для чипа в чате ---
function summarizeToolResult(name, res) {
  if (!res) return "пустой результат";
  if (res.error) return "ошибка: " + String(res.error).slice(0, 90);
  try {
    switch (name) {
      case "scheme_overview": {
        // v0.6.0b fix: 0 — валидное значение (пустая схема), раньше показывалось как "?"
        const c = res.counts || {};
        return "блоков " + (typeof c.blocks === "number" ? c.blocks : "?") +
          ", связей " + (typeof c.connections === "number" ? c.connections : "?");
      }
      case "count_blocks":
        return "совпадает: " + (typeof res.total === "number" ? res.total : "?");
      case "search_blocks":
        return "найдено " + (res.returned || 0) + " из " + (res.total || 0);
      case "get_blocks":
        return "блоков: " + (res.blocks || []).length;
      case "get_neighborhood":
        return "блоков: " + (res.blocks || []).length + (res.truncated ? " (усечено)" : "");
      case "get_subgraph":
        return "блоков: " + (res.blocks || []).length;
      case "get_filters":
        return "аргументов: " + (res.arguments || []).length;
      case "set_block_args":
        return "обновлено: " + (res.updated || 0);
      case "request_user_review":
        return "на согласование: " + (res.requested || 0);
      case "get_review_results":
        return "pending " + (res.pending || []).length + ", approved " + (res.approved || []).length + ", rejected " + (res.rejected || []).length;
      case "set_coordination":
        return "обновлено: " + (res.updated || 0);
      case "find_connections":
        return res.connected ? "связь есть" : "связей нет";
      default:
        return "ok";
    }
  } catch (e) {
    return "ok";
  }
}

// --- v0.6.0b: агентный цикл MCP — нейросеть вызывает инструменты,
// программа исполняет их и возвращает результаты; цикл продолжается,
// пока нейросеть не даст финальный ответ (<chat> + <plan_json>). ---
async function sendChatMessage() {
  const input = document.getElementById("chat-input");
  const sendBtn = document.getElementById("chat-send-btn");
  if (!input) return;

  const userText = input.value.trim();
  if (!userText) return;
  if (aiGenerating) return;

  // Check settings
  const settings = getAiSettings();
  if (!settings.apiUrl) {
    addChatMessage("assistant", "⚠️ Настройте подключение к нейросети (кнопка ⚙).");
    return;
  }
  if (!settings.modelChat) {
    addChatMessage("assistant", "⚠️ Выберите модель чата в настройках (кнопка ⚙).");
    return;
  }

  // Clear input
  input.value = "";
  input.style.height = "auto";

  // Add user message
  addChatMessage("user", userText);

  // Compute user diff since last AI response
  const userDiff = computeUserDiff();

  // Build messages array for API: system + history (без только что добавленного
  // user-сообщения) + обогащённое task-сообщение с упрощённым обзором схемы
  const apiMessages = [
    // v0.6.0b fix: kanban-аддендум ранее был локальной const в другой области
    // и никогда не попадал в промпт; теперь берётся из app/ai-prompt.js
    { role: "system", content: AI_SYSTEM_PROMPT + (window.VPAIPROMPT && window.VPAIPROMPT.kanbanAddendum ? window.VPAIPROMPT.kanbanAddendum : "") },
  ];

  const maxHistory = 20;
  chatMessages.slice(0, -1).slice(-maxHistory).forEach(msg => {
    if (msg.role === "user" || msg.role === "assistant") {
      apiMessages.push({ role: msg.role, content: msg.content });
    }
  });

  let taskContent = userText;
  if (userDiff && userDiff.length > 0) {
    taskContent += "\n\n[User changes since last AI response:]\n" + JSON.stringify(userDiff);
  }
  const overviewText = window.VPMCP ? window.VPMCP.buildSchemeOverviewText() : "(MCP-модуль недоступен)";
  taskContent += "\n\n[Обзор схемы (упрощённый состав; детали — через инструменты MCP):]\n" + overviewText;
  apiMessages.push({ role: "user", content: taskContent });

  // Setup generation state
  aiGenerating = true;
  aiAbortController = new AbortController();
  const startTime = Date.now();
  let totalTokens = 0;

  // Lock scheme
  lockScheme();

  // Change send button to stop button
  if (sendBtn) {
    sendBtn.classList.add("stop");
    sendBtn.textContent = "■";
    sendBtn.title = "Остановить";
    sendBtn.onclick = stopAiGeneration;
  }

  // Create assistant message placeholder
  const container = document.getElementById("chat-messages");
  const msgEl = document.createElement("div");
  msgEl.className = "chat-msg assistant";

  const reasoningEl = document.createElement("div");
  reasoningEl.className = "msg-reasoning";
  reasoningEl.style.display = "none";

  const contentEl = document.createElement("div");
  contentEl.className = "msg-content";

  const toolLogEl = document.createElement("div");
  toolLogEl.className = "msg-tool-log";

  const planPlaceholderEl = document.createElement("div");
  planPlaceholderEl.className = "msg-plan-placeholder";
  planPlaceholderEl.style.display = "none";
  planPlaceholderEl.innerHTML = 'Агент вносит изменения в схему...<div class="plan-timer"></div><div class="plan-speed"></div>';

  msgEl.appendChild(reasoningEl);
  msgEl.appendChild(contentEl);
  msgEl.appendChild(toolLogEl);
  msgEl.appendChild(planPlaceholderEl);
  container.appendChild(msgEl);

  // UI update helpers
  const UI_UPDATE_INTERVAL = 50; // ms, throttle UI updates for performance

  function startPlanTimer() {
    if (planTimerInterval) return;
    planStartTime = Date.now();
    planPlaceholderEl.style.display = "";
    planTimerInterval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - planStartTime) / 1000);
      const speed = totalTokens / (elapsed || 1);
      const timerEl = planPlaceholderEl.querySelector(".plan-timer");
      const speedEl = planPlaceholderEl.querySelector(".plan-speed");
      if (timerEl) timerEl.textContent = `⏱ ${elapsed}с`;
      if (speedEl) speedEl.textContent = `${speed.toFixed(1)} токенов/с`;
    }, 500);
  }

  function stopPlanTimer() {
    if (planTimerInterval) {
      clearInterval(planTimerInterval);
      planTimerInterval = null;
    }
    planPlaceholderEl.style.display = "none";
  }

  let planTimerInterval = null;
  let planStartTime = 0;

  function updateReasoning(text) {
    if (!text) return;
    reasoningEl.style.display = "";
    reasoningEl.textContent = "💭 Reasoning (click to expand)";
    const existingRc = reasoningEl.querySelector(".msg-reasoning-content");
    if (existingRc) {
      existingRc.textContent = text;
    } else {
      const rc = document.createElement("div");
      rc.className = "msg-reasoning-content";
      rc.textContent = text;
      reasoningEl.appendChild(rc);
      reasoningEl.onclick = () => {
        reasoningEl.classList.toggle("expanded");
      };
    }
  }

  // Один круг стриминга ответа модели; возвращает
  // { text, nativeToolCalls, nativeUsed, finishReason }.
  // v0.6.0b: инструменты публикуются нативно (tools/tool_choice), если сервер
  // поддерживает function calling; при отказе сервера — авто-откат на текстовый
  // протокол (теги в контенте).
  async function streamRound() {
    let fullResponse = "";
    let lastUiUpdate = 0;
    const headers = { "Content-Type": "application/json" };
    if (settings.apiKey) headers["Authorization"] = "Bearer " + settings.apiKey;
    const baseUrl = settings.apiUrl.replace(/\/+$/, "");

    const nativeAcc = createNativeToolAccumulator();
    let finishReason = null;

    const buildBody = (withTools) => {
      const body = {
        model: settings.modelChat,
        messages: apiMessages,
        stream: true,
        temperature: 0.7,
      };
      if (withTools && window.VPMCP && window.VPMCP.nativeToolsSpec) {
        body.tools = window.VPMCP.nativeToolsSpec();
        body.tool_choice = "auto";
      }
      return body;
    };

    let useNative = !nativeToolsDisabled;
    let response = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify(buildBody(useNative)),
      signal: aiAbortController.signal,
    });

    // Сервер отклонил параметр tools → откат на текстовый протокол
    if (!response.ok && useNative) {
      const errText = await response.text().catch(() => "");
      console.warn("Сервер отклонил параметр tools (HTTP " + response.status + ") — откат на текстовый протокол <tool_call>. " + errText.slice(0, 200));
      nativeToolsDisabled = true;
      useNative = false;
      response = await fetch(baseUrl + "/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify(buildBody(false)),
        signal: aiAbortController.signal,
      });
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error("HTTP " + response.status + (errText ? ": " + errText.substring(0, 200) : ""));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Обработка одного разобранного SSE-события
    const handleParsed = (parsed) => {
      const choice = parsed.choices && parsed.choices[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) return;

      // Нативные tool_calls накапливаем по чанкам
      nativeAcc.feed(delta);
      if (delta.tool_calls) {
        contentEl.textContent = "🔧 Вызов инструмента...";
        container.scrollTop = container.scrollHeight;
        return;
      }

      const token = delta.content || "";
      if (!token) return;
      totalTokens++;

      fullResponse += token;

      const now = Date.now();
      if (now - lastUiUpdate < UI_UPDATE_INTERVAL) return;
      lastUiUpdate = now;

      const sections = parseFullResponse(fullResponse);
      contentEl.textContent = sections.chat;
      if (sections.thinking) updateReasoning(sections.thinking);
      if (sections.currentSection === "plan_json") startPlanTimer();
      if (sections.currentSection === "tool_call" || nativeAcc.hasAny()) {
        contentEl.textContent = (sections.chat ? sections.chat + "\n" : "") + "🔧 Вызов инструмента...";
      }
      container.scrollTop = container.scrollHeight;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === "[DONE]") continue;

        try {
          handleParsed(JSON.parse(dataStr));
        } catch (parseErr) {
          // Skip unparseable chunks
        }
      }
    }

    // v0.6.0b fix: дочитываем финальный буфер — сервер мог не завершить
    // последнюю строку переводом строки (иначе последнее событие терялось)
    const leftover = buffer.trim();
    if (leftover.startsWith("data:")) {
      const dataStr = leftover.slice(5).trim();
      if (dataStr && dataStr !== "[DONE]") {
        try {
          handleParsed(JSON.parse(dataStr));
        } catch (parseErr) {
          // Skip unparseable leftover
        }
      }
    }

    return {
      text: fullResponse,
      nativeToolCalls: nativeAcc.calls(),
      nativeUsed: nativeAcc.hasAny(),
      finishReason: finishReason,
    };
  }

  // --- Основной агентный цикл ---
  const MAX_ROUNDS = 12;
  const toolLog = [];       // записи { name, ok, summary, args, result, round } — видны по клику на чип
  const roundRaws = [];     // сырой текст модели по каждому кругу (для кнопки «сырой вывод»)
  const rescuedDiffOps = []; // v0.6.0b fix: diff-операции, спасённые из «голых» вызовов без тегов
  let finalRaw = "";
  let finalChat = "";
  let finalThinking = "";
  let finalPlanJson = "";

  function renderToolChips() {
    toolLogEl.innerHTML = "";
    toolLog.forEach(t => {
      const item = document.createElement("div");
      item.className = "msg-tool-item";
      const chip = document.createElement("div");
      chip.className = "msg-tool-chip" + (t.ok ? "" : " err");
      chip.textContent = (t.ok ? "🔧 " : "⚠️ ") + t.name + " → " + t.summary;
      const hasDetail = t.args !== undefined || t.result !== undefined;
      if (hasDetail) {
        // v0.6.0b: клик по чипу раскрывает сырые аргументы и результат команды
        chip.classList.add("expandable");
        chip.title = "Показать аргументы и результат команды";
        const det = document.createElement("div");
        det.className = "msg-tool-detail" + (t._open ? " open" : "");
        const pre = document.createElement("pre");
        pre.textContent = "аргументы:\n" + (t.args || "(нет)") + "\n\nрезультат:\n" + (t.result || "(нет)");
        det.appendChild(pre);
        chip.onclick = () => {
          t._open = !t._open;
          det.classList.toggle("open");
        };
        item.appendChild(chip);
        item.appendChild(det);
      } else {
        item.appendChild(chip);
      }
      toolLogEl.appendChild(item);
    });
    container.scrollTop = container.scrollHeight;
  }

  try {
    let round = 0;
    while (round <= MAX_ROUNDS) {
      if (round === MAX_ROUNDS) {
        apiMessages.push({
          role: "user",
          content: "Лимит кругов инструментов исчерпан. Больше НЕ вызывай \u003Ctool_call> — дай финальный ответ (<chat> и, при изменениях схемы, <plan_json>) на основе уже полученных данных.",
        });
      }
      const roundRes = await streamRound();
      const raw = roundRes.text;
      // v0.6.0b: сохраняем сырой текст круга — доступен по кнопке «сырой вывод»
      roundRaws.push({ round: round, text: raw, native: !!roundRes.nativeUsed, finishReason: roundRes.finishReason || null });
      // v0.6.0b: нативные tool_calls имеют приоритет; текст всё равно
      // проверяем на «голые» diff-операции (add_node и т.п.)
      let extracted;
      if (roundRes.nativeToolCalls && roundRes.nativeToolCalls.length) {
        extracted = parseNativeToolCalls(roundRes.nativeToolCalls);
        const textCalls = extractToolCalls(raw);
        extracted = extracted.concat(textCalls.filter(tc => tc.diffOp));
      } else {
        extracted = extractToolCalls(raw);
      }
      // v0.6.0b fix: разделяем настоящие инструменты и спасённые diff-операции
      const toolCalls = extracted.filter(tc => !tc.diffOp);
      const roundRescuedOps = extracted.filter(tc => tc.diffOp).map(tc => tc.diffOp);
      rescuedDiffOps.push(...roundRescuedOps);
      const execTool = async (tc) => {
        if (!window.VPMCP || !window.VPMCP.executeToolCall) {
          return { error: "MCP-модуль недоступен" };
        }
        return await window.VPMCP.executeToolCall(tc.name, tc.args);
      };
      if (!toolCalls.length || round === MAX_ROUNDS) {
        finalRaw = raw;
        const sections = parseFullResponse(raw);
        finalChat = sections.chat;
        finalThinking = sections.thinking;
        finalPlanJson = sections.plan_json;
        for (const tc of toolCalls) {
          const res = await execTool(tc);
          toolLog.push(makeToolLogEntry(tc, res, round));
        }
        if (roundRescuedOps.length) {
          roundRescuedOps.forEach(op => toolLog.push(makeRescuedLogEntry(op, round)));
        }
        if (toolLog.length) renderToolChips();
        break;
      }
      // Выполняем инструменты и передаём результаты модели
      const results = [];
      for (const tc of toolCalls) {
        const res = await execTool(tc);
        toolLog.push(makeToolLogEntry(tc, res, round));
        results.push({ tool: tc.name, result: res, toolCallId: tc.toolCallId, native: !!tc.native });
      }
      roundRescuedOps.forEach(op => toolLog.push(makeRescuedLogEntry(op, round)));
      renderToolChips();
      if (roundRes.nativeUsed) {
        // v0.6.0b: нативный протокол — assistant c tool_calls + role:"tool"
        const nativeCalls = toolCalls.filter(tc => tc.native);
        const textCallsUsed = toolCalls.filter(tc => !tc.native);
        apiMessages.push({
          role: "assistant",
          content: raw || "",
          tool_calls: nativeCalls.map(tc => ({
            id: tc.toolCallId,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          })),
        });
        for (const tc of nativeCalls) {
          const r = results.find(x => x.native && x.toolCallId === tc.toolCallId);
          apiMessages.push({
            role: "tool",
            tool_call_id: tc.toolCallId,
            content: JSON.stringify(r ? r.result : { error: "нет результата" }),
          });
        }
        if (textCallsUsed.length) {
          // Редкий случай: модель смешала нативные вызовы и теги в тексте
          apiMessages.push({
            role: "user",
            content: "<tool_results>\n" + textCallsUsed.map(tc => {
              const r = results.find(x => !x.native && x.tool === tc.name);
              return JSON.stringify({ tool: tc.name, result: r ? r.result : null });
            }).join("\n") + "\n</tool_results>",
          });
        }
      } else {
        apiMessages.push({ role: "assistant", content: raw });
        apiMessages.push({
          role: "user",
          content: "<tool_results>\n" + results.map(r => JSON.stringify({ tool: r.tool, result: r.result })).join("\n") +
            "\n</tool_results>\n\nПродолжай: при необходимости новые \u003Ctool_call>; когда данных достаточно — финальный ответ (<chat> и при изменениях схемы <plan_json>).",
        });
      }
      round++;
    }
  } catch (err) {
    if (err.name === "AbortError") {
      finalChat += "\n\n[Генерация остановлена]";
    } else {
      finalChat += "\n\n❌ Ошибка: " + err.message;
    }
  }

  // Stop plan timer
  stopPlanTimer();
  // v0.6.0b fix: убираем «голые» JSON-строки из видимого текста чата
  finalChat = stripBareJsonLines(finalChat);
  contentEl.textContent = finalChat;
  updateReasoning(finalThinking);

  // Apply plan_json changes if any
  if (finalRaw) {
    try {
      const result = extractAndApplyDiffs(finalRaw, finalChat, finalPlanJson, rescuedDiffOps);
      if (result.applied) {
        const opCount = result.ops ? result.ops.length : 0;
        finalChat += "\n\n✅ Применено операций: " + opCount;
      } else if (result.error) {
        finalChat += "\n\n⚠️ Не удалось разобрать JSON изменений: " + result.error.message;
      } else if (looksLikeDiffOpsText(finalRaw)) {
        finalChat += "\n\n⚠️ Нейросеть вернула изменения схемы в нестандартном формате — применить не удалось. Повторите запрос.";
      }
    } catch (e) {
      console.warn("Failed to apply AI diffs:", e);
      finalChat += "\n\n⚠️ Ошибка применения изменений: " + e.message;
    }
  }

  // В историю — компактная строка об использовании инструментов
  let historyContent = finalChat;
  if (toolLog.length) {
    historyContent += "\n\n🔧 Инструменты: " + toolLog.map(t => t.name + (t.ok ? "" : " (ошибка)")).join(", ");
  }
  contentEl.textContent = historyContent;

  // Update lastAiSnapshot
  const w = ws();
  if (w) {
    lastAiSnapshot = getWorkspaceSnapshot(w);
  }

  // Save assistant message to history
  // debug: сырые круги и журнал команд (без apiMessages — экономия хранилища)
  chatMessages.push({
    role: "assistant",
    content: historyContent,
    reasoning: finalThinking,
    rawResponse: finalRaw,
    debug: { rounds: roundRaws, toolLog: toolLog },
    timestamp: Date.now(),
  });
  saveChatHistory();

  // Кнопка сырого вывода: все круги ответа, команды с аргументами/результатами,
  // полный запрос к API (apiMessages — только для текущей сессии, в историю не пишется)
  if (finalRaw || roundRaws.length || toolLog.length) {
    const aiDebug = {
      rounds: roundRaws,
      toolLog: toolLog,
      apiMessages: apiMessages,
      model: settings.modelChat,
      timestamp: Date.now(),
    };
    const rawBtn = document.createElement("button");
    rawBtn.className = "msg-raw-btn";
    rawBtn.title = "Сырой вывод нейросети: ответы по кругам, команды, запрос к API";
    rawBtn.textContent = "</> сырой вывод";
    rawBtn.onclick = (e) => {
      e.stopPropagation();
      openRawResponseViewer(aiDebug);
    };
    msgEl.appendChild(rawBtn);
  }

  // Unlock scheme
  unlockScheme();

  // Reset state
  aiGenerating = false;
  aiAbortController = null;

  // Restore send button
  if (sendBtn) {
    sendBtn.classList.remove("stop");
    sendBtn.textContent = "▶";
    sendBtn.title = "Отправить";
    sendBtn.onclick = () => sendChatMessage();
  }

  container.scrollTop = container.scrollHeight;
}
// --- Full Response Parser ---
// Parses the complete accumulated response text into sections.
// Handles both tagged (<chat>, <plan_json>, <thinking>) and untagged responses.
function parseFullResponse(fullText) {
  const sections = { chat: "", thinking: "", plan_json: "", tool_call: "", currentSection: null };
  if (!fullText) return sections;

  const tagRegex = /<(\/?)((?:chat|plan_json|thinking|tool_call))(?![\w-])>/g;
  let match;
  let curSection = null;
  let lastIdx = 0;

  while ((match = tagRegex.exec(fullText)) !== null) {
    const isClosing = match[1] === "/";
    const tagName = match[2];
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;

    // Content before this tag belongs to the current section
    if (tagStart > lastIdx) {
      const textBefore = fullText.substring(lastIdx, tagStart);
      if (curSection) {
        sections[curSection] += textBefore;
      } else {
        // Content outside any tag is treated as chat content
        sections.chat += textBefore;
      }
    }

    if (isClosing) {
      curSection = null;
    } else {
      curSection = tagName;
    }
    lastIdx = tagEnd;
  }

  // Remaining content after last tag
  if (lastIdx < fullText.length) {
    const remaining = fullText.substring(lastIdx);
    if (curSection) {
      sections[curSection] += remaining;
    } else {
      sections.chat += remaining;
    }
  }

  // Determine current section: check if the text ends inside an open tag
  // Look for the last opening tag that hasn't been closed
  const openTags = [];
  const tagRegex2 = /<(\/?)((?:chat|plan_json|thinking|tool_call))(?![\w-])>/g;
  let m2;
  while ((m2 = tagRegex2.exec(fullText)) !== null) {
    if (m2[1] === "/") {
      openTags.pop();
    } else {
      openTags.push(m2[2]);
    }
  }
  sections.currentSection = openTags.length > 0 ? openTags[openTags.length - 1] : null;

  return sections;
}

// --- Extract and Apply AI Diffs from Full Response ---
// Robustly extracts JSON diff operations from the AI response,
// handling both tagged (<plan_json>) and untagged responses.
// v0.6.0b fix: extraOps — операции, спасённые из «голых» вызовов без тегов
// (extractToolCalls); нормализация "name"→"op"; скан отдельных JSON-объектов.
function extractAndApplyDiffs(fullResponse, chatContent, planJsonContent, extraOps) {
  let diffOps = null;
  let parseError = null;

  // JSON repair function: fix common AI-generated JSON errors
  function repairJson(str) {
    // Fix pattern like "y":100" where a number is erroneously followed by a quote
    // This happens when AI writes "y":100" instead of "y":100
    // Match: colon, digits, quote — but only when the quote is NOT a valid key delimiter
    // i.e., the quote after the number should be followed by , or } or ] or whitespace
    str = str.replace(/:(\d+)"(?=[,}\]\s])/g, (match, num) => ':' + num);
    // Also fix pattern where a number has an extra quote at end of object: "y":100"}
    str = str.replace(/:(\d+)"}/g, (match, num) => ':' + num + '}');
    // Fix trailing commas before ] or }
    str = str.replace(/,\s*([}\]])/g, '$1');
    // Fix single quotes used instead of double quotes
    str = str.replace(/'/g, '"');
    return str;
  }

  // Try to parse JSON with repair
  function tryParseJson(text) {
    // First try direct parse
    try {
      return JSON.parse(text);
    } catch (e) {
      // Try repaired version
      try {
        const repaired = repairJson(text);
        return JSON.parse(repaired);
      } catch (e2) {
        // Try more aggressive repair: fix each object individually
        try {
          const repaired = repairJson(text);
          // Try to extract individual objects and rebuild the array
          const objRegex = /\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g;
          const objects = [];
          let m;
          while ((m = objRegex.exec(repaired)) !== null) {
            try {
              const obj = JSON.parse(m[0]);
              objects.push(obj);
            } catch (e3) {
              // Skip unparseable objects
            }
          }
          if (objects.length > 0) return objects;
        } catch (e3) {}
        throw e; // Throw original error
      }
    }
  }

  // 1. Try plan_json section first (if AI used tags)
  if (planJsonContent && planJsonContent.trim()) {
    try {
      let jsonStr = planJsonContent.trim();
      const arrStart = jsonStr.indexOf("[");
      const arrEnd = jsonStr.lastIndexOf("]");
      if (arrStart !== -1 && arrEnd !== -1 && arrEnd > arrStart) {
        jsonStr = jsonStr.substring(arrStart, arrEnd + 1);
      }
      const parsed = tryParseJson(jsonStr);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // v0.6.0b fix: нормализуем {"name":"add_node",...} → {"op":"add_node",...}
        const ops = parsed.map(normalizeDiffOpObj).filter(Boolean);
        if (ops.length > 0) diffOps = ops;
      }
    } catch (e) {
      parseError = e;
      console.warn("Failed to parse plan_json section:", e);
    }
  }

  // 2. If no plan_json, try to extract JSON array from full raw response
  if (!diffOps && fullResponse && fullResponse.trim()) {
    try {
      const text = fullResponse.trim();
      const arrStart = text.indexOf("[");
      const arrEnd = text.lastIndexOf("]");
      if (arrStart !== -1 && arrEnd !== -1 && arrEnd > arrStart) {
        // Check if the JSON array contains diff operations (objects with "op" field)
        const jsonStr = text.substring(arrStart, arrEnd + 1);
        const parsed = tryParseJson(jsonStr);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const ops = parsed.map(normalizeDiffOpObj).filter(Boolean);
          if (ops.length > 0) diffOps = ops;
        }
      }
    } catch (e) {
      if (!parseError) parseError = e;
      console.warn("Failed to extract JSON from full response:", e);
    }
  }

  // 3. Also try chatContent (in case AI put the JSON in the chat section)
  if (!diffOps && chatContent && chatContent.trim()) {
    try {
      const text = chatContent.trim();
      const arrStart = text.indexOf("[");
      const arrEnd = text.lastIndexOf("]");
      if (arrStart !== -1 && arrEnd !== -1 && arrEnd > arrStart) {
        const jsonStr = text.substring(arrStart, arrEnd + 1);
        const parsed = tryParseJson(jsonStr);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const ops = parsed.map(normalizeDiffOpObj).filter(Boolean);
          if (ops.length > 0) diffOps = ops;
        }
      }
    } catch (e) {
      if (!parseError) parseError = e;
      // Silently skip - chat content may not be JSON
    }
  }

  // 4. v0.6.0b fix: спасённые операции из extractToolCalls («голые» вызовы
  //    {"name":"add_node",...} без тегов, в т.ч. внутри tool_call)
  if (!diffOps && Array.isArray(extraOps) && extraOps.length > 0) {
    diffOps = extraOps;
  }

  // 5. v0.6.0b fix: последний шанс — отдельные JSON-объекты операций в тексте
  //    (строки {"name":"add_node","node":{...}} без массива и без тегов)
  if (!diffOps && fullResponse && fullResponse.trim()) {
    const objRe = /\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g;
    const objects = [];
    let om;
    while ((om = objRe.exec(fullResponse)) !== null) {
      let obj = null;
      try {
        obj = JSON.parse(om[0]);
      } catch (e) {
        try { obj = JSON.parse(repairJson(om[0])); } catch (e2) { obj = null; }
      }
      if (!obj) continue;
      const op = normalizeDiffOpObj(obj);
      if (op) objects.push(op);
    }
    if (objects.length > 0) diffOps = objects;
  }

  // Apply if found
  if (diffOps) {
    pushUndo({ isAi: true, aiTimestamp: Date.now() });
    applyAiDiff(diffOps);
    markUnsaved();
    renderGraph();
    renderGantt();
    updatePanel();
    renderGlobalTodos();
  }

  // Return both result and error info
  return { applied: !!diffOps, ops: diffOps, error: parseError };
}

// --- Stop AI Generation ---
function stopAiGeneration() {
  if (aiAbortController) {
    aiAbortController.abort();
    aiAbortController = null;
  }
}

// --- Raw Response Viewer ---
// v0.6.0b: просмотр сырого вывода нейросети — три вкладки:
//   «Ответы» — сырой текст модели по каждому кругу агентного цикла;
//   «Команды» — вызовы инструментов с аргументами и результатами;
//   «Запрос к API» — полный массив сообщений, ушедший на сервер.
// Принимает строку (совместимость со старыми вызовами) или объект отладки
// { rounds, toolLog, apiMessages, model, timestamp }.
let rawViewerData = null;

function openRawResponseViewer(data) {
  const overlay = document.getElementById("raw-response-overlay");
  const tabsEl = document.getElementById("raw-response-tabs");
  const contentEl = document.getElementById("raw-response-content");
  if (!overlay || !tabsEl || !contentEl) return;

  let dbg;
  if (typeof data === "string") {
    dbg = { rounds: [{ round: 1, text: data, native: false, finishReason: null }], toolLog: [], apiMessages: null };
  } else if (data && typeof data === "object") {
    dbg = data;
  } else {
    dbg = { rounds: [], toolLog: [], apiMessages: null };
  }
  rawViewerData = dbg;
  const rounds = Array.isArray(dbg.rounds) ? dbg.rounds : [];
  const toolLog = Array.isArray(dbg.toolLog) ? dbg.toolLog : [];
  const apiMessages = Array.isArray(dbg.apiMessages) ? dbg.apiMessages : null;

  function makePre(text) {
    const pre = document.createElement("pre");
    pre.className = "raw-pre";
    pre.textContent = (text == null || text === "") ? "(пусто)" : String(text);
    return pre;
  }
  function makeHead(text, cls) {
    const h = document.createElement("div");
    h.className = "raw-block-head" + (cls ? " " + cls : "");
    h.textContent = text;
    return h;
  }
  function makeNote(text) {
    const n = document.createElement("div");
    n.className = "raw-note";
    n.textContent = text;
    return n;
  }

  function renderRoundsTab() {
    if (!rounds.length) {
      contentEl.appendChild(makeNote("Нет данных о кругах ответа."));
      return;
    }
    rounds.forEach(r => {
      const block = document.createElement("div");
      block.className = "raw-block";
      const proto = r.native ? "нативные tool_calls" : "текстовые теги";
      const head = "Круг " + (r.round != null ? r.round : "?") + " — протокол: " + proto +
        (r.finishReason ? " — finish_reason: " + r.finishReason : "");
      block.appendChild(makeHead(head));
      block.appendChild(makePre(r.text));
      contentEl.appendChild(block);
    });
  }

  function renderToolsTab() {
    if (!toolLog.length) {
      contentEl.appendChild(makeNote("Инструменты не вызывались."));
      return;
    }
    toolLog.forEach(t => {
      const block = document.createElement("div");
      block.className = "raw-block";
      const head = (t.ok ? "🔧 " : "⚠️ ") + t.name +
        (t.summary ? " — " + t.summary : "") +
        (t.round != null ? " (круг " + t.round + ")" : "");
      block.appendChild(makeHead(head, t.ok ? "" : "err"));
      block.appendChild(makeNote("аргументы:"));
      block.appendChild(makePre(t.args));
      block.appendChild(makeNote("результат:"));
      block.appendChild(makePre(t.result));
      contentEl.appendChild(block);
    });
  }

  function renderApiTab() {
    if (!apiMessages) {
      contentEl.appendChild(makeNote("Полный запрос к API доступен только для сообщений текущей сессии (в историю чата не сохраняется)."));
      return;
    }
    apiMessages.forEach((m, i) => {
      const block = document.createElement("div");
      block.className = "raw-block";
      let head = "#" + (i + 1) + " [" + (m.role || "?") + "]";
      if (m.tool_call_id) head += " (tool_call_id: " + m.tool_call_id + ")";
      if (m.tool_calls) head += " (содержит tool_calls: " + m.tool_calls.length + ")";
      block.appendChild(makeHead(head));
      let body;
      if (typeof m.content === "string") body = m.content;
      else {
        try { body = JSON.stringify(m.content, null, 2); } catch (e) { body = String(m.content); }
      }
      block.appendChild(makePre(body));
      contentEl.appendChild(block);
    });
  }

  const tabs = [
    { label: "Ответы (" + rounds.length + ")", enabled: rounds.length > 0, render: renderRoundsTab },
    { label: "Команды (" + toolLog.length + ")", enabled: toolLog.length > 0, render: renderToolsTab },
    { label: "Запрос к API", enabled: !!apiMessages, render: renderApiTab },
  ];

  function activate(idx) {
    const btns = tabsEl.querySelectorAll(".raw-tab");
    btns.forEach((btn, i) => btn.classList.toggle("active", i === idx));
    contentEl.innerHTML = "";
    const meta = [];
    if (dbg.model) meta.push("модель: " + dbg.model);
    if (dbg.timestamp) meta.push(new Date(dbg.timestamp).toLocaleString());
    if (meta.length) contentEl.appendChild(makeNote(meta.join(" — ")));
    tabs[idx].render();
    contentEl.scrollTop = 0;
  }

  tabsEl.innerHTML = "";
  tabs.forEach((t, i) => {
    const btn = document.createElement("button");
    btn.className = "raw-tab" + (t.enabled ? "" : " disabled");
    btn.textContent = t.label;
    if (t.enabled) btn.onclick = () => activate(i);
    tabsEl.appendChild(btn);
  });

  const firstEnabled = tabs.findIndex(t => t.enabled);
  activate(firstEnabled >= 0 ? firstEnabled : 0);

  overlay.classList.add("active");
  overlay.focus();
}

function copyRawViewerData() {
  if (!rawViewerData) return;
  let text;
  try { text = JSON.stringify(rawViewerData, null, 2); } catch (e) { text = String(rawViewerData); }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text));
      return;
    }
  } catch (e) { /* fallback ниже */ }
  fallbackCopyText(text);
}

function fallbackCopyText(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  } catch (e) {
    console.warn("Не удалось скопировать сырой вывод", e);
  }
}

function closeRawResponseViewer() {
  const overlay = document.getElementById("raw-response-overlay");
  if (overlay) overlay.classList.remove("active");
}

// --- Setup AI Chat Event Listeners ---
function setupAiChat() {
  // Settings button
  const settingsBtn = document.getElementById("btn-ai-settings");
  if (settingsBtn) {
    settingsBtn.addEventListener("click", openAiSettings);
  }

  // Clear chat button
  const clearChatBtn = document.getElementById("btn-clear-chat");
  if (clearChatBtn) {
    clearChatBtn.addEventListener("click", () => {
      if (aiGenerating) {
        alert("Нельзя очистить чат во время генерации.");
        return;
      }
      if (chatMessages.length === 0) return;
      // v0.5.5: in-app modal instead of the native confirm() dialog
      const doClear = () => clearChatHistory();
      if (typeof window.vpCloseWarning === "function") {
        window
          .vpCloseWarning({
            title: "Очистить историю чата?",
            text: "История чата для этого рабочего пространства будет удалена.",
            confirmText: "Очистить",
          })
          .then((ok) => {
            if (ok) doClear();
          });
      } else if (confirm("Очистить историю чата для этого рабочего пространства?")) {
        doClear();
      }
    });
  }

  // Settings modal buttons
  const fetchModelsBtn = document.getElementById("ai-fetch-models-btn");
  if (fetchModelsBtn) {
    fetchModelsBtn.addEventListener("click", fetchAiModels);
  }

  const saveSettingsBtn = document.getElementById("ai-settings-save");
  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener("click", () => {
      saveAiSettings();
      closeAiSettings();
    });
  }

  const cancelSettingsBtn = document.getElementById("ai-settings-cancel");
  if (cancelSettingsBtn) {
    cancelSettingsBtn.addEventListener("click", closeAiSettings);
  }

  // Settings overlay click to close
  const settingsOverlay = document.getElementById("ai-settings-overlay");
  if (settingsOverlay) {
    settingsOverlay.addEventListener("click", (e) => {
      if (e.target === settingsOverlay) closeAiSettings();
    });
  }

  // Auto-save settings when model selects change
  const chatModelEl = document.getElementById("ai-model-chat");
  const embedModelEl = document.getElementById("ai-model-embed");
  if (chatModelEl) chatModelEl.addEventListener("change", saveAiSettings);
  if (embedModelEl) embedModelEl.addEventListener("change", saveAiSettings);

  // Auto-save URL and key on input
  const apiUrlEl = document.getElementById("ai-api-url");
  const apiKeyEl = document.getElementById("ai-api-key");
  if (apiUrlEl) apiUrlEl.addEventListener("input", saveAiSettingsUrlKey);
  if (apiKeyEl) apiKeyEl.addEventListener("input", saveAiSettingsUrlKey);

  // Raw response viewer modal
  const rawCloseBtn = document.getElementById("raw-response-close");
  if (rawCloseBtn) rawCloseBtn.addEventListener("click", closeRawResponseViewer);
  const rawCopyBtn = document.getElementById("raw-response-copy");
  if (rawCopyBtn) rawCopyBtn.addEventListener("click", copyRawViewerData);
  const rawOverlay = document.getElementById("raw-response-overlay");
  if (rawOverlay) {
    rawOverlay.addEventListener("click", (e) => {
      if (e.target === rawOverlay) closeRawResponseViewer();
    });
    rawOverlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeRawResponseViewer();
    });
  }

  // Chat send button
  const sendBtn = document.getElementById("chat-send-btn");
  if (sendBtn) {
    sendBtn.addEventListener("click", () => sendChatMessage());
  }

  // Chat input: Enter to send, Shift+Enter for newline
  const chatInput = document.getElementById("chat-input");
  if (chatInput) {
    chatInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (aiGenerating) return;
        sendChatMessage();
      }
    });

    // Auto-resize textarea
    chatInput.addEventListener("input", () => {
      chatInput.style.height = "auto";
      chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + "px";
    });
  }

  // Initialize lastAiSnapshot
  const w = ws();
  if (w) {
    lastAiSnapshot = getWorkspaceSnapshot(w);
  }

  // Load AI settings
  loadAiSettings();

  // Load chat history
  loadChatHistory();
}

// --- Override pushUndo to accept meta parameter ---
// (This replaces the existing pushUndo function with one that supports metadata)
const _originalPushUndo = pushUndo;
pushUndo = function(meta) {
  const w = ws();
  if (!w) return;
  if (!w.undoBuffer) { w.undoBuffer = []; w.undoIndex = -1; }
  const snapshotData = getWorkspaceSnapshot(w);
  // Don't push if identical to current top
  if (w.undoBuffer.length > 0 && w.undoIndex >= 0) {
    const current = w.undoBuffer[w.undoIndex];
    if (current && current.data === snapshotData) return;
  }
  const snapshot = { data: snapshotData, timestamp: new Date().toISOString(), ...(meta || {}) };
  // If undoIndex is not at the end, truncate future entries
  if (w.undoIndex < w.undoBuffer.length - 1) {
    w.undoBuffer = w.undoBuffer.slice(0, w.undoIndex + 1);
  }
  w.undoBuffer.push(snapshot);
  // Max 10 entries
  if (w.undoBuffer.length > 10) {
    w.undoBuffer.shift();
  }
  w.undoIndex = w.undoBuffer.length - 1;
  updateUndoRedoButtons();
};

// ==================== v0.5.16: КОАЛЕСИНГ ЧЕКПОЙНОВ ПОДСТРОЙКИ ПАРАМЕТРОВ ====
// Подстройка одного параметра группы раскладки (панель настроек у значка
// привязки) считается ОДНОЙ операцией: сколько бы дискретных шагов (20 px)
// ни было сделано подряд, в undo попадает один чекпойн «до подстройки».
// Отмена возвращает параметр целиком, а не на один шаг.
//
// Механика: первый шаг подстройки запоминает снимок состояния ДО (pending);
// дальнейшие шаги НЕ пишут чекпойны. Коммит откладывается до: смены
// настраиваемого параметра, другой операции (pushUndo), Ctrl+Z/Ctrl+Y,
// закрытия панели или смены воркспейса. Коммит кладёт в буфер снимок «до»
// и текущее состояние — получается ровно одна запись операции.
let _vpParamUndoPending = null; // { w, snapshot, key }

function _vpRawPushSnapshot(w, dataStr, meta) {
  if (!w) return;
  if (!w.undoBuffer) { w.undoBuffer = []; w.undoIndex = -1; }
  // Без изменений относительно вершины — не дублируем запись.
  if (w.undoBuffer.length > 0 && w.undoIndex >= 0) {
    const current = w.undoBuffer[w.undoIndex];
    if (current && current.data === dataStr) return;
  }
  if (w.undoIndex < w.undoBuffer.length - 1) {
    w.undoBuffer = w.undoBuffer.slice(0, w.undoIndex + 1);
  }
  w.undoBuffer.push({ data: dataStr, timestamp: new Date().toISOString(), ...(meta || {}) });
  if (w.undoBuffer.length > 10) {
    w.undoBuffer.shift();
  }
  w.undoIndex = w.undoBuffer.length - 1;
  updateUndoRedoButtons();
}

function vpFlushParamUndo() {
  const p = _vpParamUndoPending;
  if (!p) return;
  _vpParamUndoPending = null;
  // 1) состояние ДО подстройки параметра
  _vpRawPushSnapshot(p.w, p.snapshot, { paramTuning: true });
  // 2) текущее состояние (результат подстройки) — только если активный
  //    воркспейс не менялся с начала подстройки
  try {
    const w = ws();
    if (w && w === p.w) _vpRawPushSnapshot(w, getWorkspaceSnapshot(w), { paramTuning: true });
  } catch (e) { /* ignore */ }
}

window.VPParamUndo = {
  // Начало подстройки параметра: key — "groupId:param". Последовательные
  // подстройки ОДНОГО параметра сливаются в один чекпойн; смена параметра
  // коммитит предыдущий.
  begin: function (key) {
    let w = null;
    try { w = ws(); } catch (e) { return; }
    if (!w) return;
    if (_vpParamUndoPending && (_vpParamUndoPending.w !== w || _vpParamUndoPending.key !== key)) {
      vpFlushParamUndo();
    }
    if (!_vpParamUndoPending) {
      _vpParamUndoPending = { w: w, snapshot: getWorkspaceSnapshot(w), key: key };
    }
  },
  // Конец очередного перетаскивания хваталки — чекпойн остаётся отложенным,
  // чтобы продолжение подстройки того же параметра слилось с предыдущей.
  end: function () { /* хук на будущее */ },
  // Коммит отложенного чекпойна (закрытие панели, другая операция, undo).
  flush: function () { vpFlushParamUndo(); },
};

// Любая другая операция, пишущая чекпойн, сначала коммитит отложенную
// подстройку параметра — иначе её чекпойн «поглотил» бы подстройку.
const _vpPushUndo0516 = pushUndo;
pushUndo = function(meta) {
  if (_vpParamUndoPending) vpFlushParamUndo();
  _vpPushUndo0516(meta);
};
const _vpUndo0516 = undo;
undo = function() {
  if (_vpParamUndoPending) vpFlushParamUndo();
  _vpUndo0516();
};
const _vpRedo0516 = redo;
redo = function() {
  if (_vpParamUndoPending) vpFlushParamUndo();
  _vpRedo0516();
};

// Флаг несохранённого состояния БЕЗ чекпойна — для дискретных шагов
// подстройки параметров (каждый шаг не должен создавать свой чекпойн).
window.vpLayoutFlagUnsaved = function (scope) {
  try {
    const w = ws();
    if (!w) return;
    w.unsaved = true;
    if (w.kind === "assembly" && scope && scope.frame) {
      scope.frame.unsaved = true;
      if (typeof normalizeFrameGeometry === "function") normalizeFrameGeometry(scope.frame);
    }
    if (typeof renderTabs === "function") renderTabs();
  } catch (e) { /* ignore */ }
};

// --- Override undo buffer display to show AI marker ---
// Patch the JSON editor snapshot dropdown to show AI markers
const _originalOpenJsonEditor = typeof openJsonEditor === "function" ? openJsonEditor : null;
if (_originalOpenJsonEditor) {
  const _patchedOpenJsonEditor = _originalOpenJsonEditor;
  openJsonEditor = function() {
    _patchedOpenJsonEditor();
    // After opening, patch the select options
    const select = document.getElementById("je-snapshot-select");
    if (!select) return;
    const w = ws();
    if (!w || !w.undoBuffer) return;
    // Re-populate with AI markers
    select.innerHTML = '<option value="current">Текущее состояние</option>';
    w.undoBuffer.forEach((entry, i) => {
      const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
      const timeStr = ts.toLocaleTimeString();
      const prefix = entry.isAi ? "🤖 " : "";
      const opt = document.createElement("option");
      opt.value = i;
      opt.textContent = `${prefix}Снимок ${i + 1} (${timeStr})`;
      select.appendChild(opt);
    });
    select.value = "current";
  };
}

// --- Patch SVG mousedown to check schemeLocked ---
// This is done by monkey-patching the mousedown handler after setupEventListeners
function patchSchemeLock() {
  const svg = document.getElementById("graph-svg");
  if (!svg) return;

  // We add a capturing event listener that blocks interaction when scheme is locked
  svg.addEventListener("mousedown", (e) => {
    if (schemeLocked) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true); // capture phase - runs before other handlers

  // Also block other interactions
  svg.addEventListener("dblclick", (e) => {
    if (schemeLocked) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);

  svg.addEventListener("contextmenu", (e) => {
    if (schemeLocked) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);
}

// ==================== AI CHAT INIT (called from main init) ====================
function initAiChat() {
  setupLeftPanelResize();
  setupAiChat();
  patchSchemeLock();
  // v0.6.5: позиция кнопки панели определяется CSS (left:100% wrapper'а),
  // ручная синхронизация координат больше не нужна
}
      // ==================== INIT ====================
      window.addEventListener("load", () => {
        init();
      });

      window.addEventListener("resize", () => {
        renderGraph();
        renderGantt();
        if (state.interfaceMode === "kanban") renderKanban();
      });
    // ==================== KANBAN & EXTENSIONS ====================

    // --- Interface Mode ---
    let kanbanSelectedNodeId = null;
    let kanbanHighlightedNodes = [];

    function switchInterface(mode) {
      state.interfaceMode = mode;
      
      const labels = document.querySelectorAll("#interface-switcher .switcher-label");
      labels.forEach(l => {
        l.classList.toggle("active", l.dataset.mode === mode);
      });
      const toggle = document.querySelector("#interface-switcher .toggle-switch");
      if (toggle) {
        toggle.classList.toggle("is-kanban", mode === "kanban");
      }

      const mainArea = document.getElementById("main-area");
      const ganttPanel = document.getElementById("gantt-panel");
      const kanbanView = document.getElementById("kanban-view");
      if (mode === "kanban") {
        mainArea.style.display = "none";
        ganttPanel.style.display = "none";
        kanbanView.classList.add("active");
        renderKanban();
      } else {
        mainArea.style.display = "";
        ganttPanel.style.display = "";
        kanbanView.classList.remove("active");
        renderGraph();
        renderGantt();
      }
      saveState();
    }

    // --- Export Dropdown ---
    function toggleExportDropdown(e) {
      e.stopPropagation();
      const menu = document.getElementById("export-dropdown-menu");
      menu.classList.toggle("open");
    }
    document.addEventListener("click", () => {
      const menu = document.getElementById("export-dropdown-menu");
      if (menu) menu.classList.remove("open");
    });

    // ============================================================
    // v0.6.1: CSV TABLE EXPORT («Экспорт → Таблица (CSV)»)
    // Диалог настройки: разделитель, выбор аргументов чекбоксами с
    // перетаскиванием (порядок колонок), примечания, to-do задачи,
    // ссылки на блоки (диплинки), даты начала/окончания (Гант),
    // сортировка (по названию блока / по значению аргумента),
    // группировка «разобрать по наличию аргумента», фильтры булевых
    // аргументов (экспортировать значение / только true / только false).
    // Файл UTF-8 c BOM (пишет main.js) — Excel открывает кириллицу.
    // ============================================================
    const CSV_DELIMS = [
      { v: ";", l: "Точка с запятой ( ; )" },
      { v: ",", l: "Запятая ( , )" },
      { v: "\t", l: "Табуляция (Tab)" },
    ];

    function csvEscapeCell(v, delim) {
      const s = v === undefined || v === null ? "" : String(v);
      if (s.indexOf(delim) !== -1 || s.indexOf('"') !== -1 || /[\r\n]/.test(s)) {
        return '"' + s.replace(/"/g, '""') + '"';
      }
      return s;
    }

    // Даты выполнения из Ганта: начало = startDate + ganttStart,
    // окончание = startDate + ganttStart + duration - 1 (как nodeDueDate)
    function csvFormatGanttDates(node) {
      const w = ws();
      const gc = (w && w.ganttConfig) || {};
      if (!gc.startDate) return null;
      const start = new Date(gc.startDate + "T00:00:00");
      if (isNaN(start.getTime())) return null;
      const gStart = Number(node.ganttStart) || 0;
      const dur = Math.max(1, Number(node.ganttDuration) || 3);
      const end = new Date(start.getTime());
      start.setDate(start.getDate() + gStart);
      end.setDate(end.getDate() + gStart + dur - 1);
      const fmt = (d) =>
        String(d.getDate()).padStart(2, "0") +
        "." +
        String(d.getMonth() + 1).padStart(2, "0") +
        "." +
        d.getFullYear();
      return { start: fmt(start), end: fmt(end) };
    }

    // Все блоки корня и всех вложенных схем (сборок); frame — схема-владелец
    // для диплинков блоков внутри сборки
    function csvCollectBlocks() {
      const w = ws();
      if (!w) return [];
      const out = [];
      const visit = (data, frame) => {
        if (!data || !Array.isArray(data.nodes)) return;
        data.nodes.forEach((n) => {
          if (n) out.push({ node: n, frame: frame || null });
        });
        (data.frames || []).forEach((fr) => visit(fr.data, fr));
      };
      visit(w, null);
      return out;
    }

    function csvBlockDeeplink(entry) {
      const w = ws();
      if (!w) return "";
      const paths = window.vpWorkspacePaths || {};
      // блок внутри схемы-кадра сборки — ссылка на файл этой схемы
      if (entry.frame && entry.frame.path) {
        return buildBlockDeeplinkUrl(
          entry.frame.path,
          entry.node.id,
          getAssemblyRef(),
        );
      }
      const p = paths[w.wsId];
      if (p) return buildBlockDeeplinkUrl(p, entry.node.id, null);
      // схема не сохранена — диплинка нет
      return "";
    }

    function csvArgDisplayValue(arg, v) {
      if (arg.type === "bool") return v === true ? "true" : "false";
      if (v === undefined || v === null) return "";
      return String(v);
    }

    // Строки после булевых фильтров (filter-true / filter-false)
    function csvSelectEntries(settings) {
      const entries = csvCollectBlocks();
      const filters = (settings.argOrder || []).filter(
        (a) => a.included && a.mode !== "value" && getArgById(a.argId),
      );
      if (!filters.length) return entries;
      return entries.filter(({ node }) =>
        filters.every((f) => {
          const has = node.args && f.argId in node.args;
          return f.mode === "filter-true"
            ? has && node.args[f.argId] === true
            : has && node.args[f.argId] === false;
        }),
      );
    }

    const csvNameCmp = (a, b) =>
      String(a.node.name || "").localeCompare(
        String(b.node.name || ""),
        dateLocale(), // v0.6.5: локаль по языку интерфейса
        { numeric: true },
      );

    // Сортировка / группировка строк
    function csvSortEntries(entries, settings) {
      const arr = entries.slice();
      const checked = (settings.argOrder || []).filter(
        (a) => a.included && getArgById(a.argId),
      );

      // «Разобрать по наличию аргумента»: сначала блоки с аргументом 1
      // (по алфавиту названий), затем с аргументом 2 (кроме уже выведенных)
      // и т.д.; блоки без выбранных аргументов — в конце
      if (settings.groupByArgPresence && checked.length) {
        const rest = arr.slice();
        const groups = [];
        checked.forEach((cfg) => {
          const inGroup = rest.filter(
            (e) => e.node.args && cfg.argId in e.node.args,
          );
          groups.push(...inGroup.sort(csvNameCmp));
          inGroup.forEach((e) => rest.splice(rest.indexOf(e), 1));
        });
        groups.push(...rest.sort(csvNameCmp));
        return groups;
      }

      if (settings.sortMode === "arg" && settings.sortArgId) {
        const arg = getArgById(settings.sortArgId);
        const withArg = [];
        const without = [];
        arr.forEach((e) => {
          const v = e.node.args ? e.node.args[settings.sortArgId] : undefined;
          const has =
            v !== undefined && v !== null && String(v) !== "";
          (has ? withArg : without).push(e);
        });
        withArg.sort((a, b) => {
          const va = a.node.args[settings.sortArgId];
          const vb = b.node.args[settings.sortArgId];
          if (arg && arg.type === "num") {
            const na = parseNumericArgValue(va);
            const nb = parseNumericArgValue(vb);
            if (na !== null && nb !== null) return na - nb;
          }
          return String(va).localeCompare(String(vb), dateLocale(), {
            numeric: true,
          });
        });
        // блоки без этого аргумента — в конец, по алфавиту названий
        return withArg.concat(without.sort(csvNameCmp));
      }

      return arr.sort(csvNameCmp);
    }

    function buildCsvContent(settings) {
      const delim = settings.delimiter || ";";
      const entries = csvSortEntries(csvSelectEntries(settings), settings);
      const argCols = (settings.argOrder || [])
        .filter((a) => a.included && a.mode === "value" && getArgById(a.argId))
        .map((a) => getArgById(a.argId));
      const maxTodos = settings.includeTodos
        ? entries.reduce(
            (mx, e) => Math.max(mx, (e.node.todos || []).length),
            0,
          )
        : 0;

      const header = ["Название блока"];
      if (settings.includeLinks) header.push("Ссылка на блок");
      argCols.forEach((arg) => header.push(arg.name));
      if (settings.includeNotes) header.push("Примечание");
      if (settings.includeDates) {
        header.push("Дата начала выполнения", "Дата окончания выполнения");
      }
      for (let i = 1; i <= maxTodos; i++) {
        header.push("To-do задача " + i, "Статус to-do задачи " + i);
      }

      const rows = entries.map((e) => {
        const n = e.node;
        const row = [n.name || ""];
        if (settings.includeLinks) row.push(csvBlockDeeplink(e));
        argCols.forEach((arg) => {
          const has = n.args && arg.id in n.args;
          row.push(has ? csvArgDisplayValue(arg, n.args[arg.id]) : "");
        });
        if (settings.includeNotes) row.push(n.note || "");
        if (settings.includeDates) {
          const d = csvFormatGanttDates(n);
          row.push(d ? d.start : "", d ? d.end : "");
        }
        if (settings.includeTodos) {
          const todos = n.todos || [];
          for (let i = 0; i < maxTodos; i++) {
            const t = todos[i];
            row.push(
              t && t.text ? t.text : "",
              t ? (t.done ? "true" : "false") : "",
            );
          }
        }
        return row;
      });

      return [header]
        .concat(rows)
        .map((r) =>
          r.map((cell) => csvEscapeCell(cell, delim)).join(delim),
        )
        .join("\r\n");
    }

    // ---------- CSV export dialog ----------
    let csvExportSettings = null;
    let csvDragEl = null;

    function defaultCsvExportSettings() {
      return {
        delimiter: ";",
        argOrder: [],
        includeNotes: true,
        includeTodos: true,
        includeLinks: true,
        includeDates: true,
        sortMode: "name", // "name" | "arg"
        sortArgId: null,
        groupByArgPresence: false,
      };
    }

    // Синхронизирует список аргументов с текущими аргументами схемы
    // (сохраняет прежние настройки, удаляет удалённые, добавляет новые)
    function syncCsvArgOrder(settings) {
      const args = getWsArguments();
      const old = {};
      (settings.argOrder || []).forEach((c) => {
        old[c.argId] = c;
      });
      settings.argOrder = args.map((a) => {
        if (old[a.id]) {
          old[a.id].mode = a.type === "bool" ? old[a.id].mode || "value" : "value";
          return old[a.id];
        }
        return { argId: a.id, included: true, mode: "value" };
      });
    }

    function csvDirname(p) {
      const s = String(p || "");
      const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
      return i > 0 ? s.slice(0, i) : "";
    }

    function openCsvExportDialog() {
      const w = ws();
      if (!w) return;
      const menu = document.getElementById("export-dropdown-menu");
      if (menu) menu.classList.remove("open");

      if (!csvExportSettings) csvExportSettings = defaultCsvExportSettings();
      syncCsvArgOrder(csvExportSettings);
      const settings = csvExportSettings;
      const args = getWsArguments();
      if (!settings.sortArgId || !getArgById(settings.sortArgId)) {
        settings.sortArgId = args.length ? args[0].id : null;
      }
      if (!CSV_DELIMS.some((d) => d.v === settings.delimiter)) {
        settings.delimiter = ";";
      }

      const isLight = state.theme === "light";
      const overlay = document.createElement("div");
      overlay.id = "csv-export-overlay";
      overlay.style.cssText =
        "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:5000;display:flex;align-items:center;justify-content:center;";
      overlay.onmousedown = (e) => e.stopPropagation();

      const modal = document.createElement("div");
      modal.style.cssText =
        "width:480px;max-width:94vw;max-height:88vh;overflow-y:auto;background:var(--bg-secondary);border:1px solid var(--border-color);border-radius:8px;box-shadow:0 8px 24px var(--shadow);color:var(--text-primary);font-size:12px;display:flex;flex-direction:column;padding:16px;gap:10px;";

      const title = document.createElement("h3");
      title.textContent = "Экспорт таблицы (CSV)";
      title.style.cssText = "margin:0;font-size:15px;";
      modal.appendChild(title);

      const mkLabel = (text) => {
        const el = document.createElement("div");
        el.style.cssText =
          "color:var(--text-muted);font-size:11px;font-weight:bold;";
        el.textContent = text;
        return el;
      };
      const mkCheckbox = (label, checked, onChange, titleText) => {
        const lbl = document.createElement("label");
        lbl.style.cssText =
          "display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--text-secondary);";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !!checked;
        cb.style.cssText = "cursor:pointer;width:auto;margin:0;flex-shrink:0;";
        if (titleText) lbl.title = titleText;
        cb.addEventListener("change", () => onChange(cb.checked));
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(label));
        return { wrap: lbl, cb: cb };
      };

      // --- delimiter ---
      const delimRow = document.createElement("div");
      delimRow.style.cssText = "display:flex;align-items:center;gap:8px;";
      const delimLbl = document.createElement("span");
      delimLbl.textContent = "Разделитель:";
      delimLbl.style.cssText = "color:var(--text-secondary);white-space:nowrap;";
      delimRow.appendChild(delimLbl);
      const delimSel = document.createElement("select");
      delimSel.style.cssText =
        "background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);border-radius:4px;font-size:12px;padding:3px 6px;cursor:pointer;";
      CSV_DELIMS.forEach((d) => {
        const o = document.createElement("option");
        o.value = d.v;
        o.textContent = d.l;
        delimSel.appendChild(o);
      });
      delimSel.value = settings.delimiter;
      delimSel.addEventListener("change", () => {
        settings.delimiter = delimSel.value;
      });
      delimRow.appendChild(delimSel);
      modal.appendChild(delimRow);

      // --- arguments list (draggable) ---
      modal.appendChild(
        mkLabel(
          "Аргументы — отметьте для экспорта, перетащите для порядка колонок",
        ),
      );
      const argsList = document.createElement("div");
      argsList.style.cssText =
        "display:flex;flex-direction:column;gap:3px;max-height:180px;overflow-y:auto;border:1px solid var(--border-color);border-radius:4px;padding:5px;background:var(--bg-tertiary);";
      modal.appendChild(argsList);

      const renderArgsList = () => {
        argsList.innerHTML = "";
        if (!settings.argOrder.length) {
          const empty = document.createElement("div");
          empty.style.cssText = "color:var(--text-muted);font-size:11px;";
          empty.textContent =
            "Аргументов нет — добавьте их в правой панели свойств (сбросить выделение) → «Аргументы».";
          argsList.appendChild(empty);
          return;
        }
        settings.argOrder.forEach((cfg, idx) => {
          const arg = getArgById(cfg.argId);
          if (!arg) return;
          const row = document.createElement("div");
          row.style.cssText =
            "display:flex;align-items:center;gap:6px;background:var(--bg-secondary);border:1px solid var(--border-color);border-radius:4px;padding:3px 6px;cursor:grab;";
          row.draggable = true;
          row.title = "Перетащите, чтобы изменить порядок колонок";

          const handle = document.createElement("span");
          handle.textContent = "⠿";
          handle.style.cssText =
            "color:var(--text-muted);cursor:grab;user-select:none;flex-shrink:0;";
          row.appendChild(handle);

          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !!cfg.included;
          cb.style.cssText = "cursor:pointer;width:auto;margin:0;flex-shrink:0;";
          cb.addEventListener("change", () => {
            cfg.included = cb.checked;
            renderArgsList();
            refreshCsvFooter();
          });
          row.appendChild(cb);

          const name = document.createElement("span");
          name.textContent = arg.name;
          name.style.cssText =
            "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:bold;color:var(--text-primary);";
          row.appendChild(name);

          const typeChip = document.createElement("span");
          typeChip.textContent = ARG_TYPE_LABELS[arg.type] || "";
          typeChip.style.cssText =
            "font-size:10px;color:var(--text-muted);border:1px solid var(--border-color);border-radius:8px;padding:0 6px;white-space:nowrap;flex-shrink:0;";
          row.appendChild(typeChip);

          // Для логических аргументов — режим: значение или фильтр true/false
          if (arg.type === "bool") {
            const modeSel = document.createElement("select");
            modeSel.style.cssText =
              "background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);border-radius:3px;font-size:11px;padding:1px 3px;cursor:pointer;flex-shrink:0;";
            [
              ["value", "Значение"],
              ["filter-true", "Фильтр: true"],
              ["filter-false", "Фильтр: false"],
            ].forEach(([v, l]) => {
              const o = document.createElement("option");
              o.value = v;
              o.textContent = l;
              modeSel.appendChild(o);
            });
            modeSel.value = cfg.mode || "value";
            modeSel.title = cfg.mode === "value"
              ? "Экспортировать значение (true/false) колонкой"
              : "Фильтровать: в экспорт попадут блоки с этим значением аргумента";
            modeSel.addEventListener("change", () => {
              cfg.mode = modeSel.value;
              refreshCsvFooter();
            });
            row.appendChild(modeSel);
          }

          row.addEventListener("dragstart", () => {
            csvDragEl = row;
            row.style.opacity = "0.5";
          });
          row.addEventListener("dragend", () => {
            csvDragEl = null;
            row.style.opacity = "";
          });
          row.addEventListener("dragover", (e) => {
            e.preventDefault();
            if (!csvDragEl || csvDragEl === row) return;
            const fromIdx = settings.argOrder.findIndex(
              (c) => c.argId === csvDragEl.dataset.argId,
            );
            if (fromIdx === -1) return;
            const rect = row.getBoundingClientRect();
            const before = e.clientY < rect.top + rect.height / 2;
            let toIdx = idx;
            const item = settings.argOrder[fromIdx];
            settings.argOrder.splice(fromIdx, 1);
            toIdx = settings.argOrder.indexOf(
              settings.argOrder.find((c) => c.argId === cfg.argId),
            );
            settings.argOrder.splice(before ? toIdx : toIdx + 1, 0, item);
            renderArgsList();
            refreshCsvFooter();
          });
          row.dataset.argId = cfg.argId;
          argsList.appendChild(row);
        });
      };
      renderArgsList();

      // --- include checkboxes ---
      const incWrap = document.createElement("div");
      incWrap.style.cssText =
        "display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--border-color);padding-top:8px;";
      incWrap.appendChild(
        mkCheckbox("Примечания", settings.includeNotes, (v) => {
          settings.includeNotes = v;
          refreshCsvFooter();
        }).wrap,
      );
      incWrap.appendChild(
        mkCheckbox(
          "To-do задачи (текст + статус true/false)",
          settings.includeTodos,
          (v) => {
            settings.includeTodos = v;
            refreshCsvFooter();
          },
        ).wrap,
      );
      incWrap.appendChild(
        mkCheckbox(
          "Ссылки на блоки (диплинки)",
          settings.includeLinks,
          (v) => {
            settings.includeLinks = v;
            refreshCsvFooter();
          },
          "Диплинк vplanner:// доступен, если схема/файл сохранена на диск",
        ).wrap,
      );
      incWrap.appendChild(
        mkCheckbox(
          "Даты начала и завершения (из диаграммы Ганта)",
          settings.includeDates,
          (v) => {
            settings.includeDates = v;
            refreshCsvFooter();
          },
        ).wrap,
      );
      modal.appendChild(incWrap);

      // --- sorting ---
      const sortWrap = document.createElement("div");
      sortWrap.style.cssText =
        "display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--border-color);padding-top:8px;";
      sortWrap.appendChild(mkLabel("Сортировка"));
      const sortRow = document.createElement("div");
      sortRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
      const mkRadio = (label, val) => {
        const lbl = document.createElement("label");
        lbl.style.cssText =
          "display:flex;align-items:center;gap:4px;cursor:pointer;color:var(--text-secondary);white-space:nowrap;";
        const rad = document.createElement("input");
        rad.type = "radio";
        rad.name = "csv-sort-mode";
        rad.value = val;
        rad.checked = settings.sortMode === val;
        rad.style.cssText = "cursor:pointer;width:auto;margin:0;";
        rad.addEventListener("change", () => {
          if (rad.checked) {
            settings.sortMode = val;
            sortArgSel.disabled = settings.sortMode !== "arg";
          }
        });
        lbl.appendChild(rad);
        lbl.appendChild(document.createTextNode(label));
        return lbl;
      };
      sortRow.appendChild(mkRadio("По названию блока", "name"));
      sortRow.appendChild(mkRadio("По значению аргумента", "arg"));
      const sortArgSel = document.createElement("select");
      sortArgSel.style.cssText =
        "background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border-color);border-radius:4px;font-size:12px;padding:3px 6px;cursor:pointer;max-width:200px;";
      args.forEach((a) => {
        const o = document.createElement("option");
        o.value = a.id;
        o.textContent = a.name;
        sortArgSel.appendChild(o);
      });
      sortArgSel.value = settings.sortArgId || (args[0] && args[0].id) || "";
      sortArgSel.disabled = settings.sortMode !== "arg";
      sortArgSel.title = "Блоки без этого аргумента попадут в конец списка (по алфавиту названий)";
      sortArgSel.addEventListener("change", () => {
        settings.sortArgId = sortArgSel.value || null;
        refreshCsvFooter();
      });
      sortRow.appendChild(sortArgSel);
      sortWrap.appendChild(sortRow);

      const groupCp = mkCheckbox(
        "Разобрать по наличию аргумента",
        settings.groupByArgPresence,
        (v) => {
          settings.groupByArgPresence = v;
          refreshCsvFooter();
        },
        "Сначала блоки с аргументом 1 (по алфавиту названий), затем с аргументом 2 (кроме уже выведенных) и т.д. Порядок аргументов — как в списке выше",
      );
      groupCp.wrap.style.paddingLeft = "2px";
      sortWrap.appendChild(groupCp.wrap);
      modal.appendChild(sortWrap);

      // --- footer: count + buttons ---
      const footer = document.createElement("div");
      footer.style.cssText =
        "display:flex;align-items:center;gap:8px;border-top:1px solid var(--border-color);padding-top:10px;margin-top:2px;";
      const countLbl = document.createElement("span");
      countLbl.style.cssText =
        "flex:1;min-width:0;color:var(--text-secondary);font-size:11px;";
      footer.appendChild(countLbl);

      const cancelBtn = document.createElement("button");
      cancelBtn.textContent = "Отмена";
      cancelBtn.style.cssText =
        "padding:6px 16px;border:1px solid var(--border-color);background:transparent;color:var(--text-primary);border-radius:4px;cursor:pointer;font-size:12px;";
      cancelBtn.onclick = () => overlay.remove();
      footer.appendChild(cancelBtn);

      const saveBtn = document.createElement("button");
      saveBtn.textContent = "Сохранить";
      saveBtn.style.cssText =
        "padding:6px 16px;border:none;background:var(--accent);color:#fff;border-radius:4px;cursor:pointer;font-size:12px;font-weight:bold;";
      saveBtn.onclick = async () => {
        const content = buildCsvContent(settings);
        const paths = window.vpWorkspacePaths || {};
        const dir = csvDirname(paths[w.wsId]);
        const baseName = (w.name || "export").replace(/[\\/:*?"<>|]/g, "_");
        if (window.vpNative && typeof window.vpNative.saveCsv === "function") {
          const res = await window.vpNative.saveCsv(
            content,
            baseName + ".csv",
            dir || null,
          );
          if (res.canceled) return;
          if (res.ok) {
            showToast("Таблица сохранена: " + res.name);
            overlay.remove();
          } else {
            showToast(
              "Ошибка сохранения: " + (res.error || "неизвестная ошибка"),
            );
          }
        } else {
          // Fallback для режима без Electron — загрузка через браузер
          const blob = new Blob(["\uFEFF" + content], {
            type: "text/csv;charset=utf-8",
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = baseName + ".csv";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          overlay.remove();
        }
      };
      footer.appendChild(saveBtn);
      modal.appendChild(footer);

      const refreshCsvFooter = () => {
        const selected = csvSelectEntries(settings);
        const n = selected.length;
        let text = "В экспорт попадёт блоков: " + n;
        if (settings.includeTodos && n > 0) {
          const maxT = selected.reduce(
            (mx, e) => Math.max(mx, (e.node.todos || []).length),
            0,
          );
          if (maxT > 0) text += "  ·  пар колонок to-do: " + maxT;
        }
        countLbl.textContent = text;
        saveBtn.disabled = n === 0;
        saveBtn.style.opacity = n === 0 ? "0.5" : "1";
        saveBtn.style.cursor = n === 0 ? "not-allowed" : "pointer";
      };
      refreshCsvFooter();

      overlay.appendChild(modal);
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) overlay.remove();
      });
      document.body.appendChild(overlay);
    }

    // --- Gantt SVG Export ---
    function exportGanttSVG() {
      const canvas = document.getElementById("gantt-canvas");
      if (!canvas) return;
      const w = ws();
      const gc = w.ganttConfig;
      const unitsMode = gc.timeMode === "units";
      const startDate = new Date(gc.startDate);
      const endDate = new Date(gc.endDate);
      const totalDays = Math.max(1, Math.round((endDate - startDate) / 86400000));
      const canvasW = canvas.width;
      const canvasH = canvas.height;

      let svgParts = [];
      // v0.5.11: var() is not resolved in a standalone SVG — take concrete
      // colors from the computed style (previously text/bars were black)
      const pStyleG = getComputedStyle(document.documentElement);
      const gAccent = pStyleG.getPropertyValue("--accent").trim() || "#2e6fd9";
      const gTextPrimary = pStyleG.getPropertyValue("--text-primary").trim() || "#1d2939";
      svgParts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}" viewBox="0 0 ${canvasW} ${canvasH}">`);
      svgParts.push(`<rect width="${canvasW}" height="${canvasH}" fill="${getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim()}"/>`);

      const ganttNodes = w.nodes.filter(n => n.inGantt !== false);
      const rowH = 32;
      const dayW = (canvasW / totalDays) * gc.zoom;

      // Header with dates (or units-mode caption)
      svgParts.push(`<text x="10" y="16" fill="${gAccent}" font-size="11">${unitsMode ? "Диаграмма Ганта: ось — условные единицы (у.е.)" : `Диаграмма Ганта: ${gc.startDate} — ${gc.endDate}`}</text>`);

      ganttNodes.forEach((node, i) => {
        const y = 28 + i * rowH;
        const barX = node.ganttStart * dayW;
        const barW = Math.max(node.ganttDuration * dayW, 4);
        const fillColor = node.fill ? colorToHex(node.fill) : gAccent;
        svgParts.push(`<rect x="${barX}" y="${y+4}" width="${barW}" height="${rowH-8}" rx="4" fill="${fillColor}" opacity="0.6"/>`);
        svgParts.push(`<text x="${barX + 4}" y="${y + rowH/2 + 2}" font-size="10" fill="${gTextPrimary}">${node.name}</text>`);
        if (isNodeFrozen(node.id)) {
          svgParts.push(`<rect x="${barX}" y="${y+4}" width="3" height="${rowH-8}" fill="#00b8d4"/>`);
        }
      });
      svgParts.push('</svg>');

      const svgString = svgParts.join('\n');
      const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = ws().name + "_гант.svg";
      a.click();
      URL.revokeObjectURL(url);
    }

    // --- v0.5.9: shared *.gmem parsing ---
    // Extracted from importWorkspaceData so an already-open scheme tab can
    // be rebuilt in place from the same file content (assembly sync)
    // v0.5.13: локальная нормализация layoutGroups — работает и когда
    // движок раскладки ещё не загрузился (window.VPLayout недоступен).
    function normalizeLayoutGroupsLocal(data) {
      if (!data || typeof data !== "object") return;
      if (!Array.isArray(data.layoutGroups)) {
        data.layoutGroups = [];
        return;
      }
      const ids = new Set((data.nodes || []).map((n) => n.id));
      const used = new Set();
      const out = [];
      data.layoutGroups.forEach((g) => {
        if (!g || typeof g !== "object") return;
        if (["stack", "row", "radial"].indexOf(g.pattern) < 0) return;
        const members = [];
        (Array.isArray(g.members) ? g.members : []).forEach((m) => {
          const id = typeof m === "string" ? m : (m && m.id);
          if (!id || !ids.has(id) || used.has(id)) return;
          used.add(id);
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
        if (g.pattern !== "radial" && !parent) return;
        if (members.length === 0) return;
        // v0.5.16: индивидуальные параметры группы — только известные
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

    function buildDetailWorkspaceState(data) {
      let nextNodeNum = 1;
      const idxToNodeId = {};
      const nodes = (data.nodes || []).map((n, i) => {
        if (!n.id) n.id = "n" + nextNodeNum;
        idxToNodeId[i + 1] = n.id;
        const idNumMatch = n.id.match(/^n(\d+)$/);
        if (idNumMatch) {
          idxToNodeId[parseInt(idNumMatch[1])] = n.id;
          nextNodeNum = Math.max(nextNodeNum, parseInt(idNumMatch[1]) + 1);
        } else {
          nextNodeNum++;
        }
        return normalizeNode(n);
      });

      nodes.forEach(n => {
        if (n.subgraphId && typeof n.subgraphId === "number") {
          n.subgraphId = "sg" + n.subgraphId;
        }
      });

      let edges;
      if (data.connections && Array.isArray(data.connections)) {
        edges = data.connections.map((c, i) => {
          if (typeof c === "string") {
            const edge = connectionStringToEdge(c, i);
            const resolveRef = (ref) => {
              if (idxToNodeId[ref]) return idxToNodeId[ref];
              if (ref.startsWith && ref.startsWith("n")) return ref;
              return ref;
            };
            edge.from = resolveRef(edge.from);
            edge.to = resolveRef(edge.to);
            return edge;
          }
          return normalizeEdge({...c});
        });
      } else if (data.edges && Array.isArray(data.edges)) {
        edges = data.edges.map(e => normalizeEdge({...e}));
      } else {
        edges = [];
      }

      const subgraphs = (data.subgraphs || []).map((s, i) => {
        if (!s.id) s.id = "sg" + (i + 1);
        if (s.nodeIds) {
          s.nodeIds = s.nodeIds.map(nid => {
            if (typeof nid === "number" && idxToNodeId[nid]) return idxToNodeId[nid];
            return nid;
          });
        }
        return normalizeSubgraph(s);
      });

      subgraphs.forEach(sg => {
        if (sg.nodeIds) {
          sg.nodeIds.forEach(nid => {
            const n = nodes.find(nd => nd.id === nid);
            if (n) n.subgraphId = sg.id;
          });
        }
      });

      // v0.4.2: migrate note anchors (center → top-left corner) for older files
      if (data.noteAnchor !== "corner") {
        migrateNoteAnchors(nodes);
      }

      // v0.5.13: паттерновые группы раскладки (метаданные; позиции не
      // пересчитываются — схема открывается «как была закрыта»)
      normalizeLayoutGroupsLocal(data);

      return {
        nodes: nodes,
        edges: edges,
        subgraphs: subgraphs,
        // v0.5.13: группы раскладки
        layoutGroups: Array.isArray(data.layoutGroups) ? data.layoutGroups : [],
        // v0.5.2: deeplink protocol rules (optional in old files)
        deeplinkProtocols: normalizeDeeplinkProtocols(data.deeplinkProtocols),
        ganttConfig: Object.assign({
          startDate: new Date().toISOString().split("T")[0],
          endDate: new Date(Date.now() + 30 * 86400000).toISOString().split("T")[0],
          zoom: 1,
          scrollY: 0,
          weekStart: 1,
          weekendDays: [0, 6],
          weekendsEnabled: true, // v0.6.5
          timeMode: "dates",
        }, data.ganttConfig || {}),
        kanbanConfig: data.kanbanConfig || {
          columns: [
            { id: "col_1", name: "Не выполнено", color: "red", autoCompleteTodos: false },
            { id: "col_2", name: "В работе", color: "yellow", autoCompleteTodos: false },
            { id: "col_3", name: "Выполнено", color: "green", autoCompleteTodos: true }
          ]
        },
        // v0.5.7: color notes (Управление выделениями) live in the file
        highlightNotes: normalizeHighlightNotes(data.highlightNotes),
        // v0.5.11: определения аргументов схемы (для фильтра блоков)
        arguments: normalizeWorkspaceArguments(data.arguments),
      };
    }

    // --- importWorkspaceData ---
    function importWorkspaceData(data, name) {
      // v0.5.5: assembly (*.gmemas) import — root blocks + frames (addresses)
      if (data && data.kind === "assembly") {
        const asmWs = newWorkspace(name || data.name || "Сборка", "assembly");
        // root blocks (v0.5.5: assembly is a scheme-type file too)
        (data.nodes || []).forEach((n) => {
          if (!n || (!n.id && !n.name)) return;
          asmWs.nodes.push(normalizeNode({ ...n, id: n.id || undefined }));
        });
        let rawEdges = [];
        if (Array.isArray(data.connections)) rawEdges = data.connections;
        else if (Array.isArray(data.edges)) rawEdges = data.edges;
        asmWs.edges = rawEdges.map((c, i) => {
          if (typeof c === "string") return connectionStringToEdge(c, i);
          return normalizeEdge({ ...c });
        });
        (data.subgraphs || []).forEach((s) => {
          if (!s || !s.id) return;
          asmWs.subgraphs.push(normalizeSubgraph({ ...s }));
        });
        computeNextId(asmWs);
        // v0.5.11: определения аргументов сборки
        asmWs.arguments = normalizeWorkspaceArguments(data.arguments);
        asmWs.frames = (data.frames || []).map((f, i) => {
          const fr = {
            id: String(f.id || "f" + (i + 1)),
            path: String(f.path || ""),
            name: String(f.name || ""),
            kind: /\.gmemas$/i.test(String(f.path || "")) || f.kind === "assembly" ? "assembly" : "detail",
            x: Number(f.x) || 0,
            y: Number(f.y) || 0,
            w: 0,
            h: 0,
            readOnly: false,
            missing: false,
            collapsed: !!f.collapsed,
            unsaved: false,
            data: null,
          };
          // Legacy v0.5.4 layout-only blocks
          if (f.blocks && f.blocks.length) {
            fr.data = emptyFrameData();
            f.blocks.forEach((b) => {
              if (!b) return;
              fr.data.nodes.push(normalizeNode({ id: b.id, name: b.name, x: Number(b.x) || 0, y: Number(b.y) || 0 }));
            });
          }
          normalizeFrameGeometry(fr);
          return fr;
        });
        asmWs.links = (data.links || []).map((l, i) => asmNormalizeLink({
          id: String((l && l.id) || "l" + (i + 1)),
          from: l && l.from && l.from.node
            ? { node: String(l.from.node) }
            : {
                frame: String((l.from && l.from.frame) || ""),
                block: l.from && l.from.block ? String(l.from.block) : null,
              },
          to: l && l.to && l.to.node
            ? { node: String(l.to.node) }
            : {
                frame: String((l.to && l.to.frame) || ""),
                block: l.to && l.to.block ? String(l.to.block) : null,
              },
          label: String((l && l.label) || ""),
        }));
        asmWs.groups = (data.groups || []).map((g, i) => ({
          id: String(g.id || "g" + (i + 1)),
          name: String(g.name || "Группа"),
          frameIds: (g.frameIds || []).map(String),
        }));
        asmWs.graphTransform = data.graphTransform || { x: 0, y: 0, scale: 1 };
        asmWs.treeCollapsed = data.treeCollapsed || {};
        // v0.6.4: свёрнутая панель дерева восстанавливается из файла
        asmWs.treePanelCollapsed = data.treePanelCollapsed === true;
        // v0.6.5: настройки времени сборки (ось дат/у.е., начальное время,
        // выходные) теперь сохраняются в файл и восстанавливаются
        if (data.ganttConfig && typeof data.ganttConfig === "object") {
          asmWs.ganttConfig = Object.assign(asmWs.ganttConfig, data.ganttConfig);
        }
        asmWs.deeplinkProtocols = normalizeDeeplinkProtocols(data.deeplinkProtocols);
        // v0.5.7: color notes (Управление выделениями) live in the file
        asmWs.highlightNotes = normalizeHighlightNotes(data.highlightNotes);
        state.workspaces.push(asmWs);
        state.activeWsIndex = state.workspaces.length - 1;
        // v0.5.13: группы раскладки корня сборки из файла
        asmWs.layoutGroups = Array.isArray(data.layoutGroups) ? data.layoutGroups : [];
        if (window.VPLayout) window.VPLayout.normalizeGroupsData(asmWs);
        selectedNodes = [];
        selectedNodeRefs = [];
        asmClearSelection();
        renderTabs();
        renderGraph();
        renderGantt();
        updatePanel();
        saveState();
        updateUndoRedoButtons();
        return;
      }
      // --- v0.5.9: shared *.gmem parsing (see buildDetailWorkspaceState) ---
      const wsParts = buildDetailWorkspaceState(data);
      const newWs = {
        wsId: generateWsId(),
        name: name || data.name || "Импортированное пространство",
        kind: "detail", // v0.5.4
        nodes: wsParts.nodes,
        edges: wsParts.edges,
        subgraphs: wsParts.subgraphs,
        // v0.5.13: группы раскладки из файла
        layoutGroups: wsParts.layoutGroups || [],
        nextId: 1,
        unsaved: false,
        deeplinkProtocols: wsParts.deeplinkProtocols,
        graphTransform: data.graphTransform || { x: 0, y: 0, scale: 1 },
        ganttConfig: wsParts.ganttConfig,
        kanbanConfig: wsParts.kanbanConfig,
        highlightNotes: wsParts.highlightNotes,
        // v0.6.3: определения аргументов схемы (*.gmem) — buildDetailWorkspaceState
        // их возвращает, но раньше поле терялось при создании newWs: после
        // перезапуска приложения список аргументов пропадал (в сборках и во
        // фреймах он при этом восстанавливался). Значения блоков (node.args)
        // переживали загрузку, но без определений становились невидимыми.
        arguments: wsParts.arguments,
        fileHandle: null,
        undoBuffer: [],
        undoIndex: -1,
      };
      newWs.noteAnchor = "corner";
      computeNextId(newWs);

      state.workspaces.push(newWs);
      state.activeWsIndex = state.workspaces.length - 1;
      selectedNodes = [];
      selectedNodeRefs = [];
      renderTabs();
      renderGraph();
      renderGantt();
      if (state.interfaceMode === "kanban") renderKanban();
      clearSelection();
      saveState();
      if (typeof loadChatHistory === 'function') loadChatHistory();
      updateUndoRedoButtons();
    }

    // ==================== v0.5.9: SCHEME TAB <-> ASSEMBLY SYNC ====================
    // A scheme edited inside an assembly (*.gmemas) lives in its frame; the
    // same *.gmem file can ALSO be open as a separate tab. Saving the frame
    // writes the file, so the open tab must follow it — otherwise the two
    // copies drift apart and alternating edits start conflicting.

    // Rebuild an existing scheme (detail) workspace IN PLACE from parsed
    // file data. Keeps wsId, tab name/position and the current view
    // transform; resets undo history (structure changed wholesale).
    function rebuildDetailWorkspaceFromData(w, data) {
      if (!w || w.kind !== "detail" || !data || !data.nodes) return false;
      const parts = buildDetailWorkspaceState(data);
      w.nodes = parts.nodes;
      w.edges = parts.edges;
      w.subgraphs = parts.subgraphs;
      w.deeplinkProtocols = parts.deeplinkProtocols;
      w.ganttConfig = parts.ganttConfig;
      w.kanbanConfig = parts.kanbanConfig;
      w.highlightNotes = parts.highlightNotes;
      // v0.6.3: определения аргументов схемы — как в importWorkspaceData
      // (перечитывание вкладки с диска раньше тоже теряло их)
      w.arguments = parts.arguments;
      w.nextId = 1;
      computeNextId(w);
      w.undoBuffer = [];
      w.undoIndex = -1;
      w.unsaved = false;
      w.staleFromDisk = false;
      return true;
    }

    // Read the file of a stale scheme tab and rebuild the workspace from it
    async function rebuildWorkspaceTabFromDisk(tw, reason) {
      if (!tw || tw.kind !== "detail") return false;
      const path = (window.vpWorkspacePaths || {})[tw.wsId];
      if (!path || !window.vpNative) return false;
      const r = await window.vpNative.readTextFile(path);
      if (!r.ok) return false;
      let data;
      try {
        // v0.6.0b: zip-архив сохранения
        if (r.isZip && r.encoding === "base64" && window.VPFileFormat) {
          const bundle = await window.VPFileFormat.parseBundleBase64(r.content);
          data = bundle.scheme;
          if (bundle.vectorsDb && window.VPFileFormat) {
            window.VPFileFormat.attachVectorsToWorkspace(tw, bundle.vectorsDb);
          }
        } else {
          data = JSON.parse(r.content);
        }
      } catch (e) {
        return false;
      }
      if (!data || !data.nodes || data.kind === "assembly") return false;
      // v0.6.4: имя вкладки следует за файлом на диске
      {
        const base = String(path).split(/[\\/]/).pop().replace(/\.(gmem|gmemas|json)$/i, "");
        if (base) tw.name = base;
      }
      const wasActive = state.workspaces[state.activeWsIndex] === tw;
      if (!rebuildDetailWorkspaceFromData(tw, data)) return false;
      tw.staleFromDisk = false;
      if (wasActive) {
        selectedNodes = [];
        selectedNodeRefs = [];
        selectedEdge = null;
        selectedSubgraph = null;
        renderGraph();
        renderGantt();
        updatePanel();
        updateUndoRedoButtons();
        if (state.interfaceMode === "kanban") renderKanban();
      }
      renderTabs();
      if (reason) showToast(reason, 4500);
      return true;
    }

    // Called after a frame of an assembly has been saved into its *.gmem
    // file: every open tab of that file is rebuilt from disk (clean tabs)
    // or flagged stale (tabs carrying their own unsaved edits)
    async function syncSchemeTabsWithFrameFile(framePath, frameName) {
      if (!framePath || !window.vpNative) return;
      const paths = window.vpWorkspacePaths || {};
      const norm = (p) => String(p || "").toLowerCase();
      let synced = 0;
      let conflicted = 0;
      for (let i = 0; i < state.workspaces.length; i++) {
        const tw = state.workspaces[i];
        if (!tw || tw.kind === "assembly") continue;
        if (norm(paths[tw.wsId]) !== norm(framePath)) continue;
        if (tw.unsaved) {
          // keep the user's in-progress edits, just flag the divergence
          tw.staleFromDisk = true;
          conflicted++;
          continue;
        }
        const ok = await rebuildWorkspaceTabFromDisk(tw);
        if (ok) synced++;
      }
      renderTabs();
      if (synced > 0) {
        showToast("Схема «" + frameName + "» сохранена из сборки — вкладка перестроена из файла", 4000);
      }
      if (conflicted > 0) {
        showToast("Схема «" + frameName + "» изменена в сборке, но во вкладке есть несохранённые изменения", 5000);
      }
    }

    // --- importSubgraphFromData ---
    function importSubgraphFromData(data) {
      if (!data || !data.nodes) throw new Error("Invalid format: no nodes");
      const w = ws();
      const idMap = {};
      const idxToOldId = {};
      const newNodes = [];
      const newEdges = [];

      let nextNodeNum = 1;
      data.nodes.forEach((n, i) => {
        if (!n.id) n.id = "n" + nextNodeNum;
        const idNumMatch = n.id.match(/^n(\d+)$/);
        if (idNumMatch) {
          idxToOldId[i + 1] = n.id;
          idxToOldId[parseInt(idNumMatch[1])] = n.id;
          nextNodeNum = Math.max(nextNodeNum, parseInt(idNumMatch[1]) + 1);
        } else {
          idxToOldId[i + 1] = n.id;
          nextNodeNum++;
        }
        // v0.4.2: migrate note anchors (center → top-left corner) for older files
        if (data.noteAnchor !== "corner" && n.shape === "note") {
          migrateNoteAnchors([n]);
        }
        normalizeNode(n);
        const newId = "n" + w.nextId++;
        idMap[n.id] = newId;
        n.id = newId;
        newNodes.push(n);
      });

      newNodes.forEach(n => {
        if (n.subgraphId && typeof n.subgraphId === "number") {
          const oldId = idxToOldId[n.subgraphId];
          n.subgraphId = oldId ? "sg" + n.subgraphId : null;
        }
      });

      const newSgIdMap = {};
      (data.subgraphs || []).forEach((sg, i) => {
        if (!sg.id) sg.id = "sg" + (i + 1);
        normalizeSubgraph(sg);
        if (sg.nodeIds) {
          sg.nodeIds = sg.nodeIds.map(nid => {
            if (typeof nid === "number" && idxToOldId[nid]) return idxToOldId[nid];
            return nid;
          });
        }
        const newId = "sg" + w.nextId++;
        newSgIdMap[sg.id] = newId;
        w.subgraphs.push({
          ...sg,
          id: newId,
          nodeIds: sg.nodeIds.map((o) => idMap[o]).filter(Boolean),
        });
      });

      newNodes.forEach((n) => {
        if (n.subgraphId && newSgIdMap[n.subgraphId]) {
          n.subgraphId = newSgIdMap[n.subgraphId];
        } else {
          n.subgraphId = null;
        }
      });

      let edgesData = [];
      if (data.connections && Array.isArray(data.connections)) {
        edgesData = data.connections.map((c, i) => {
          if (typeof c === "string") {
            const edge = connectionStringToEdge(c, i);
            const resolveRef = (ref) => {
              if (idxToOldId[ref]) return idxToOldId[ref];
              if (ref.startsWith && ref.startsWith("n")) return ref;
              return ref;
            };
            edge.from = resolveRef(edge.from);
            edge.to = resolveRef(edge.to);
            return edge;
          }
          return normalizeEdge({...c});
        });
      } else if (data.edges && Array.isArray(data.edges)) {
        edgesData = data.edges.map(e => normalizeEdge({...e}));
      }
      edgesData.forEach((edge) => {
        if (idMap[edge.from] && idMap[edge.to]) {
          newEdges.push({
            ...edge,
            id: "e" + w.nextId++,
            from: idMap[edge.from],
            to: idMap[edge.to],
          });
        }
      });

      w.nodes.push(...newNodes);
      w.edges.push(...newEdges);

      const topLevelNewNodes = newNodes.filter((n) => !n.subgraphId).map((n) => n.id);
      if (topLevelNewNodes.length > 0) {
        const mainSgId = "sg" + w.nextId++;
        w.subgraphs.push({
          id: mainSgId,
          name: data.name || "Импортированная область",
          nodeIds: topLevelNewNodes,
          collapsed: false,
          fill: null,
          ganttColor: null,
        });
        topLevelNewNodes.forEach((nid) => {
          const n = getNodeById(nid);
          if (n) n.subgraphId = mainSgId;
        });
      }

      const gt = w.graphTransform;
      const ga = document.getElementById("graph-area");
      if (ga) {
        const rect = ga.getBoundingClientRect();
        const cx = (rect.width / 2 - gt.x) / gt.scale;
        const cy = (rect.height / 2 - gt.y) / gt.scale;
        if (newNodes.length > 0) {
          let minX = Infinity, minY = Infinity;
          newNodes.forEach((n) => { if (n.x < minX) minX = n.x; if (n.y < minY) minY = n.y; });
          const dx = cx - minX;
          const dy = cy - minY;
          newNodes.forEach((n) => { n.x += dx; n.y += dy; });
        }
      }

      selectedNodes = newNodes.map((n) => n.id);
      selectedEdge = null;
      selectedSubgraph = null;
      updatePanel();
      markUnsaved();
      renderGraph();
      renderGantt();
      if (state.interfaceMode === "kanban") renderKanban();
    }

    // --- Drag & Drop JSON files ---
    let droppedJsonData = null;
    let droppedFileName = "";

    function setupDropZone() {
      const app = document.getElementById("app");
      app.addEventListener("dragover", (e) => {
        // Only handle file drags from outside the browser
        // Internal drags (kanban cards, tab reorder) only have "text/plain"
        // External file drags have "Files" in dataTransfer.types
        const types = Array.from(e.dataTransfer.types || []);
        if (types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      });
      app.addEventListener("drop", (e) => {
        const files = e.dataTransfer.files;
        if (files.length === 0) return; // Not a file drop (e.g., kanban card)
        e.preventDefault();
        // Electron: file drop from Explorer (attachments / notes)
        if (window.vpHandleFileDrop) {
          window.vpHandleFileDrop(e, files);
          return;
        }
        if (files.length > 0) {
          const file = files[0];
          if (file.name.endsWith(".json")) {
            const reader = new FileReader();
            reader.onload = (ev) => {
              try {
                const data = JSON.parse(ev.target.result);
                if (!data || !data.nodes) {
                  alert("Неверный формат JSON: нет nodes");
                  return;
                }
                droppedJsonData = data;
                droppedFileName = file.name.replace(".json", "");
                document.getElementById("drop-zone-modal").classList.add("active");
              } catch (err) {
                alert("Ошибка чтения JSON: " + err.message);
              }
            };
            reader.readAsText(file);
          }
        }
      });

      document.getElementById("dz-btn-open").onclick = () => {
        document.getElementById("drop-zone-modal").classList.remove("active");
        if (droppedJsonData) {
          importWorkspaceData(droppedJsonData, droppedFileName);
          droppedJsonData = null;
        }
      };
      document.getElementById("dz-btn-subgraph").onclick = () => {
        document.getElementById("drop-zone-modal").classList.remove("active");
        if (droppedJsonData) {
          try {
            importSubgraphFromData(droppedJsonData);
          } catch (err) {
            alert("Ошибка добавления: " + err.message);
          }
          droppedJsonData = null;
        }
      };
      document.getElementById("dz-btn-cancel").onclick = () => {
        document.getElementById("drop-zone-modal").classList.remove("active");
        droppedJsonData = null;
      };
    }

    // ==================== KANBAN FUNCTIONS ====================

    function getNodeKanbanColumn(node) {
      const w = ws();
      if (!w || !w.kanbanConfig || !w.kanbanConfig.columns || w.kanbanConfig.columns.length === 0) return null;
      if (node.kanbanColumn) {
        const col = w.kanbanConfig.columns.find(c => c.id === node.kanbanColumn);
        if (col) return node.kanbanColumn;
      }
      // Default by fill color matching
      if (node.fill) {
        const matchCol = w.kanbanConfig.columns.find(c => c.color === node.fill);
        if (matchCol) return matchCol.id;
      }
      // No matching column — card is unsorted
      return null;
    }

    function moveCardToColumn(nodeId, columnId) {
      const node = getNodeById(nodeId);
      if (!node) return;
      const w = ws();
      const col = w.kanbanConfig.columns.find(c => c.id === columnId);
      if (!col) return;

      node.kanbanColumn = columnId;
      syncColumnToColor(nodeId, columnId);

      // autoCompleteTodos
      if (col.autoCompleteTodos && node.todos) {
        node.todos.forEach(t => t.done = true);
      }
      markUnsaved();
      saveState();
    }

    function removeCardFromColumn(nodeId) {
      // Move card out of its column (make it unsorted)
      const node = getNodeById(nodeId);
      if (!node) return;
      node.kanbanColumn = null;
      markUnsaved();
      saveState();
    }

    function syncColumnToColor(nodeId, columnId) {
      const node = getNodeById(nodeId);
      const w = ws();
      if (!node || !w) return;
      const col = w.kanbanConfig.columns.find(c => c.id === columnId);
      if (!col) return;
      if (col.color && node.colorSync !== false) {
        node.fill = col.color;
      }
    }

    function syncColorToColumn(nodeId) {
      const node = getNodeById(nodeId);
      const w = ws();
      if (!node || !w) return;
      if (!node.fill) {
        // No color = unsorted
        node.kanbanColumn = null;
        return;
      }
      const matchCol = w.kanbanConfig.columns.find(c => c.color === node.fill);
      if (matchCol) {
        node.kanbanColumn = matchCol.id;
      } else {
        // Color doesn't match any column = unsorted
        node.kanbanColumn = null;
      }
    }

    function addKanbanColumn(name, color) {
      const w = ws();
      if (!w) return;
      const id = "col_" + Date.now().toString(36);
      w.kanbanConfig.columns.push({
        id: id,
        name: name || "Новая колонка",
        color: color || null,
        autoCompleteTodos: false,
      });
      markUnsaved();
      saveState();
      renderKanban();
      return id;
    }

    function removeKanbanColumn(columnId) {
      const w = ws();
      if (!w) return;
      // Move cards from deleted column to unsorted (null)
      w.nodes.forEach(n => {
        if (n.kanbanColumn === columnId) {
          n.kanbanColumn = null;
        }
      });
      w.kanbanConfig.columns = w.kanbanConfig.columns.filter(c => c.id !== columnId);
      markUnsaved();
      saveState();
      renderKanban();
    }

    function updateKanbanColumn(columnId, changes) {
      const w = ws();
      if (!w) return;
      const col = w.kanbanConfig.columns.find(c => c.id === columnId);
      if (!col) return;
      Object.assign(col, changes);
      // If color changed, sync all cards in this column
      if (changes.color !== undefined) {
        w.nodes.forEach(n => {
          if (getNodeKanbanColumn(n) === columnId) {
            syncColumnToColor(n.id, columnId);
          }
        });
      }
      markUnsaved();
      saveState();
      renderKanban();
    }

    // --- Kanban Rendering ---
    function renderKanban() {
      const w = ws();
      if (!w) return;
      // Save scroll positions before re-render
      const cal = document.getElementById("kanban-calendar");
      const calScroll = cal ? cal.scrollTop : 0;
      const scrollPositions = {};
      document.querySelectorAll(".kanban-cards-list").forEach(list => {
        scrollPositions[list.dataset.columnId] = list.scrollTop;
      });
      const colArea = document.getElementById("kanban-columns-area");
      const colAreaScrollLeft = colArea ? colArea.scrollLeft : 0;

      renderKanbanCalendar();
      renderKanbanColumns();

      // Restore scroll positions after re-render
      if (cal) cal.scrollTop = calScroll;
      const newColArea = document.getElementById("kanban-columns-area");
      if (newColArea) newColArea.scrollLeft = colAreaScrollLeft;
      document.querySelectorAll(".kanban-cards-list").forEach(list => {
        if (scrollPositions[list.dataset.columnId] !== undefined) {
          list.scrollTop = scrollPositions[list.dataset.columnId];
        }
      });
    }

    // Click on empty area to deselect card
    document.addEventListener("click", (e) => {
      // Close calendar settings popup if click was outside
      const calPopup = document.querySelector(".kanban-cal-settings-popup");
      if (calPopup && !calPopup.contains(e.target) && !e.target.closest("button")) {
        calPopup.remove();
      }

      if (state.interfaceMode !== "kanban") return;
      if (e.target.closest(".kanban-card") || e.target.closest(".kanban-col-settings-popup") || e.target.closest(".kanban-cal-settings-popup") || e.target.closest(".kanban-column-header")) return;
      if (kanbanSelectedNodeId) {
        kanbanSelectedNodeId = null;
        kanbanHighlightedNodes = [];
        renderKanban();
      }
    });

    // --- Kanban Calendar Settings Popup ---
    function openKanbanCalendarSettingsPopup(anchor) {
      // Remove any existing popup
      const existing = document.querySelector(".kanban-cal-settings-popup");
      if (existing) existing.remove();

      const popup = document.createElement("div");
      popup.className = "kanban-cal-settings-popup";

      const w = ws();
      if (!w) return;
      const gc = w.ganttConfig;
      const unitsMode = gc.timeMode === "units";
      const TT = window.VPI18N ? window.VPI18N.t : (s) => s;
      const weekStartValue = gc.weekStart !== undefined ? gc.weekStart : 1;
      const weekendDaysValue = gc.weekendDays || [0, 6];

      popup.innerHTML = `
        <div style="margin-bottom:8px;${unitsMode ? "display:none;" : ""}">
          <label style="font-weight:bold; color:var(--accent);">${TT("Начало недели")}</label>
          <select id="kca-week-start" style="width:100%; height:26px; background:var(--bg-input); border:1px solid var(--border-color); color:var(--text-primary); border-radius:4px; font-size:12px; outline:none; padding:2px;">
            <option value="1" ${weekStartValue === 1 ? 'selected' : ''}>${TT("Понедельник")}</option>
            <option value="0" ${weekStartValue === 0 ? 'selected' : ''}>${TT("Воскресенье")}</option>
          </select>
        </div>
        <div style="margin-bottom:12px;${unitsMode ? "display:none;" : ""}">
          <label style="font-weight:bold; color:var(--accent); margin-bottom:5px;">${TT("Выходные дни")}</label>
          <div style="display:flex; flex-direction:column; gap:6px; background:var(--bg-input); border:1px solid var(--border-color); padding:8px; border-radius:6px; max-height:160px; overflow-y:auto;">
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="1" ${weekendDaysValue.includes(1) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Пн
            </label>
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="2" ${weekendDaysValue.includes(2) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Вт
            </label>
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="3" ${weekendDaysValue.includes(3) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Ср
            </label>
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="4" ${weekendDaysValue.includes(4) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Чт
            </label>
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="5" ${weekendDaysValue.includes(5) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Пт
            </label>
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="6" ${weekendDaysValue.includes(6) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Сб
            </label>
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer; color:var(--text-primary); margin:0; font-size:12px;">
              <input type="checkbox" class="kca-weekend-cb" value="0" ${weekendDaysValue.includes(0) ? 'checked' : ''} style="width:auto; cursor:pointer;" /> Вс
            </label>
          </div>
        </div>
        ${unitsMode ? '<div style="font-size:11px;color:var(--text-muted);margin-bottom:10px;">' + TT("Режим условных единиц (у.е.): настройки календаря недоступны") + '</div>' : ""}
        <div style="display:flex; gap:6px;">
          <button class="kcs-btn-save" id="kca-save" style="flex:1;">${TT("Применить")}</button>
          <button class="kcs-btn-delete" id="kca-cancel" style="background:none; color:var(--text-secondary); border:1px solid var(--border-color); flex:1;">${TT("Отмена")}</button>
        </div>
      `;

      // Position near anchor
      const rect = anchor.getBoundingClientRect();
      popup.style.position = "fixed";
      popup.style.top = (rect.bottom + 4) + "px";
      popup.style.left = Math.max(4, rect.left - 120) + "px";
      popup.style.zIndex = "400";

      document.body.appendChild(popup);

      document.getElementById("kca-save").onclick = () => {
        const weekStartSelect = document.getElementById("kca-week-start");
        const nextWeekStart = parseInt(weekStartSelect.value, 10);

        const cbList = popup.querySelectorAll(".kca-weekend-cb");
        const nextWeekends = [];
        cbList.forEach(cb => {
          if (cb.checked) {
            nextWeekends.push(parseInt(cb.value, 10));
          }
        });

        // Update config
        gc.weekStart = nextWeekStart;
        gc.weekendDays = nextWeekends;

        markUnsaved();
        saveState();
        renderKanban();
        popup.remove();
      };

      document.getElementById("kca-cancel").onclick = () => {
        popup.remove();
      };
    }

    function renderKanbanCalendar() {
      const w = ws();
      const cal = document.getElementById("kanban-calendar");
      if (!cal || !w) return;
      cal.innerHTML = "";

      const gc = w.ganttConfig;
      const unitsMode = gc.timeMode === "units";
      let totalDays;
      let startDate = null;
      if (unitsMode) {
        // Conditional time units: scale derived from the tasks themselves
        let maxEnd = 10;
        w.nodes.forEach((n) => {
          if (n.inGantt === false) return;
          maxEnd = Math.max(maxEnd, (n.ganttStart || 0) + (n.ganttDuration || 3));
        });
        totalDays = Math.max(10, maxEnd + 5);
      } else {
        startDate = new Date(gc.startDate);
        const endDate = new Date(gc.endDate);
        totalDays = Math.max(1, Math.round((endDate - startDate) / 86400000));
      }
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      // Header with mode toggle and gear icon
      const header = document.createElement("div");
      header.className = "kanban-calendar-header";
      header.style.display = "flex";
      header.style.alignItems = "center";
      header.style.justifyContent = "space-between";
      header.style.gap = "6px";

      const titleSpan = document.createElement("span");
      titleSpan.textContent = unitsMode ? "🔢 Ось у.е." : "📅 Календарь";
      header.appendChild(titleSpan);

      const modeBtn = document.createElement("button");
      modeBtn.id = "kanban-mode-btn";
      modeBtn.classList.toggle("units", unitsMode);
      modeBtn.textContent = unitsMode ? "🔢 у.е." : "📅 Даты";
      modeBtn.title = "Переключение оси времени: календарные даты или условные единицы времени (у.е.) — для алгоритмов, где важна только последовательность и условные длительности";
      modeBtn.onclick = (e) => {
        e.stopPropagation();
        toggleGanttTimeMode();
      };
      header.appendChild(modeBtn);

      const gearBtn = document.createElement("button");
      gearBtn.innerHTML = "⚙️";
      gearBtn.title = "Настройки календаря";
      gearBtn.style.cssText = "background:none; border:none; color:var(--accent); cursor:pointer; font-size:14px; padding:2px; display:inline-flex; align-items:center; justify-content:center; transition:transform 0.15s; margin-left:auto;";
      gearBtn.onmouseover = () => gearBtn.style.transform = "rotate(30deg)";
      gearBtn.onmouseout = () => gearBtn.style.transform = "rotate(0deg)";
      gearBtn.onclick = (e) => {
        e.stopPropagation();
        openKanbanCalendarSettingsPopup(gearBtn);
      };
      header.appendChild(gearBtn);
      cal.appendChild(header);

      // Days
      // v0.6.5: учёт выключателя выходных дней (настройки схемы)
      const weekends = (gc.weekendsEnabled === false) ? [] : (gc.weekendDays || [0, 6]);
      const weekStart = gc.weekStart !== undefined ? gc.weekStart : 1;
      const ganttNodes = w.nodes.filter(n => n.inGantt !== false);
      for (let d = 0; d < totalDays; d++) {
        let isToday = false;
        let isWeekend = false;
        let isWeekStart = false;
        let isMonthStart = false;
        let dayLabel;
        if (unitsMode) {
          dayLabel = "у.е. " + d;
          // Light structure: separator every 5 units
          isWeekStart = d % 5 === 0 && d > 0;
        } else {
          const dayDate = new Date(startDate);
          dayDate.setDate(dayDate.getDate() + d);
          isToday = dayDate.getTime() === today.getTime();
          const dayId = dayDate.getDay();
          isWeekend = weekends.includes(dayId);
          isWeekStart = dayId === weekStart;
          isMonthStart = dayDate.getDate() === 1;
          dayLabel = dayDate.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" });
        }

        const dayEl = document.createElement("div");
        let dayClass = "kanban-calendar-day";
        if (isToday) dayClass += " today";
        if (isWeekend) dayClass += " weekend";
        if (isWeekStart) dayClass += " week-start";
        if (isMonthStart) dayClass += " month-start";
        dayEl.className = dayClass;
        dayEl.dataset.dayIndex = d;

        const label = document.createElement("span");
        label.className = "day-label";
        label.textContent = dayLabel;
        dayEl.appendChild(label);

        const badges = document.createElement("div");
        badges.className = "day-badges";

        ganttNodes.forEach(node => {
          if (node.ganttStart <= d && node.ganttStart + node.ganttDuration > d) {
            const badge = document.createElement("span");
            badge.className = "day-badge";
            badge.textContent = node.name;
            const col = getNodeKanbanColumn(node);
            const colObj = w.kanbanConfig.columns.find(c => c.id === col);
            badge.style.background = (colObj && colObj.color) ? colorToHex(colObj.color) : (node.fill ? colorToHex(node.fill) : "#5a6a8a");
            badge.onclick = (e) => {
              e.stopPropagation();
              kanbanSelectedNodeId = node.id;
              renderKanban();
            };
            badges.appendChild(badge);
          }
        });

        dayEl.appendChild(badges);

        // Draw selection highlight
        if (kanbanSelectedNodeId) {
          const selNode = getNodeById(kanbanSelectedNodeId);
          if (selNode && selNode.ganttStart <= d && selNode.ganttStart + selNode.ganttDuration > d) {
            const highlightColor = selNode.fill ? colorToHex(selNode.fill) : "var(--accent)";
            
            const line = document.createElement("div");
            line.className = "kanban-calendar-line";
            line.style.left = "0";
            line.style.top = "0";
            line.style.height = "100%";
            line.style.width = "6px";
            line.style.background = highlightColor;
            line.style.opacity = "1";
            
            dayEl.style.backgroundColor = `color-mix(in srgb, ${highlightColor} 15%, var(--bg-secondary))`;
            dayEl.appendChild(line);
          }
        }

        cal.appendChild(dayEl);
      }
    }

    // v0.5.11: kanban cards include EVERY task block that has to-do items,
    // even when its Gantt bar is disabled (inGantt === false). The Gantt-only
    // list is still used for the calendar part of the kanban view.
    function getKanbanCardNodes(w) {
      return (w.nodes || []).filter(n => n.inGantt !== false || (n.todos && n.todos.length > 0));
    }

    function renderKanbanColumns() {
      const w = ws();
      const area = document.getElementById("kanban-columns-area");
      if (!area || !w) return;
      area.innerHTML = "";

      const ganttNodes = getKanbanCardNodes(w);

      // --- Unsorted column (cards without matching column color) ---
      const unsortedNodes = ganttNodes.filter(n => getNodeKanbanColumn(n) === null);
      if (unsortedNodes.length > 0) {
        const unsColEl = document.createElement("div");
        unsColEl.className = "kanban-column kanban-unsorted-column";

        const unsHeader = document.createElement("div");
        unsHeader.className = "kanban-column-header";
        const unsDot = document.createElement("div");
        unsDot.className = "kanban-column-color-dot";
        unsDot.style.background = "var(--text-muted)";
        unsDot.style.border = "2px dashed var(--text-muted)";
        unsDot.style.boxSizing = "border-box";
        unsHeader.appendChild(unsDot);
        const unsName = document.createElement("span");
        unsName.className = "kanban-column-name";
        unsName.textContent = "Нерассортированные";
        unsName.style.cursor = "default";
        unsName.style.fontWeight = "bold";
        unsHeader.appendChild(unsName);
        const unsCount = document.createElement("span");
        unsCount.className = "kanban-column-count";
        unsCount.textContent = `(${unsortedNodes.length})`;
        unsHeader.appendChild(unsCount);
        unsColEl.appendChild(unsHeader);

        const unsCardsList = document.createElement("div");
        unsCardsList.className = "kanban-cards-list";
        unsCardsList.dataset.columnId = "__unsorted__";
        // No drop zone for unsorted — cards are moved OUT of it by dropping into real columns

        unsortedNodes.forEach(node => {
          const card = renderKanbanCard(node);
          unsCardsList.appendChild(card);
        });
        unsColEl.appendChild(unsCardsList);
        area.appendChild(unsColEl);
      }

      w.kanbanConfig.columns.forEach((col) => {
        const colEl = document.createElement("div");
        colEl.className = "kanban-column";

        // Drag and drop for columns — v0.5.11: reordering works ONLY from
        // the grip handle ("рельефные полосочки"); before, the whole header
        // was draggable but its grab zone was hidden under the rename input
        colEl.addEventListener("dragstart", (e) => {
          if (e.target.classList.contains("kanban-card") || e.target.closest(".kanban-card")) return;
          e.stopPropagation();
          e.dataTransfer.setData("kanban-col-id", col.id);
          e.dataTransfer.effectAllowed = "move";
          colEl.style.opacity = "0.6";
        });
        colEl.addEventListener("dragend", () => {
          colEl.style.opacity = "1";
          colEl.draggable = false;
        });
        colEl.addEventListener("dragover", (e) => {
          if (e.dataTransfer.types.includes("kanban-col-id")) {
            e.preventDefault();
            colEl.style.border = "2px dashed var(--accent)";
          }
        });
        colEl.addEventListener("dragleave", () => {
          colEl.style.border = "";
        });
        colEl.addEventListener("drop", (e) => {
          const srcId = e.dataTransfer.getData("kanban-col-id");
          if (srcId) {
            e.preventDefault();
            e.stopPropagation();
            colEl.style.border = "";
            if (srcId !== col.id) {
              const srcIdx = w.kanbanConfig.columns.findIndex(c => c.id === srcId);
              const tgtIdx = w.kanbanConfig.columns.findIndex(c => c.id === col.id);
              if (srcIdx !== -1 && tgtIdx !== -1) {
                const [movedCol] = w.kanbanConfig.columns.splice(srcIdx, 1);
                w.kanbanConfig.columns.splice(tgtIdx, 0, movedCol);
                markUnsaved();
                saveState();
                renderKanban();
              }
            }
          }
        });

        // Header
        const header = document.createElement("div");
        header.className = "kanban-column-header";

        // v0.5.11: grip handle — classic "рельефные полосочки" showing that
        // the column (этап) can be dragged to reorder
        const grip = document.createElement("div");
        grip.className = "kanban-col-grip";
        grip.title = "Потяните за полоски, чтобы передвинуть этап";
        grip.addEventListener("mousedown", () => {
          colEl.draggable = true;
          const disarm = () => {
            colEl.draggable = false;
            document.removeEventListener("mouseup", disarm);
          };
          document.addEventListener("mouseup", disarm);
        });
        header.appendChild(grip);

        const dot = document.createElement("div");
        dot.className = "kanban-column-color-dot";
        dot.style.background = col.color ? colorToHex(col.color) : "var(--text-muted)";
        header.appendChild(dot);

        const nameInput = document.createElement("input");
        nameInput.className = "kanban-column-name";
        nameInput.value = col.name;
        nameInput.onchange = () => {
          col.name = nameInput.value || col.name;
          markUnsaved();
          saveState();
          // Sync highlightNotes
          if (col.color) {
            const w = ws();
            w.highlightNotes[col.color] = col.name;
            renderHighlightManager();
            saveState();
          }
        };
        header.appendChild(nameInput);

        const count = document.createElement("span");
        count.className = "kanban-column-count";
        const colNodes = ganttNodes.filter(n => getNodeKanbanColumn(n) === col.id);
        count.textContent = `(${colNodes.length})`;
        header.appendChild(count);

        const settingsBtn = document.createElement("span");
        settingsBtn.className = "kanban-column-settings";
        settingsBtn.textContent = "⚙";
        settingsBtn.onclick = (e) => {
          e.stopPropagation();
          showKanbanColumnSettings(col, settingsBtn);
        };
        header.appendChild(settingsBtn);

        colEl.appendChild(header);

        // Cards list (drop zone)
        const cardsList = document.createElement("div");
        cardsList.className = "kanban-cards-list";
        cardsList.dataset.columnId = col.id;

        // Drop events
        cardsList.addEventListener("dragover", (e) => {
          if (e.dataTransfer.types.includes("kanban-col-id")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          cardsList.classList.add("drag-over");
        });
        cardsList.addEventListener("dragleave", (e) => {
          if (e.dataTransfer.types.includes("kanban-col-id")) return;
          cardsList.classList.remove("drag-over");
        });
        cardsList.addEventListener("drop", (e) => {
          if (e.dataTransfer.types.includes("kanban-col-id")) return;
          e.preventDefault();
          cardsList.classList.remove("drag-over");
          const nodeId = e.dataTransfer.getData("text/plain");
          if (nodeId) {
            moveCardToColumn(nodeId, col.id);
            renderKanban();
          }
        });

        // Render cards
        colNodes.forEach(node => {
          const card = renderKanbanCard(node);
          cardsList.appendChild(card);
        });

        colEl.appendChild(cardsList);
        area.appendChild(colEl);
      });

      // Add column button
      const addCol = document.createElement("div");
      addCol.className = "kanban-add-column";
      addCol.textContent = "+";
      addCol.title = "Добавить колонку";
      addCol.onclick = () => {
        const name = prompt("Название колонки:", "Новая колонка");
        if (name) {
          addKanbanColumn(name, null);
        }
      };
      area.appendChild(addCol);
    }

    function renderKanbanCard(node) {
      const w = ws();
      const card = document.createElement("div");
      card.className = "kanban-card";
      if (kanbanSelectedNodeId === node.id) card.classList.add("selected");
      if (kanbanHighlightedNodes.includes(node.id)) card.classList.add("highlighted");

      card.draggable = true;
      card.dataset.nodeId = node.id;

      card.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/plain", node.id);
        e.dataTransfer.effectAllowed = "move";
        card.style.opacity = "0.5";
      });
      card.addEventListener("dragend", () => {
        card.style.opacity = "1";
      });

      // Subgraph info
      if (node.subgraphId) {
        const sg = getSubgraphById(node.subgraphId);
        if (sg) {
          const sgEl = document.createElement("div");
          sgEl.textContent = sg.name;
          sgEl.style.cssText = "font-size: 10px; font-weight: bold; color: var(--text-secondary); margin-bottom: 2px; cursor: pointer;";
          sgEl.onclick = (e) => {
            e.stopPropagation();
            kanbanHighlightedNodes = sg.nodeIds.filter(id => {
              const nd = getNodeById(id);
              return nd && nd.inGantt !== false;
            });
            // Auto-select the first node of the subgraph if none is selected
            if (!kanbanSelectedNodeId || !kanbanHighlightedNodes.includes(kanbanSelectedNodeId)) {
              kanbanSelectedNodeId = kanbanHighlightedNodes[0] || null;
            }
            renderKanban();
          };
          card.appendChild(sgEl);
        }
      }

      // Name
      const nameEl = document.createElement("div");
      nameEl.className = "kc-name";
      nameEl.textContent = node.name;
      card.appendChild(nameEl);

      // Dates (calendar dates or conditional time units)
      const gc = w.ganttConfig;
      const unitsMode = gc.timeMode === "units";
      let datesText;
      let isOverdue = false;
      if (unitsMode) {
        datesText = `${node.ganttStart || 0} — ${(node.ganttStart || 0) + (node.ganttDuration || 3)} у.е.`;
      } else {
        const startDate = new Date(gc.startDate);
        const startDay = new Date(startDate);
        startDay.setDate(startDay.getDate() + node.ganttStart);
        const endDay = new Date(startDate);
        endDay.setDate(endDay.getDate() + node.ganttStart + node.ganttDuration - 1);
        isOverdue = isNodeOverdue(node);
        datesText = `${startDay.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" })} — ${endDay.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" })}`;
      }

      const datesEl = document.createElement("div");
      datesEl.className = "kc-dates" + (isOverdue ? " overdue" : "");
      datesEl.textContent = datesText;
      card.appendChild(datesEl);

      // Overdue tracking toggle on the card (hidden in units mode)
      if (!unitsMode) {
        const trackBtn = document.createElement("button");
        trackBtn.className = "kc-track-btn" + (node.trackOverdue ? " active" : "");
        trackBtn.textContent = "⏰";
        trackBtn.title = "Отслеживание просроченности: если дата окончания задачи прошла, на карточке появляется красный \"!\", а в схеме текст блока становится красным. В режиме условных единиц времени (у.е.) отключается.";
        trackBtn.onclick = (e) => {
          e.stopPropagation();
          node.trackOverdue = !node.trackOverdue;
          markUnsaved();
          saveState();
          renderKanban();
          renderGraph();
          renderGantt();
          updatePanel();
        };
        card.appendChild(trackBtn);
      }

      // Red "!" for overdue tasks
      if (isOverdue) {
        const overdueFlag = document.createElement("div");
        overdueFlag.className = "kc-overdue-flag";
        overdueFlag.textContent = "!";
        overdueFlag.title = "Задача просрочена: дата окончания уже прошла";
        card.appendChild(overdueFlag);
      }

      // Todos
      if (node.todos && node.todos.length > 0) {
        const todosEl = document.createElement("div");
        todosEl.className = "kc-todos";
        node.todos.forEach((t, ti) => {
          const todoItem = document.createElement("div");
          todoItem.className = "kc-todo-item" + (t.done ? " done" : "");
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = t.done;
          cb.onclick = (e) => {
            e.stopPropagation();
            t.done = cb.checked;
            markUnsaved();
            saveState();
            renderKanban();
            renderGlobalTodos();
          };
          const txt = document.createElement("span");
          txt.textContent = t.text;
          todoItem.appendChild(cb);
          todoItem.appendChild(txt);
          todosEl.appendChild(todoItem);
        });
        card.appendChild(todosEl);
      }

      // Note (expanded)
      if (node.kanbanExpanded && node.note) {
        const noteEl = document.createElement("div");
        noteEl.className = "kc-note";
        noteEl.textContent = node.note;
        card.appendChild(noteEl);
      }

      // Click to select/toggle
      card.addEventListener("click", (e) => {
        if (e.target.tagName === "INPUT") return;
        e.stopPropagation();
        if (kanbanSelectedNodeId === node.id) {
          // Toggle expanded on subsequent clicks
          node.kanbanExpanded = !node.kanbanExpanded;
        } else {
          // First click: expand immediately
          node.kanbanExpanded = true;
        }
        kanbanSelectedNodeId = node.id;

        // Highlight connected nodes
        kanbanHighlightedNodes = [];
        const w = ws();
        w.edges.forEach(edge => {
          if (edge.from === node.id) kanbanHighlightedNodes.push(edge.to);
          if (edge.to === node.id) kanbanHighlightedNodes.push(edge.from);
        });

        renderKanban();
      });

      return card;
    }

    // --- Kanban Column Settings ---
    function showKanbanColumnSettings(col, anchor) {
      // Remove any existing popup
      const existing = document.querySelector(".kanban-col-settings-popup");
      if (existing) existing.remove();

      const popup = document.createElement("div");
      popup.className = "kanban-col-settings-popup";

      popup.innerHTML = `
        <label>Цвет колонки</label>
        <select id="kcs-color">
          <option value="">— нет —</option>
          ${COLOR_NAMES.map(cn => `<option value="${cn}" ${col.color === cn ? 'selected' : ''}>${cn}</option>`).join('')}
        </select>
        <div class="kcs-toggle">
          <input type="checkbox" id="kcs-auto-todos" ${col.autoCompleteTodos ? 'checked' : ''} />
          <label for="kcs-auto-todos" style="display:inline;cursor:pointer;">Автозавершение задач</label>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="kcs-btn-save" id="kcs-save">Сохранить</button>
          <button class="kcs-btn-delete" id="kcs-delete">Удалить</button>
        </div>
      `;

      // Position near anchor
      const rect = anchor.getBoundingClientRect();
      popup.style.position = "fixed";
      popup.style.top = (rect.bottom + 4) + "px";
      popup.style.left = Math.max(4, rect.left - 100) + "px";
      popup.style.zIndex = "400";

      document.body.appendChild(popup);

      document.getElementById("kcs-save").onclick = () => {
        const newColor = document.getElementById("kcs-color").value || null;
        const newAuto = document.getElementById("kcs-auto-todos").checked;
        updateKanbanColumn(col.id, { color: newColor, autoCompleteTodos: newAuto });
        if (newColor) {
          const w = ws();
          w.highlightNotes[newColor] = col.name;
          saveState();
          renderHighlightManager();
        }
        popup.remove();
      };

      document.getElementById("kcs-delete").onclick = () => {
        // v0.5.5: in-app modal instead of the native confirm() dialog
        const colName = col.name;
        const doDelete = () => removeKanbanColumn(col.id);
        if (typeof window.vpCloseWarning === "function") {
          window
            .vpCloseWarning({
              title: "Удалить колонку?",
              text:
                'Колонка "' +
                colName +
                '" будет удалена. Карточки будут перемещены в первую колонку.',
              confirmText: "Удалить",
            })
            .then((ok) => {
              if (ok) doDelete();
            });
        } else if (confirm(`Удалить колонку "${colName}"? Карточки будут перемещены в первую колонку.`)) {
          doDelete();
        }
        popup.remove();
      };

      // Close on outside click
      setTimeout(() => {
        const closeHandler = (e) => {
          if (!popup.contains(e.target) && e.target !== anchor) {
            popup.remove();
            document.removeEventListener("mousedown", closeHandler);
          }
        };
        document.addEventListener("mousedown", closeHandler);
      }, 50);
    }

    // --- Kanban Export ---
    function _generateKanbanSVG() {
      const w = ws();
      if (!w) return "";
      const kanbanView = document.getElementById("kanban-view");
      if (!kanbanView) return "";

      const area = document.getElementById("kanban-columns-area");
      const cal = document.getElementById("kanban-calendar");

      const totalW = (cal ? cal.offsetWidth : 0) + (area ? area.scrollWidth : 800);
      const totalH = Math.max(area ? area.scrollHeight : 600, cal ? cal.scrollHeight : 600);

      let svgParts = [];
      const pStyle = getComputedStyle(document.documentElement);
      svgParts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`);
      svgParts.push(`<rect width="${totalW}" height="${totalH}" fill="${pStyle.getPropertyValue('--bg-primary').trim()}"/>`);

      const gc = w.ganttConfig;
      const ganttNodes = w.nodes.filter(n => n.inGantt !== false);
      // v0.5.11: cards in columns also include todo-only blocks (no Gantt bar)
      const kanbanNodes = getKanbanCardNodes(w);

      let xOff = 0;
      // Calendar
      svgParts.push(`<rect x="0" y="0" width="220" height="${totalH}" fill="${pStyle.getPropertyValue('--bg-secondary').trim()}" stroke="${pStyle.getPropertyValue('--border-color').trim()}" />`);
      svgParts.push(`<text x="10" y="20" fill="${pStyle.getPropertyValue('--accent').trim()}" font-size="12" font-weight="bold">📅 Календарь</text>`);

      const startDate = new Date(gc.startDate);
      const totalDays = Math.max(1, Math.round((new Date(gc.endDate) - startDate) / 86400000));
      const rowH = 32;

      for (let d = 0; d < Math.min(totalDays, 60); d++) {
        const dayDate = new Date(startDate);
        dayDate.setDate(dayDate.getDate() + d);
        const y = 30 + d * rowH;
        if (y > totalH - rowH) break;
        svgParts.push(`<text x="10" y="${y + 16}" font-size="11" fill="#aaa">${dayDate.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" })}</text>`);

        ganttNodes.forEach(node => {
          if (node.ganttStart === d) {
            const col = getNodeKanbanColumn(node);
            const colObj = w.kanbanConfig.columns.find(c => c.id === col);
            const bg = (colObj && colObj.color) ? colorToHex(colObj.color) : "#5a6a8a";
            svgParts.push(`<rect x="90" y="${y + 2}" width="120" height="18" rx="3" fill="${bg}" opacity="0.8"/>`);
            svgParts.push(`<text x="95" y="${y + 14}" font-size="9" fill="#fff">${node.name}</text>`);
          }
        });
      }

      // Columns
      xOff = 220;
      w.kanbanConfig.columns.forEach((col, ci) => {
        const colW = 300;
        svgParts.push(`<rect x="${xOff}" y="0" width="${colW}" height="${totalH}" fill="${pStyle.getPropertyValue('--bg-secondary').trim()}" stroke="${pStyle.getPropertyValue('--border-color').trim()}"/>`);
        const colColor = col.color ? colorToHex(col.color) : "#5a6a8a";
        svgParts.push(`<circle cx="${xOff + 16}" cy="16" r="7" fill="${colColor}"/>`);
        svgParts.push(`<text x="${xOff + 30}" y="20" font-size="13" font-weight="bold" fill="${pStyle.getPropertyValue('--text-primary').trim()}">${col.name}</text>`);

        const colNodes = kanbanNodes.filter(n => getNodeKanbanColumn(n) === col.id);
        let cy = 40;
        colNodes.forEach(node => {
          if (cy > totalH - 60) return;
          const nodeColor = node.fill ? colorToHex(node.fill) : "#5a6a8a";
          svgParts.push(`<rect x="${xOff + 8}" y="${cy}" width="${colW - 16}" height="60" rx="6" fill="${pStyle.getPropertyValue('--bg-primary').trim()}" stroke="${nodeColor}" stroke-width="1.5"/>`);
          svgParts.push(`<text x="${xOff + 16}" y="${cy + 16}" font-size="12" font-weight="bold" fill="${pStyle.getPropertyValue('--text-primary').trim()}">${node.name}</text>`);
          // Dates
          const startDay = new Date(startDate);
          startDay.setDate(startDay.getDate() + node.ganttStart);
          const endDay = new Date(startDate);
          endDay.setDate(endDay.getDate() + node.ganttStart + node.ganttDuration - 1);
          svgParts.push(`<text x="${xOff + 16}" y="${cy + 30}" font-size="10" fill="${pStyle.getPropertyValue('--text-secondary').trim()}">${startDay.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" })} — ${endDay.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" })}</text>`);
          // Todos count
          const doneCount = node.todos ? node.todos.filter(t => t.done).length : 0;
          const totalCount = node.todos ? node.todos.length : 0;
          if (totalCount > 0) {
            svgParts.push(`<text x="${xOff + 16}" y="${cy + 44}" font-size="10" fill="${pStyle.getPropertyValue('--text-secondary').trim()}">✓ ${doneCount}/${totalCount}</text>`);
          }
          cy += 68;
        });

        xOff += colW;
      });

      svgParts.push('</svg>');
      return { svgString: svgParts.join('\n'), width: totalW, height: totalH };
    }

    function exportKanbanSVG() {
      const kanbanView = document.getElementById("kanban-view");
      const wasHidden = !kanbanView.classList.contains("active");
      if (wasHidden) switchInterface("kanban");
      
      withLightExport(() => {
        const { svgString } = _generateKanbanSVG();
        if (!svgString) return;
        const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = ws().name + "_канбан.svg";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 100);
      });
      
      if (wasHidden) switchInterface("graph");
    }

    function exportKanbanPNG() {
      const kanbanView = document.getElementById("kanban-view");
      const wasHidden = !kanbanView.classList.contains("active");
      if (wasHidden) switchInterface("kanban");
      
      withLightExport(() => {
        const { svgString, width, height } = _generateKanbanSVG();
        if (!svgString) return;
        
        const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = function () {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          URL.revokeObjectURL(url);
          const a = document.createElement("a");
          a.download = ws().name + "_канбан.png";
          a.href = canvas.toDataURL("image/png");
          a.click();
        };
        img.src = url;
      });
      
      if (wasHidden) switchInterface("graph");
    }

    // --- Patch init to include drop zone and kanban ---
    const _originalInit = init;
    init = function() {
      _originalInit();
      setupDropZone();
      setupKanbanCalendarResizer();
      // Apply interface mode
      if (state.interfaceMode === "kanban") {
        switchInterface("kanban");
      }
    };

    // --- Kanban Calendar Resizer ---
    function setupKanbanCalendarResizer() {
      const resizer = document.getElementById("kanban-calendar-resizer");
      const cal = document.getElementById("kanban-calendar");
      if (!resizer || !cal) return;

      let isResizing = false;
      let startX = 0;
      let startWidth = 0;

      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        isResizing = true;
        startX = e.clientX;
        startWidth = cal.offsetWidth;
        resizer.classList.add("active");
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
      });

      document.addEventListener("mousemove", (e) => {
        if (!isResizing) return;
        const dx = e.clientX - startX;
        const newWidth = Math.max(140, Math.min(500, startWidth + dx));
        cal.style.width = newWidth + "px";
      });

      document.addEventListener("mouseup", () => {
        if (!isResizing) return;
        isResizing = false;
        resizer.classList.remove("active");
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      });
    }

    // --- Patch switchWorkspace to also render kanban ---
    const _originalSwitchWorkspace = switchWorkspace;
    switchWorkspace = function(idx) {
      // v0.5.16: смена воркспейса завершает подстройку параметров группы —
      // коммитим отложенный чекпойн ДО переключения активного воркспейса.
      if (window.VPParamUndo) window.VPParamUndo.flush();
      _originalSwitchWorkspace(idx);
      if (state.interfaceMode === "kanban") renderKanban();
    };

    // --- Patch saveState to include interfaceMode ---
    const _originalSaveState = saveState;
    saveState = function() {
      // Ensure interfaceMode is in state before saving
      _originalSaveState();
    };

    // --- Patch updatePropFill (color sync with kanban) ---
    // When a node's fill changes, sync its kanban column
    function patchColorSyncToKanban() {
      const originalUpdatePropGanttColor = typeof updatePropGanttColor === 'function' ? updatePropGanttColor : null;
      // We need to intercept when node.fill changes. This happens in renderHighlightColors onclick.
      // We add a MutationObserver-like approach: check in renderGraph.
    }

    // Override the highlight color rendering to add kanban sync
    const _origRenderHighlightColors = renderHighlightColors;
    renderHighlightColors = function(containerId, el, onChange) {
      _origRenderHighlightColors(containerId, el, () => {
        if (onChange) onChange();
        // Sync fill to kanban column
        if (el && el.fill) {
          syncColorToColumn(el.id);
          if (state.interfaceMode === "kanban") renderKanban();
        }
      });
    };

    // Patch renderHighlightManager to show kanban column names
    const _origRenderHighlightManager = renderHighlightManager;
    renderHighlightManager = function() {
      const container = document.getElementById("highlight-manager");
      if (!container) return;
      container.innerHTML = "";
      const w = ws();
      // v0.5.7: color notes live in the workspace (and in the scheme file)
      if (!w.highlightNotes || typeof w.highlightNotes !== "object") {
        w.highlightNotes = {};
      }
      COLOR_NAMES.forEach((colorName) => {
        const c = COLOR_MAP[colorName];
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:6px;margin:4px 0;";
        const dot = document.createElement("div");
        dot.style.cssText = `width:18px;height:18px;border-radius:50%;background:${c};flex-shrink:0;`;
        const noteInput = document.createElement("input");
        noteInput.type = "text";
        // Check if a kanban column uses this color - use its name as placeholder
        let kanbanColName = "";
        if (w && w.kanbanConfig) {
          const col = w.kanbanConfig.columns.find(col => col.color === colorName);
          if (col) kanbanColName = col.name;
        }
        noteInput.value = w.highlightNotes[colorName] || "";
        noteInput.placeholder = kanbanColName || "Примечание...";
        noteInput.style.cssText = `flex:1;background:var(--bg-input);border:1px solid var(--border-color);color:var(--text-primary);padding:2px 6px;border-radius:3px;font-size:11px;`;
        noteInput.oninput = () => {
          w.highlightNotes[colorName] = noteInput.value;
          // v0.5.7: notes belong to the document now — mark it unsaved
          markUnsaved();
        };
        const visBtn = document.createElement("button");
        visBtn.textContent = highlightVisibility[colorName] ? "👁" : "👁‍🗨";
        visBtn.style.cssText = `background:none;border:1px solid var(--border-color);color:var(--text-muted);padding:2px 6px;border-radius:3px;cursor:pointer;font-size:12px;`;
        visBtn.onclick = () => {
          highlightVisibility[colorName] = !highlightVisibility[colorName];
          visBtn.textContent = highlightVisibility[colorName] ? "👁" : "👁‍🗨";
          applyHighlightVisibility();
          saveState();
        };
        if (!highlightVisibility[colorName]) visBtn.style.opacity = "0.4";
        row.appendChild(dot);
        row.appendChild(noteInput);
        row.appendChild(visBtn);
        container.appendChild(row);
      });
    };

    // --- AI Kanban Diff Operations ---
    const _origApplyAiDiff = applyAiDiff;
    applyAiDiff = function(diffArray) {
      const w = ws();
      if (!w) return;
      if (!Array.isArray(diffArray)) {
        console.warn("applyAiDiff: expected array, got", typeof diffArray);
        return;
      }

      const autoIdMap = {};
      let autoIndex = 0;
      const resolveId = (id) => {
        if (!id) return id;
        if (id.startsWith("AUTO_N")) return autoIdMap[id] || id;
        return id;
      };

      diffArray.forEach(op => {
        if (!op || !op.op) return;

        switch (op.op) {
          case "set_kanban_column": {
            const nodeId = resolveId(op.nodeId);
            const columnId = op.columnId;
            if (nodeId && columnId) {
              moveCardToColumn(nodeId, columnId);
            }
            break;
          }
          case "add_kanban_column": {
            const colData = op.column || {};
            addKanbanColumn(colData.name || "Новая колонка", colData.color || null);
            break;
          }
          case "update_kanban_column": {
            const columnId = op.columnId;
            const changes = op.changes || {};
            if (columnId) updateKanbanColumn(columnId, changes);
            break;
          }
          case "remove_kanban_column": {
            const columnId = op.columnId;
            if (columnId) removeKanbanColumn(columnId);
            break;
          }
          default:
            // Let the original function handle all other ops
            break;
        }
      });

      // Call original for non-kanban ops
      const kanbanOps = ["set_kanban_column", "add_kanban_column", "update_kanban_column", "remove_kanban_column"];
      const nonKanbanOps = diffArray.filter(op => op && op.op && !kanbanOps.includes(op.op));
      if (nonKanbanOps.length > 0) {
        _origApplyAiDiff(nonKanbanOps);
      }

      if (state.interfaceMode === "kanban") renderKanban();
    };
    // Канбан-аддендум системного промпта перенесён в app/ai-prompt.js
    // (window.VPAIPROMPT.kanbanAddendum) и подключается в sendChatMessage.
