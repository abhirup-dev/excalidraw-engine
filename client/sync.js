// Shared scene synchronization. Hosts supply an editor adapter and optional transport hooks.
import { DRAWN_TYPES } from "../src/protocol/elements.ts";

export function startSync(config) {
  const { board, allowedBoards } = config;
  const interval = 300;
  let url;
  let journalKey;
  const remote = { captureUpdate: "NEVER" };
  const supported = new Set(DRAWN_TYPES);
  const metadata = new Set(["id", "type", "version", "versionNonce", "updated", "isDeleted", "paints"]);
  // Non-optional fields shared by the Swift generic, linear, arrow, text and freedraw models.
  // Identity comes from the sidecar. Dimensions and enum fields are handled separately below.
  const requiredDefaults = {
    x: 0,
    y: 0,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    strokeWidth: 2,
    roughness: 1,
    opacity: 100,
    isDeleted: false,
  };
  const status = {
    board: board ?? null,
    connected: false,
    phase: "waiting for editor",
    rev: null,
    elements: 0,
    received: 0,
    sentBatches: 0,
    sentOps: 0,
    error: null,
    warning: null,
    pending: 0,
    conflict: null,
    recoveryError: null,
    confirmationDelayed: false,
  };
  let socket;
  let retry;
  let flushTimer;
  let unsubscribe;
  let fallbackPoll;
  let stopped = false;
  let helper;
  let baseline;
  let applying = false;
  let boardReady = false;
  let confirmationTimer;
  let subscriptionTimer;
  let journalValue;
  let journalWritable = true;
  let lastReport;
  const journal = new Map();
  const dispatched = new WeakSet();
  const conflicts = new Map();
  let knownIds = new Set();
  let localWarning;
  let remoteWarning;
  const deferred = [];
  let heldEdits = [];
  let badge;

  window.agentBoardSync?.stop();
  if (config.badge !== false && window.document?.body) {
    badge = window.document.createElement("output");
    Object.assign(badge.style, {
      position: "fixed",
      bottom: "4px",
      left: "4px",
      zIndex: "1",
      pointerEvents: "none",
      font: "11px monospace",
      background: "#222",
      color: "#fff",
      padding: "2px 5px",
      borderRadius: "3px",
      maxWidth: "45vw",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    });
    window.document.body.append(badge);
  }

  function report() {
    status.pending = journal.size;
    status.conflict = [...conflicts.values()].join("; ") || null;
    status.warning = [localWarning, remoteWarning].filter(Boolean).join("; ") || null;
    const snapshot = JSON.stringify(status);
    if (snapshot === lastReport) return;
    lastReport = snapshot;
    config.onStatus?.({ ...status });
    if (!config.onStatus) console.info("[herdr-draw]", { ...status });
    if (badge) {
      const pending = status.pending ? ` · ${status.pending} pending` : "";
      const delayed = status.confirmationDelayed ? " · waiting for board confirmation" : "";
      const details = [status.recoveryError, status.conflict, status.error, status.warning].filter(Boolean);
      badge.textContent = [`${board ?? "board"} · ${status.phase}${pending}${delayed}`, ...details].join(
        " · ",
      );
      badge.title = badge.textContent;
    }
  }

  function fail(error) {
    status.error = String(error);
    status.phase = "error";
    report();
  }

  function send(ws, msg) {
    ws.send(JSON.stringify({ kind: "board", board, msg }));
  }

  function readEditor(previous = baseline ?? new Map(), repaired = false) {
    const live = helper.getElementsIncludingDeleted().filter((el) => !el.isDeleted);
    const ignored = unsupportedTypes(live);
    localWarning = ignored.length ? `Unsupported editor types stay local: ${ignored.join(", ")}` : null;
    const active = live.filter((el) => supported.has(el.type));
    return new Map(
      active.map((original) => {
        let el = original;
        if (el.type === "image" && el.fileId) {
          const file = helper._api.getFiles?.()[el.fileId];
          if (file && !el.customData?.agentFile) {
            if (/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType))
              el = { ...el, customData: { ...el.customData, agentFile: file } };
            else localWarning = "Unsupported image format. Keep a local copy.";
          }
        }
        const saved = previous.get(el.id);
        // Repair can change a binding without changing the element's version.
        const reuse = sameVersion(saved, el) && (!repaired || sameValue(saved, el));
        return [el.id, reuse ? saved : structuredClone(el)];
      }),
    );
  }

  function sameVersion(before, after) {
    return before?.version === after?.version && before?.versionNonce === after?.versionNonce;
  }

  function changedFields(before, after) {
    return Object.fromEntries(
      Object.entries(after).filter(([key, value]) => !metadata.has(key) && !sameValue(before[key], value)),
    );
  }

  function sameValue(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => sameValue(left[key], right[key]));
  }

  function readJournal() {
    try {
      journalValue = (config.storage ?? window.localStorage).getItem(journalKey);
    } catch (error) {
      status.recoveryError = `Recovery storage unavailable: ${error}`;
      return;
    }
    if (journalValue === null) return;
    try {
      const entries = JSON.parse(journalValue);
      if (!Array.isArray(entries) || !entries.every(validJournalEntry))
        throw new Error("Invalid recovery data");
      for (const [id, edits] of entries) journal.set(id, edits);
    } catch (error) {
      journalWritable = false;
      status.recoveryError = `Recovery data could not be read: ${error}`;
      stop("blocked", "Existing recovery data was preserved");
    }
  }

  function validJournalEntry(entry) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [id, edits] = entry;
    const valid = (el) => el === null || (el?.id === id && supported.has(el.type) && !el.isDeleted);
    return (
      typeof id === "string" &&
      !!id &&
      Array.isArray(edits) &&
      edits.length > 0 &&
      edits.every(
        (edit) =>
          edit &&
          typeof edit.sent === "boolean" &&
          valid(edit.before) &&
          valid(edit.after) &&
          (edit.before || edit.after),
      )
    );
  }

  function saveJournal() {
    if (!journalWritable) return;
    try {
      const storage = config.storage ?? window.localStorage;
      if (storage.getItem(journalKey) !== (journalValue ?? null)) {
        journalWritable = false;
        status.recoveryError = "Recovery data changed in another editor. Local edits are only in memory.";
        return;
      }
      const next = journal.size ? JSON.stringify([...journal]) : null;
      if (next !== null) storage.setItem(journalKey, next);
      else storage.removeItem(journalKey);
      journalValue = next;
      status.recoveryError = null;
    } catch (error) {
      status.recoveryError = `Recovery data could not be saved. Latest edits may only be in memory: ${error}`;
    }
  }

  function editOp({ before, after }) {
    if (!before) return after ? { op: "create", element: elementFromWire(after) } : null;
    if (!after) return { op: "remove", ids: [before.id] };
    const fields = changedFields(before, after);
    // Layout is derived from text and container geometry. WebKit and the
    // headless renderer measure fonts differently, even for identical text.
    if (after.type === "text" && after.containerId && before.containerId === after.containerId)
      for (const key of ["x", "y", "width", "height"]) delete fields[key];
    return Object.keys(fields).length ? { op: "update", id: after.id, fields } : null;
  }

  function capture() {
    if (!baseline || applying) return;
    const current = readEditor();
    let changed = false;
    for (const id of new Set([...baseline.keys(), ...current.keys()])) {
      const before = baseline.get(id) ?? null;
      const after = current.get(id) ?? null;
      if (before === after || !editOp({ before, after })) continue;
      queueEdit(id, before, after);
      changed = true;
    }
    baseline = current;
    status.elements = current.size;
    if (changed) {
      saveJournal();
      refreshConfirmation();
    }
    report();
  }

  function queueEdit(id, before, after) {
    const edits = journal.get(id) ?? [];
    const edit = { before, after, sent: false };
    const previous = edits.at(-1);
    if (previous && !previous.sent) {
      edits.pop();
      edit.after = overlay(previous.after, [edit]);
      edit.before = previous.before;
    }
    if (editOp(edit)) edits.push(edit);
    if (edits.length) journal.set(id, edits);
    else {
      journal.delete(id);
      conflicts.delete(id);
    }
  }

  // Compare sent prefixes against board state. The current protocol has no per-edit acknowledgment.
  // Creation can normalize fields, so use its editor-generated ID and type. Updates must match their fields.
  function confirmedPrefix(edits, wire) {
    const matches = new Set();
    let count = 0;
    let fields = {};
    for (const [index, edit] of edits.entries()) {
      if (!edit.sent) break;
      const op = editOp(edit);
      fields = op?.op === "update" ? { ...fields, ...op.fields } : {};
      if (!matchesEdit(wire, edit.after, fields)) continue;
      const signature = JSON.stringify([edit.after?.type ?? null, fields]);
      if (matches.has(signature)) break;
      matches.add(signature);
      count = index + 1;
    }
    return count;
  }

  function matchesEdit(wire, after, fields) {
    if (!after) return !wire;
    if (wire?.type !== after.type) return false;
    // Editors and the headless renderer measure the same glyphs differently.
    // Only ignore derived metrics for an actual auto-sized text edit. A manual
    // resize, position change or differing string still needs confirmation.
    const measured =
      after.type === "text" &&
      after.autoResize === true &&
      wire.autoResize !== false &&
      ("text" in fields || "originalText" in fields);
    return Object.entries(fields).every(
      ([key, value]) => (measured && (key === "width" || key === "height")) || sameValue(wire[key], value),
    );
  }

  function overlay(wire, edits) {
    let value = wire;
    for (const edit of edits) {
      if (!edit.before || !edit.after) value = edit.after;
      else {
        value = {
          ...(value ?? edit.before),
          ...changedFields(edit.before, edit.after),
          version: Math.max(value?.version ?? 0, edit.after.version),
          versionNonce: edit.after.versionNonce,
        };
      }
    }
    return value;
  }

  function reconcile(id, wire, fullScene) {
    const edits = journal.get(id) ?? [];
    if (wire && !supported.has(wire.type)) {
      const conflict = edits.length ? `${id} has an unsupported type on the board` : null;
      return { id, edits, value: edits.at(-1)?.after ?? null, conflict };
    }
    const element = wire ? normalizeForExcalidrawZ(wire) : null;
    const remaining = edits.slice(confirmedPrefix(edits, element));
    const value = overlay(element, remaining);
    const conflict = findConflict(id, element, remaining[0], value);
    const outstanding = remaining.some(({ sent }) => sent);
    const rebased = !conflict && remaining.length && (fullScene || !outstanding);
    return { id, edits: rebased ? rebaseEdits(remaining, element, value) : remaining, value, conflict };
  }

  function rebaseEdits(edits, before, after) {
    const retryEdit = { before, after, sent: edits.some(({ sent }) => sent) };
    if (editOp(retryEdit)) return [retryEdit];
    // A scene can precede conversion of a write from the old connection. An unsent Undo
    // that already looks satisfied must still follow that write.
    const last = edits.at(-1);
    if (retryEdit.sent && !last.sent) return [last];
    return [];
  }

  function findConflict(id, wire, edit, value) {
    if (!edit || !value) return null;
    if (!wire && edit.before) return `${id} was removed on the board while edited locally`;
    if (wire && !edit.before) return `${id} is already in use on the board`;
    if (wire && value.type !== wire.type) return `${id} changed type on the board while edited locally`;
    return null;
  }

  function commitReconciled(changes) {
    let changed = false;
    for (const { id, edits, conflict } of changes) {
      if (!journal.has(id)) continue;
      if (conflict) conflicts.set(id, conflict);
      else conflicts.delete(id);
      if (edits.length) journal.set(id, edits);
      else journal.delete(id);
      changed = true;
    }
    if (changed) saveJournal();
  }

  function elementFromWire({ paints: _paints, cacheKey: _cacheKey, ...element }) {
    return element;
  }

  function pointDimensions(points) {
    if (!points.length) return { width: 0, height: 0 };
    let [minX, minY] = points[0];
    let [maxX, maxY] = points[0];
    for (const [x, y] of points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    return { width: maxX - minX, height: maxY - minY };
  }

  function normalizeForExcalidrawZ(wire) {
    const el = elementFromWire(wire);
    if (typeof el.id !== "string" || !el.id) {
      throw new Error("Invalid ExcalidrawZ element identity");
    }
    for (const [key, fallback] of Object.entries(requiredDefaults)) {
      const valid =
        typeof fallback === "number" ? Number.isFinite(el[key]) : typeof el[key] === typeof fallback;
      if (!valid) el[key] = fallback;
    }
    if (!Number.isSafeInteger(el.seed)) el.seed = 1;
    if (!Number.isSafeInteger(el.version)) el.version = 1;
    if (!Number.isSafeInteger(el.versionNonce)) el.versionNonce = 0;
    el.groupIds = Array.isArray(el.groupIds) ? el.groupIds.filter((id) => typeof id === "string") : [];
    if (!["hachure", "cross-hatch", "solid", "zigzag"].includes(el.fillStyle)) el.fillStyle = "solid";
    if (!["solid", "dashed", "dotted"].includes(el.strokeStyle)) el.strokeStyle = "solid";

    normalizeGeometry(el);
    // Older boards encoded polygons by repeating the starting point.
    if (
      el.type === "line" &&
      el.polygon === undefined &&
      el.points.length > 3 &&
      sameValue(el.points[0], el.points.at(-1)) &&
      el.backgroundColor !== "transparent"
    )
      el.polygon = true;
    if (el.strokeColor === "none") el.strokeColor = "transparent";
    if (el.type === "text") normalizeText(el);
    return el;
  }

  function normalizeGeometry(el) {
    const linear = el.type === "arrow" || el.type === "line";
    const pointBased = linear || el.type === "freedraw";
    if (pointBased) {
      el.points = Array.isArray(el.points)
        ? el.points.filter(
            (point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite),
          )
        : [];
      if (linear && el.points.length < 2)
        el.points = [
          [0, 0],
          [100, 0],
        ];
    }
    if (!Number.isFinite(el.width) || !Number.isFinite(el.height)) {
      const { width, height } = pointDimensions(pointBased ? el.points : []);
      if (!Number.isFinite(el.width)) el.width = width;
      if (!Number.isFinite(el.height)) el.height = height;
    }
  }

  function normalizeText(el) {
    if (typeof el.text !== "string") el.text = "";
    if (!Number.isFinite(el.fontSize)) el.fontSize = 20;
    if (!Number.isSafeInteger(el.fontFamily) && typeof el.fontFamily !== "string") el.fontFamily = 1;
    if (!["left", "right", "center"].includes(el.textAlign)) el.textAlign = "left";
    if (!["top", "bottom", "middle"].includes(el.verticalAlign)) el.verticalAlign = "top";
  }

  function normalizeIncoming(elements, existing) {
    const versions = new Map(existing.map((el) => [el.id, el.version]));
    return elements.map((wire) => {
      const element = normalizeForExcalidrawZ(wire);
      const version = versions.get(element.id);
      if (version > element.version) {
        console.warn("[herdr-draw] Keeping editor version", {
          id: element.id,
          editor: version,
          sidecar: element.version,
        });
        element.version = version;
      }
      return element;
    });
  }

  function unsupportedTypes(elements) {
    return [...new Set(elements.filter(({ type }) => !supported.has(type)).map(({ type }) => type))];
  }

  function warnUnsupportedIncoming(elements, fullScene = false) {
    const ignored = unsupportedTypes(elements);
    if (ignored.length) remoteWarning = `Ignored unsupported board types: ${ignored.join(", ")}`;
    else if (fullScene) remoteWarning = null;
  }

  // Map replacement retains insertion order. Restore repairs indices from the array order,
  // so put indexed live elements in wire order first and leave all other slots alone.
  function orderedForRestore(elements) {
    const indexed = (el) =>
      !el.isDeleted &&
      supported.has(el.type) &&
      typeof el.index === "string" &&
      /^[A-Za-z][A-Za-z0-9]+$/.test(el.index);
    const sorted = elements
      .filter(indexed)
      .sort((a, b) => Number(a.index > b.index) - Number(a.index < b.index));
    let cursor = 0;
    return elements.map((el) => (indexed(el) ? sorted[cursor++] : el));
  }

  let motionFrame, layer;
  function motion() {
    motionFrame = undefined;
    if (stopped || !window.agentBoardFlowPoint || !window.document?.body) return;
    const animated = helper
      .getElementsIncludingDeleted()
      .filter((el) => !el.isDeleted && el.customData?.flow === true);
    if (!animated.length || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      layer?.remove();
      layer = null;
      return;
    }
    if (!layer) {
      layer = document.createElement("div");
      Object.assign(layer.style, {
        position: "fixed",
        inset: "0",
        pointerEvents: "none",
        overflow: "hidden",
        zIndex: "1",
      });
      document.body.appendChild(layer);
    }
    const state = helper._api.getAppState(),
      zoom = state.zoom.value;
    let count = 0;
    for (const el of animated) {
      const point = window.agentBoardFlowPoint(el, Date.now());
      if (!point) continue;
      const dot = layer.children[count++] ?? layer.appendChild(document.createElement("div"));
      const left = (point[0] + state.scrollX) * zoom + state.offsetLeft - 5;
      const top = (point[1] + state.scrollY) * zoom + state.offsetTop - 5;
      Object.assign(dot.style, {
        position: "absolute",
        width: "10px",
        height: "10px",
        borderRadius: "50%",
        background: "#0ca678",
        boxShadow: "0 0 0 2px white",
        transform: "translate(" + left + "px," + top + "px)",
      });
    }
    while (layer.children.length > count) layer.lastChild.remove();
    if (count) motionFrame = window.requestAnimationFrame(motion);
  }
  let fitted = false;
  function applyRemote(elements) {
    const endSuppression = helper._beginStateChangeSuppression?.();
    applying = true;
    try {
      // The fork's replace helper repairs bindings, then calls updateScene once without recording undo.
      const files = elements.flatMap((el) => {
        const file = el.customData?.agentFile;
        if (
          el.type !== "image" ||
          el.isDeleted ||
          !file ||
          file.id !== el.fileId ||
          helper._api.getFiles?.()[file.id]?.dataURL === file.dataURL
        )
          return [];
        if (
          !/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType) ||
          !file.dataURL?.startsWith("data:" + file.mimeType + ";base64,")
        )
          return [];
        return [file];
      });
      if (files.length) helper._api.addFiles(files);
      helper.replaceAllElements(orderedForRestore(elements), remote);
      if (!motionFrame && elements.some((el) => el.customData?.flow))
        motionFrame = window.requestAnimationFrame?.(motion);
      if (!fitted && elements.some((element) => !element.isDeleted)) {
        fitted = true;
        // Wait until the host finishes applying its initial document viewport.
        window.requestAnimationFrame?.(() =>
          window.requestAnimationFrame(() => {
            if (!stopped) helper.zoomToFit?.({ animate: false, duration: 0, viewportZoomFactor: 0.76 });
          }),
        );
      }
      baseline = readEditor(baseline, true);
      return true;
    } catch (error) {
      stop("blocked", `Editor could not apply the board scene: ${error}`);
      return false;
    } finally {
      applying = false;
      endSuppression?.();
    }
  }

  function applyPatch(existing, upsert, remove) {
    if (!upsert.length && !remove.length) return true;
    const merged = new Map(existing.map((el) => [el.id, el]));
    for (const element of normalizeIncoming(upsert, existing)) merged.set(element.id, element);
    for (const id of remove) {
      const element = merged.get(id);
      if (element) merged.set(id, { ...element, isDeleted: true });
    }
    return applyRemote(withoutRemovedBindings([...merged.values()], remove));
  }

  function withoutRemovedBindings(elements, remove) {
    if (!remove.length) return elements;
    // Restore sees tombstones as existing IDs. Clear their live bindings before the merged restore.
    const removed = new Set(remove);
    return elements.map((el) => {
      if (el.isDeleted) return el;
      const next = { ...el };
      if (removed.has(el.containerId)) next.containerId = null;
      if (removed.has(el.startBinding?.elementId)) next.startBinding = null;
      if (removed.has(el.endBinding?.elementId)) next.endBinding = null;
      if (el.boundElements?.some(({ id }) => removed.has(id))) {
        next.boundElements = el.boundElements.filter(({ id }) => !removed.has(id));
      }
      return next;
    });
  }

  function applyScene(msg) {
    const existing = helper.getElementsIncludingDeleted();
    const incoming = new Map(msg.elements.map((el) => [el.id, el]));
    const knownRevision = status.rev !== null && msg.rev >= status.rev;
    const unknown = existing.filter(
      ({ id, isDeleted }) =>
        !isDeleted && !incoming.has(id) && !journal.has(id) && !(knownRevision && knownIds.has(id)),
    );
    if (unknown.length) {
      const ids = unknown
        .slice(0, 5)
        .map(({ id }) => id)
        .join(", ");
      stop("blocked", `Board "${board}" is missing ${unknown.length} live editor element(s): ${ids}`);
      return;
    }
    warnUnsupportedIncoming(msg.elements, true);
    const ids = new Set([...incoming.keys(), ...journal.keys()]);
    const changes = [...ids].map((id) => reconcile(id, incoming.get(id), true));
    const upsert = changes.flatMap(({ value }) => (value ? [value] : []));
    const rendered = new Set(upsert.map(({ id }) => id));
    // Preserve tombstones for local Undo and leave existing unsupported editor elements intact.
    const retained = existing.filter(({ id }) => !rendered.has(id));
    const removed = retained.filter(({ id }) => !incoming.has(id) || journal.has(id));
    const tombstones = new Set(removed.map(({ id }) => id));
    for (const change of changes) {
      const wire = incoming.get(change.id);
      if (wire && !change.value && supported.has(wire.type)) {
        tombstones.add(change.id);
        if (!retained.some(({ id }) => id === change.id)) retained.push(normalizeForExcalidrawZ(wire));
      }
    }
    const elements = [
      ...normalizeIncoming(upsert, existing),
      ...retained.map((el) => (tombstones.has(el.id) ? { ...el, isDeleted: true } : el)),
    ];
    if (!applyRemote(withoutRemovedBindings(elements, [...tombstones]))) return;
    commitReconciled(changes);
    knownIds = new Set(incoming.keys());
    boardReady = true;
    status.phase = "synced";
    status.error = null;
  }

  function applyAvailablePatch(msg, active) {
    const held = {
      upsert: msg.upsert.filter(({ id }) => active.has(id)),
      remove: msg.remove.filter((id) => active.has(id)),
    };
    const existing = helper.getElementsIncludingDeleted();
    const unsupported = new Set(existing.filter(({ type }) => !supported.has(type)).map(({ id }) => id));
    warnUnsupportedIncoming(msg.upsert);
    const upsert = msg.upsert.filter(({ id }) => !active.has(id));
    const remove = msg.remove.filter((id) => !active.has(id));
    const changes = [
      ...upsert.map((el) => reconcile(el.id, el, false)),
      ...remove.filter((id) => !unsupported.has(id)).map((id) => reconcile(id, null, false)),
    ];
    const ignored = new Set(upsert.filter((el) => !supported.has(el.type)).map(({ id }) => id));
    const applied = applyPatch(
      existing,
      changes.flatMap(({ value }) => (value ? [value] : [])),
      changes.filter(({ id, value }) => !value && !ignored.has(id)).map(({ id }) => id),
    );
    if (!applied) return [];
    commitReconciled(changes);
    for (const { id } of upsert) knownIds.add(id);
    for (const id of remove) knownIds.delete(id);
    status.elements = baseline.size;
    return held.upsert.length || held.remove.length ? [held] : [];
  }

  function activeEditIds(api) {
    const state = api.getAppState?.() ?? {};
    const ids = [state.newElement?.id, state.resizingElement?.id, state.editingTextElement?.id].filter(
      Boolean,
    );
    if (state.selectedElementsAreBeingDragged) {
      ids.push(...Object.keys(state.selectedElementIds ?? {}).filter((id) => state.selectedElementIds[id]));
    }
    return new Set(ids);
  }

  function drain() {
    const active = activeEditIds(helper._api);
    if (deferred[0]?.type !== "scene") {
      heldEdits = heldEdits.flatMap((patch) => applyAvailablePatch(patch, active));
    }
    while (!stopped && deferred.length) {
      const next = deferred[0];
      if (next.type === "scene" && active.size) return;
      deferred.shift();
      if (next.type === "scene") {
        heldEdits = [];
        applyScene(next);
      } else heldEdits.push(...applyAvailablePatch(next, active));
      if (stopped) return;
      status.rev = next.rev;
      status.received += 1;
      status.elements = baseline.size;
    }
    refreshConfirmation();
    report();
  }

  let cameraFrame;
  function moveCamera(shot) {
    if (
      (shot.viewer && shot.viewer !== "all" && shot.viewer !== (config.viewer ?? "mac")) ||
      !window.agentBoardCamera
    )
      return;
    const api = helper._api;
    const { width, height, scrollX, scrollY, zoom } = api.getAppState();
    const from = { zoom: zoom.value, offsetX: scrollX * zoom.value, offsetY: scrollY * zoom.value };
    const { frameShot, interpolateCamera } = window.agentBoardCamera;
    const goal = frameShot(from, width, height, shot);
    const start = performance.now();
    const duration = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : shot.duration;
    if (cameraFrame) window.cancelAnimationFrame(cameraFrame);
    const step = () => {
      if (stopped) return;
      const t = duration ? (performance.now() - start) / duration : 1;
      const cam = interpolateCamera(from, goal, t);
      api.updateScene({
        appState: {
          zoom: { value: cam.zoom },
          scrollX: cam.offsetX / cam.zoom,
          scrollY: cam.offsetY / cam.zoom,
        },
        ...remote,
      });
      cameraFrame = t < 1 ? window.requestAnimationFrame(step) : undefined;
    };
    step();
  }

  function accept(msg) {
    if (msg.type === "camera") {
      moveCamera(msg);
      return;
    }
    if (msg.type === "error") {
      status.error = String(msg.detail ?? msg.message ?? msg.error ?? "Sidecar reported an error");
      report();
      return;
    }
    if (msg.type === "status" && msg.upstream === "disconnected") {
      resetStream();
      status.phase = "offline";
      status.error = String(msg.detail ?? "Board is offline");
      report();
      return;
    }
    if (msg.type !== "scene" && msg.type !== "patch") return;
    validateRevision(msg);
    if (msg.type === "scene") {
      clearTimeout(subscriptionTimer);
      boardReady = false;
      status.phase = "subscribing";
    }
    capture();
    deferred.push(msg);
    drain();
    if (journal.size) scheduleFlush();
  }

  function validateRevision(msg) {
    if (msg.type === "scene") {
      if (!Number.isSafeInteger(msg.rev) || msg.rev < 0 || !Array.isArray(msg.elements)) {
        throw new Error("Invalid board scene");
      }
      return;
    }
    const previous = deferred.at(-1) ?? (boardReady ? status : null);
    const expected = previous ? previous.rev + 1 : "after scene";
    if (msg.rev !== expected) throw new Error(`expected revision ${expected}, got ${msg.rev}`);
    if (!Array.isArray(msg.upsert) || !Array.isArray(msg.remove)) throw new Error("Invalid board patch");
  }

  function refreshConfirmation() {
    const waiting = boardReady && [...journal.values()].some((edits) => edits.some(({ sent }) => sent));
    if (!waiting) {
      clearTimeout(confirmationTimer);
      confirmationTimer = undefined;
      status.confirmationDelayed = false;
    } else if (!status.confirmationDelayed) {
      confirmationTimer ??= setTimeout(() => {
        confirmationTimer = undefined;
        status.confirmationDelayed = true;
        report();
      }, 5000);
    }
  }

  function sendEdits() {
    const ops = [];
    const active = activeEditIds(helper._api);
    const queued = [...journal].flatMap(([id, edits]) => (conflicts.has(id) || active.has(id) ? [] : edits));
    for (const edit of queued) {
      if (dispatched.has(edit)) continue;
      const op = editOp(edit);
      if (op) {
        ops.push(op);
        edit.sent = true;
        dispatched.add(edit);
      }
    }
    if (!ops.length) return;
    // Record the attempt before sending. A close can arrive before the resulting patch.
    saveJournal();
    send(socket, { type: "ops", ops, history: "local" });
    status.sentBatches += 1;
    status.sentOps += ops.length;
    refreshConfirmation();
    report();
  }

  function flush() {
    if (stopped) return;
    try {
      capture();
      drain();
      if (!stopped && boardReady && socket?.readyState === WebSocket.OPEN) sendEdits();
    } catch (error) {
      transportError(error);
    }
  }

  function scheduleFlush() {
    flushTimer ??= setTimeout(() => {
      flushTimer = undefined;
      flush();
    }, interval);
  }

  function captureChange() {
    if (stopped || applying) return;
    try {
      // Save synchronously on change. Network batching must not delay durable recovery.
      capture();
      scheduleFlush();
    } catch (error) {
      transportError(error);
    }
  }

  function captureBeforeExit() {
    try {
      capture();
    } catch (error) {
      status.recoveryError = `Could not capture final editor changes: ${error}`;
      report();
    }
  }

  function resetStream() {
    boardReady = false;
    deferred.length = 0;
    heldEdits = [];
    clearTimeout(subscriptionTimer);
    refreshConfirmation();
  }

  function stop(phase = "stopped", error = status.error) {
    if (stopped) {
      if (phase === "stopped") badge?.remove();
      return;
    }
    captureBeforeExit();
    stopped = true;
    if (cameraFrame) window.cancelAnimationFrame(cameraFrame);
    if (motionFrame) window.cancelAnimationFrame(motionFrame);
    layer?.remove();
    unsubscribe?.();
    window.removeEventListener?.("pagehide", captureBeforeExit);
    clearInterval(fallbackPoll);
    clearTimeout(flushTimer);
    clearTimeout(retry);
    resetStream();
    socket?.close();
    if (phase === "stopped") badge?.remove();
    status.connected = false;
    status.phase = phase;
    status.error = error;
    report();
  }

  function transportError(error) {
    fail(error);
    socket?.close();
  }

  function connect() {
    status.phase = status.rev === null ? "connecting" : "reconnecting";
    report();
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      fail(error);
      retry = setTimeout(connect, 1000);
      return;
    }
    socket = ws;
    const isCurrent = () => !stopped && socket === ws;
    subscriptionTimer = setTimeout(() => {
      if (isCurrent()) transportError("No board scene received");
    }, config.authenticate || config.storage ? 90000 : 10000);
    ws.addEventListener("open", () => {
      if (!isCurrent()) return;
      status.connected = true;
      status.phase = "subscribing";
      try {
        if (config.authenticate) config.authenticate(ws);
        else send(ws, { type: "subscribe" });
        report();
      } catch (error) {
        transportError(error);
      }
    });
    ws.addEventListener("message", ({ data }) => {
      if (!isCurrent()) return;
      try {
        const frame = JSON.parse(data);
        if (frame.kind === "board" && frame.board === board) accept(frame.msg);
        else config.onControl?.(frame);
      } catch (error) {
        transportError(error);
      }
    });
    ws.addEventListener("error", () => {
      if (isCurrent()) transportError(`WebSocket error at ${url}`);
    });
    ws.addEventListener("close", ({ code }) => {
      if (!isCurrent()) return;
      if (code === 4003) return stop("blocked", "Link expired or revoked");
      socket = undefined;
      resetStream();
      status.connected = false;
      status.phase = "reconnecting";
      status.error ??= `WebSocket closed (${code})`;
      report();
      retry = setTimeout(connect, 1000);
    });
  }

  function restoreLocalEdits() {
    if (!journal.size) return;
    const existing = helper.getElementsIncludingDeleted();
    const upsert = [];
    const remove = [];
    for (const [id, edits] of journal) {
      const value = overlay(baseline.get(id) ?? null, edits);
      if (value) upsert.push(value);
      else remove.push(id);
    }
    applyPatch(existing, upsert, remove);
  }

  function waitForEditor() {
    helper = config.getEditor();
    if (!helper?._api) {
      retry = setTimeout(waitForEditor, interval);
      return;
    }
    baseline = readEditor();
    try {
      restoreLocalEdits();
    } catch (error) {
      stop("blocked", `Could not restore pending editor edits: ${error}`);
      return;
    }
    if (stopped) return;
    if (typeof helper._api.onChange === "function") unsubscribe = helper._api.onChange(captureChange);
    else fallbackPoll = setInterval(flush, interval);
    window.addEventListener?.("pagehide", captureBeforeExit);
    connect();
  }

  function start() {
    if (
      typeof board !== "string" ||
      !board ||
      !Array.isArray(allowedBoards) ||
      !allowedBoards.includes(board)
    ) {
      stop("blocked", "Set a board included in agentBoardConfig.allowedBoards");
      return;
    }
    try {
      const endpoint = new URL(config.url);
      if (endpoint.protocol !== "ws:" && endpoint.protocol !== "wss:")
        throw new Error("Expected ws: or wss:");
      url = endpoint.href;
    } catch (error) {
      stop("blocked", `Invalid agentBoardConfig.url: ${error}`);
      return;
    }
    journalKey = `herdr-draw:recovery:v1:${JSON.stringify([url, board])}`;
    readJournal();
    if (!stopped) waitForEditor();
  }

  window.agentBoardSync = {
    get status() {
      return { ...status };
    },
    stop: () => stop(),
  };
  report();
  start();
  return window.agentBoardSync;
}
