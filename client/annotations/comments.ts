import { randomId } from "../id";
import { createPanel, type Thread } from "./comment-panel";
import { bounds, box, targets, readReview, type Review, type Shape, type Point } from "./model";
type View = {
  scrollX: number;
  scrollY: number;
  zoom: { value: number };
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
  theme: string;
  openDialog?: unknown;
  selectedElementIds: Record<string, boolean>;
};
type Editor = {
  getAppState(): View;
  getSceneElements(): Shape[];
  onChange(fn: () => void): () => void;
  updateScene(change: { appState: Partial<View>; captureUpdate: "NEVER" }): void;
};
declare global {
  interface Window {
    reviewEditor?: Editor;
    excalidrawZHelper: { _api: Editor };
    currentReview?: () => string | null;
    submitReview?: (value: string) => boolean;
    reviewConnecting?: boolean;
    agentComments?: {
      file: string;
      readonly visible: boolean;
      toggle(): void;
      open(targetId?: string): void;
      back(): void;
      close(): void;
      stop(): void;
    };
    toggleAgentComments: (file: string, targetId?: string) => void;
  }
}
const uid = randomId;
function mount(file: string, api: Editor) {
  const key = "agentboards:review:v1:" + file;
  const current = () => window.currentReview ? window.currentReview() : localStorage.getItem(key);
  // Keep the canvas selection overlay above the interactive canvas (z: 2) and below
  // Excalidraw's floating controls (z: 4), so toolbar controls like More tools stay clickable.
  const overlayHost = document.createElement("div");
  overlayHost.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:3;overflow:hidden";
  document.body.append(overlayHost);
  const overlayRoot = overlayHost.attachShadow({ mode: "open" });
  const overlayStyle = document.createElement("style");
  overlayStyle.textContent = `
 .ab-stage,.ab-marks{position:absolute;inset:0;overflow:hidden;touch-action:none}
 .ab-marks{pointer-events:none}
 .ab-outline{position:absolute;box-sizing:border-box;border:1.5px solid #8076ed;border-radius:6px;background:#8076ed18}
 .ab-pin{position:absolute;transform:translate(-35%,-70%);border:2px solid white;border-radius:50% 50% 50% 3px;background:#6055ce;color:white;box-shadow:0 1px 6px #15112e33;height:27px;min-width:27px;cursor:pointer;pointer-events:auto;font:600 13px system-ui}
 .ab-pin::after{content:"";position:absolute;inset:-10px;border-radius:50%}
 .ab-pin:hover,.ab-pin[aria-pressed=true]{background:#4231ae;box-shadow:0 0 0 4px #978cff66}`;
  const stage = document.createElement("div"),
    marks = document.createElement("div");
  stage.className = "ab-stage";
  marks.className = "ab-marks";
  overlayRoot.append(overlayStyle, stage, marks);
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:999;overflow:hidden";
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
 .ab-note{position:absolute;left:32%;bottom:38px;transform:translateX(-50%);font:var(--ab-label, 500 14px/20px system-ui);color:var(--ab-bg,white);background:var(--ab-ink,#343149);border-radius:20px;padding:10px 16px;text-align:center;width:max-content;max-width:46%}
 .ab-note:empty{display:none}`;
  const note = document.createElement("div");
  note.className = "ab-note";
  note.role = "status";
  root.append(style, note);
  let visible = false,
    layer = true,
    composing = false,
    picking = false,
    active: string | null = null,
    changing = false;
  let selected: string[] = [],
    highlight: string[] = [],
    start: Point | null = null,
    end: Point | null = null;
  let raw: string | null = null,
    review: Review = { threads: [], labels: {} },
    error = "",
    frame = 0,
    timer = 0;
  let byId = new Map<string, Shape>(),
    names = new Map<string, string>();
  function index() {
    const scene = api.getSceneElements();
    byId = new Map(scene.map((e) => [e.id, e]));
    names = new Map(scene.filter((e) => e.containerId && e.text).map((e) => [e.containerId!, e.text!]));
  }
  function anchorName(id: string) {
    const encoded = /:anchor:[^:]+:([^:]+)$/.exec(id)?.[1];
    if (!encoded) return;
    try { return decodeURIComponent(encoded); }
    catch { return encoded; }
  }
  function label(id: string): string {
    const e = byId.get(id);
    if (!e) return "Missing · " + (Object.hasOwn(review.labels, id) ? review.labels[id] : id);
    return (names.get(id) || e.text || e.name || anchorName(id) || (e.polygon ? "Area" : e.type) + " · " + id.slice(-6))
      .replace(/\s+/g, " ")
      .slice(0, 72);
  }
  function load() {
    try {
      const next = current();
      review = readReview(next);
      raw = next;
      error = "";
    } catch {
      error = "Cannot read comments. Saving is disabled.";
    }
  }
  function notice(text: string) {
    clearTimeout(timer);
    note.textContent = text;
    timer = window.setTimeout(() => {
      note.textContent = error;
    }, 3200);
  }
  function save(threads: Thread[]) {
    const status = link();
    if (status) {
      notice(
        status === "connecting"
          ? "Still connecting. Comments can be sent once ready."
          : "Offline. Reconnect to send comments.",
      );
      return false;
    }
    try {
      if (error || current() !== raw) throw Error();
      const labels = Object.create(null);
      for (const t of threads)
        for (const id of [...t.ids, ...t.messages.flatMap((m) => m.links)])
          labels[id] = byId.has(id) ? label(id) : (review.labels[id] ?? id);
      const next = JSON.stringify({ threads, labels });
      if (window.submitReview && !window.submitReview(next)) {
        notice("Wait for comments to sync, then retry");
        return false;
      }
      if (!window.submitReview) localStorage.setItem(key, next);
      raw = next;
      review = { threads, labels };
      return true;
    } catch {
      notice(error || "Could not save. Check storage or reopen comments.");
      return false;
    }
  }
  const pins = new Map<string, HTMLButtonElement>();
  function paint() {
    const v = api.getAppState(),
      z = v.zoom.value;
    host.hidden = !!v.openDialog;
    overlayHost.hidden = !!v.openDialog;
    host.classList.toggle("dark", v.theme === "dark" || !!document.querySelector(".excalidraw.theme--dark"));
    // Keep the desktop comments drawer clear of the top toolbar and bottom footer controls.
    let panelTop = v.offsetTop + 12;
    let panelBottom = 16;
    const editor = document.querySelector("#editor .excalidraw") ?? document.querySelector(".excalidraw");
    if (editor) {
      for (const node of editor.querySelectorAll(".App-toolbar, .default-sidebar-trigger, .main-menu-trigger")) {
        if (!node.getClientRects().length || getComputedStyle(node).visibility === "hidden") continue;
        const r = node.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) panelTop = Math.max(panelTop, Math.ceil(r.bottom) + 8);
      }
      for (const node of editor.querySelectorAll(".layer-ui__wrapper__footer-right, .layer-ui__wrapper__footer-left")) {
        if (!node.getClientRects().length || getComputedStyle(node).visibility === "hidden") continue;
        const r = node.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) panelBottom = Math.max(panelBottom, Math.ceil(window.innerHeight - r.top) + 8);
      }
    }
    host.style.setProperty("--comments-top", panelTop + "px");
    host.style.setProperty("--comments-bottom", panelBottom + "px");
    // The canvas selection overlay must not intercept the app bar's Back button.
    if (window.reviewEditor) {
      stage.style.top = v.offsetTop + "px";
      marks.style.clipPath = "inset(" + v.offsetTop + "px 0 0)";
    }
    stage.style.pointerEvents = visible && layer ? "auto" : "none";
    stage.style.cursor = picking ? "copy" : "crosshair";
    const sheet = visible && panel.phone();
    note.style.bottom = (sheet ? panel.sheetHeight() + 12 : 38) + "px";
    note.style.left = sheet ? "50%" : "";
    note.style.maxWidth = sheet ? "86%" : "";
    for (const outline of marks.querySelectorAll(".ab-outline")) outline.remove();
    const shown = new Set<string>();
    if (!layer) {
      marks.replaceChildren();
      pins.clear();
      return;
    }
    const x = (n: number) => v.offsetLeft + (n + v.scrollX) * z;
    const y = (n: number) => v.offsetTop + (n + v.scrollY) * z;
    function outline(b: ReturnType<typeof box>, shape?: Shape) {
      const node = document.createElement("div");
      node.className = "ab-outline";
      node.style.cssText =
        "left:" +
        (x(b.left) - 3) +
        "px;top:" +
        (y(b.top) - 3) +
        "px;width:" +
        ((b.right - b.left) * z + 6) +
        "px;height:" +
        ((b.bottom - b.top) * z + 6) +
        "px";
      if (shape?.type === "ellipse" && !shape.angle) node.style.borderRadius = "50%";
      if (shape?.type === "rectangle" && !shape.angle && "roundness" in shape && shape.roundness)
        node.style.borderRadius = Math.min(32, Math.min(shape.width, shape.height) * 0.25) * z + 3 + "px";
      marks.prepend(node);
    }
    if (start && end) outline(box(start, end));
    const ids = highlight.length
      ? highlight
      : composing
        ? selected
        : (review.threads.find((t) => t.id === active)?.ids ?? []);
    if (visible)
      for (const id of ids) {
        const e = byId.get(id);
        if (e) outline(bounds(e), e);
      }
    const occupied = new Map<string, number>();
    review.threads.forEach((t, i) => {
      if (t.resolved || picking || changing) return;
      const e = t.ids.map((id) => byId.get(id)).find(Boolean);
      if (!e) return;
      const b = bounds(e),
        pin = pins.get(t.id) ?? document.createElement("button");
      shown.add(t.id);
      const offset = occupied.get(e.id) ?? 0;
      occupied.set(e.id, offset + 1);
      pin.className = "ab-pin";
      pin.style.left = x(b.right) + offset * 29 + "px";
      pin.style.top = y(b.top) + "px";
      if (pin.textContent !== String(i + 1)) pin.textContent = String(i + 1);
      pin.title = t.messages[0].text;
      pin.setAttribute("aria-label", `Open thread ${i + 1} on ${label(e.id)}`);
      pin.setAttribute("aria-pressed", String(active === t.id));
      pin.onclick = () => select(t.id);
      if (!pins.has(t.id)) {
        pins.set(t.id, pin);
        marks.append(pin);
      }
    });
    for (const [id, pin] of pins)
      if (!shown.has(id)) {
        pin.remove();
        pins.delete(id);
      }
  }
  function render() {
    paint();
    panel.render({
      threads: review.threads,
      active,
      visible,
      layer,
      composing,
      picking,
      changing,
      targets: selected.map((id) => ({ id, label: label(id) })),
      status: link(),
    });
  }
  // Publishing is blocked until the review gateway is connected.
  function link(): "" | "connecting" | "offline" {
    if (window.reviewConnecting) return "connecting";
    if (window.submitReview && !navigator.onLine) return "offline";
    return "";
  }
  function announce() {
    window.dispatchEvent(new CustomEvent("agent-comments-visibility", { detail: visible }));
  }
  // Keep the visible drawing in view when the panel opens. A deliberate
  // jump or pan takes precedence over restoring the old camera on close.
  type Camera = { zoom: number; x: number; y: number };
  let camera0: Camera | undefined, applied: Camera | undefined;
  let openingTarget = false;
  function setCamera(zoom: number, x: number, y: number) {
    api.updateScene({
      appState: { zoom: { value: zoom }, scrollX: x, scrollY: y },
      captureUpdate: "NEVER",
    });
    applied = { zoom, x, y };
  }
  function restore() {
    const v = api.getAppState();
    if (
      camera0 &&
      applied &&
      Math.abs(v.zoom.value - applied.zoom) < 0.001 &&
      Math.abs(v.scrollY - applied.y) < 0.01 &&
      Math.abs(v.scrollX - applied.x) < 0.01
    )
      setCamera(camera0.zoom, camera0.x, camera0.y);
    camera0 = applied = undefined;
  }
  function usable(v: View) {
    if (panel.native) return [v.width, v.height];
    if (panel.phone()) return [v.width, Math.max(80, v.height - panel.sheetHeight())];
    const panelWidth = matchMedia("(pointer:coarse) and (max-width:1100px)").matches
      ? Math.min(384, innerWidth * 0.44)
      : 392;
    return [Math.max(100, v.width - panelWidth), v.height];
  }
  function openPanel(fit = true) {
    if (visible) return;
    visible = true;
    announce();
    const { width, height, zoom, scrollX, scrollY } = api.getAppState();
    if (!width || !height) return;
    camera0 = applied = { zoom: zoom.value, x: scrollX, y: scrollY };
    if (!fit) return;
    const [w, h] = usable(api.getAppState());
    const value = panel.phone() ? zoom.value : Math.max(0.1, zoom.value * Math.min(w / width, h / height));
    setCamera(
      value,
      scrollX + w / 2 / value - width / 2 / zoom.value,
      scrollY + h / 2 / value - height / 2 / zoom.value,
    );
  }
  // Keep targets in the visible area, keeping the current zoom unless they do not fit.
  function reveal(ids: string[]) {
    // Expanding the discussion or opening a keyboard can leave only a sliver
    // of canvas. Keep the last readable camera until the sheet comes down.
    if (panel.phone() && api.getAppState().height - panel.sheetHeight() < 144) return;
    const shapes = ids.map((id) => byId.get(id)).filter((e): e is Shape => !!e);
    if (!shapes.length) return;
    const boxes = shapes.map(bounds),
      v = api.getAppState(),
      z = v.zoom.value;
    const l = Math.min(...boxes.map((b) => b.left)),
      r = Math.max(...boxes.map((b) => b.right)),
      t = Math.min(...boxes.map((b) => b.top)),
      b = Math.max(...boxes.map((b) => b.bottom));
    const [w, h] = usable(v);
    const nz = Math.max(0.1, Math.min(z, (w - 48) / Math.max(1, r - l), (h - 48) / Math.max(1, b - t)));
    const inside =
      nz === z &&
      (l + v.scrollX) * z >= 16 &&
      (r + v.scrollX) * z <= w - 16 &&
      (t + v.scrollY) * z >= 16 &&
      (b + v.scrollY) * z <= h - 16;
    if (inside) return;
    camera0 ??= { zoom: z, x: v.scrollX, y: v.scrollY };
    setCamera(nz, w / 2 / nz - (l + r) / 2, h / 2 / nz - (t + b) / 2);
  }
  // Keep routes separate from the live discussion. Back must never undo
  // a reply, restore a deleted thread or write an old scene to the engine.
  const trail: { active: string | null; composing: boolean; selected: string[] }[] = [];
  const jumps: { view: Camera; highlight: string[] }[] = [];
  function remember() {
    jumps.length = 0;
    if (visible) trail.push({ active, composing, selected: [...selected] });
  }
  function undoJump() {
    const last = jumps.pop();
    if (!last) return false;
    highlight = last.highlight;
    setCamera(last.view.zoom, last.view.x, last.view.y);
    paint();
    return true;
  }
  function previous() {
    const last = trail.pop();
    if (!last) return close();
    active = last.active && review.threads.some((t) => t.id === last.active) ? last.active : null;
    composing = last.composing;
    selected = last.selected.filter((id) => byId.has(id));
    highlight = [];
    render();
  }
  function back() {
    start = end = null;
    panel.back();
  }
  function select(id: string | null) {
    if (id === null) {
      trail.length = 0;
      jumps.length = 0;
    } else if (active !== id && !composing) remember();
    openPanel(!id || !panel.phone());
    active = id;
    selected = [];
    highlight = [];
    composing = picking = changing = false;
    render();
  }
  function close() {
    const was = visible;
    visible = false;
    trail.length = 0;
    jumps.length = 0;
    restore();
    start = end = null;
    highlight = [];
    changing = picking = false;
    clearTimeout(timer);
    note.textContent = error;
    if (panel.phone()) {
      composing = false;
      active = null;
      selected = [];
    }
    render();
    if (was) announce();
  }
  function focus(ids: string[]) {
    const shapes = ids.map((id) => byId.get(id)).filter((e): e is Shape => !!e);
    if (!shapes.length) return notice("This component is no longer on the canvas.");
    layer = true;
    const from = api.getAppState();
    jumps.push({
      view: { zoom: from.zoom.value, x: from.scrollX, y: from.scrollY },
      highlight: [...highlight],
    });
    highlight = ids;
    const boxes = shapes.map(bounds),
      v = api.getAppState();
    const l = Math.min(...boxes.map((b) => b.left)),
      r = Math.max(...boxes.map((b) => b.right)),
      t = Math.min(...boxes.map((b) => b.top)),
      b = Math.max(...boxes.map((b) => b.bottom));
    const [w, available] = usable(v);
    const z = Math.max(
      0.1,
      Math.min(2, (w - 64) / Math.max(1, r - l), (available - 64) / Math.max(1, b - t)),
    );
    setCamera(z, w / 2 / z - (l + r) / 2, available / 2 / z - (t + b) / 2);
    render();
  }
  function update(id: string, change: (t: Thread) => Thread) {
    if (!save(review.threads.map((t) => (t.id === id ? change(t) : t)).filter((t) => t.messages.length)))
      return false;
    if (!review.threads.some((t) => t.id === active)) active = null;
    render();
    return true;
  }
  const panel = createPanel(root, {
    previous,
    undoJump,
    close,
    select,
    label,
    resized() {
      if (openingTarget || !visible || !panel.phone()) return;
      const ids = composing ? selected : (review.threads.find((t) => t.id === active)?.ids ?? []);
      if (picking || changing) reveal([...byId.keys()]);
      else reveal(ids);
      paint();
    },
    focus,
    toggleLayer() {
      layer = !layer;
      changing = picking = false;
      start = end = null;
      render();
    },
    newThread() {
      remember();
      active = null;
      changing = picking = false;
      layer = true;
      composing = true;
      selected = [
        ...new Set(
          Object.keys(api.getAppState().selectedElementIds)
            .filter((id) => byId.has(id))
            .map((id) => byId.get(id)?.containerId || id),
        ),
      ];
      render();
    },
    reattach(id) {
      select(id);
      changing = true;
      layer = true;
      if (!panel.phone()) notice("Click or drag to replace targets · Esc to cancel");
      render();
    },
    cancelPick() {
      changing = picking = false;
      start = end = null;
      render();
    },
    pick() {
      picking = !picking;
      changing = false;
      layer = true;
      render();
    },
    submit(text, links) {
      const message = { id: uid(), text, links, created: Date.now() };
      if (composing && selected.length) {
        const thread = {
          id: uid(),
          ids: selected,
          resolved: false,
          created: Date.now(),
          messages: [message],
        };
        if (!save([...review.threads, thread])) return false;
        select(thread.id);
        return true;
      }
      return !!active && update(active, (t) => ({ ...t, messages: [...t.messages, message] }));
    },
    edit(id, text, links) {
      return (
        !!active &&
        update(active, (t) => ({
          ...t,
          messages: t.messages.map((m) => (m.id === id ? { ...m, text, links, edited: Date.now() } : m)),
        }))
      );
    },
    remove(id) {
      if (active)
        update(active, (t) => ({
          ...t,
          messages: t.messages.filter((m) => m.id !== id),
        }));
    },
    resolve(id) {
      if (update(id, (t) => ({ ...t, resolved: !t.resolved })) && active === id) select(null);
    },
    async copy() {
      const text = JSON.stringify(
        {
          ...review,
          labels: Object.fromEntries(Object.keys(review.labels).map((id) => [id, label(id)])),
        },
        null,
        2,
      );
      try {
        await navigator.clipboard.writeText(text);
        notice("Discussion copied");
      } catch {
        const input = document.createElement("textarea");
        input.value = text;
        root.append(input);
        input.select();
        notice(document.execCommand("copy") ? "Discussion copied" : "Clipboard unavailable");
        input.remove();
      }
    },
  });
  function point(e: MouseEvent): Point {
    const v = api.getAppState();
    return [
      (e.clientX - v.offsetLeft) / v.zoom.value - v.scrollX,
      (e.clientY - v.offsetTop) / v.zoom.value - v.scrollY,
    ];
  }
  stage.onpointerdown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    stage.setPointerCapture(e.pointerId);
    start = end = point(e);
    highlight = [];
    paint();
  };
  stage.onpointermove = (e) => {
    if (start) {
      end = point(e);
      paint();
    }
  };
  stage.onpointercancel = () => {
    start = end = null;
    paint();
  };
  stage.onpointerup = (e) => {
    if (!start) return;
    const ids = targets(api.getSceneElements(), start, point(e), api.getAppState().zoom.value);
    start = end = null;
    if (!ids.length) {
      paint();
      return notice(
        panel.phone() ? "Tap a shape or drag across several." : "Click a component or drag across several.",
      );
    }
    if (picking) {
      picking = false;
      panel.addLink(ids[0]);
      render();
      return;
    }
    if (changing && active) {
      changing = false;
      if (!update(active, (t) => ({ ...t, ids }))) render();
      return;
    }
    if (!composing) remember();
    selected = e.shiftKey && composing ? [...new Set([...selected, ...ids])] : ids;
    composing = true;
    active = null;
    render();
  };
  stage.onwheel = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const v = api.getAppState(),
      z = v.zoom.value,
      [a, b] = point(e);
    const scale = e.ctrlKey || e.metaKey ? Math.max(0.1, Math.min(8, z * Math.exp(-e.deltaY * 0.01))) : z;
    api.updateScene({
      appState:
        scale === z
          ? {
              scrollX: v.scrollX - e.deltaX / z,
              scrollY: v.scrollY - e.deltaY / z,
            }
          : {
              zoom: { value: scale },
              scrollX: (e.clientX - v.offsetLeft) / scale - a,
              scrollY: (e.clientY - v.offsetTop) / scale - b,
            },
      captureUpdate: "NEVER",
    });
  };
  const events = new AbortController();
  window.addEventListener(
    "keydown",
    (e) => {
      if (!visible || host.hidden || e.composedPath().includes(root)) return;
      // Let the editor's active menu handle navigation and Escape before the drawer.
      if (document.querySelector('[role="menu"][data-state="open"]')) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        back();
      } else if (layer && !e.metaKey && !e.ctrlKey) e.stopImmediatePropagation();
    },
    { capture: true, signal: events.signal },
  );
  function refreshReview() {
    load();
    render();
    note.textContent = error;
  }
  if (window.currentReview) window.addEventListener("review-changed", refreshReview, { signal: events.signal });
  else window.addEventListener("storage", (e) => {
    if (e.key === key || e.key === null) refreshReview();
  }, { signal: events.signal });
  const off = api.onChange(() => {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        const before = Object.keys(review.labels).map(label);
        index();
        if (Object.keys(review.labels).some((id, i) => label(id) !== before[i])) render();
        else paint();
      });
  });
  const sync = () => render();
  for (const type of ["review-connection", "online", "offline"])
    window.addEventListener(type, sync, { signal: events.signal });
  index();
  load();
  paint();
  note.textContent = error;
  function open(targetId?: string) {
    if (!targetId) {
      if (visible) close();
      else {
        openPanel();
        render();
      }
      return;
    }
    index();
    // A bound label belongs to its container shape.
    const id = byId.get(targetId)?.containerId || targetId;
    remember();
    openPanel(false);
    layer = true;
    start = end = null;
    highlight = [];
    if (!byId.has(id)) {
      notice("This component is no longer on the canvas.");
      select(null);
      return;
    }
    const thread = review.threads.find((t) => t.ids.includes(id) && !t.resolved);
    active = thread?.id ?? null;
    composing = !thread;
    selected = thread ? [] : [id];
    picking = changing = false;
    // The panel reports its new height during render. Frame the target once
    // below, after the panel has settled on its opening detent.
    openingTarget = true;
    try {
      render();
    } finally {
      openingTarget = false;
    }
    reveal(thread?.ids ?? [id]);
    paint();
  }
  return {
    file,
    get visible() {
      return visible;
    },
    toggle: () => open(),
    back,
    open,
    close() {
      if (visible) close();
    },
    stop() {
      const was = visible;
      visible = false;
      if (was) announce();
      panel.destroy();
      off();
      events.abort();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      overlayHost.remove();
      host.remove();
      delete window.agentComments;
    },
  };
}
export function ensureComments(file: string) {
  if (window.agentComments?.file !== file) {
    window.agentComments?.stop();
    window.agentComments = mount(file, window.reviewEditor ?? window.excalidrawZHelper._api);
  }
  return window.agentComments;
}
window.toggleAgentComments = (file, targetId) => {
  const comments = ensureComments(file);
  if (targetId) comments.open(targetId);
  else comments.toggle();
};
