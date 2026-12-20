import type { AppState, ExcalidrawImperativeAPI, Offsets } from "@excalidraw/excalidraw/types";

type Side = "top" | "right" | "bottom" | "left";
type Box = { left: number; top: number; right: number; bottom: number };
/** The viewport as the canvas shows it: zoom, and the scene origin in scene units. */
type View = { scrollX: number; scrollY: number; zoom: number };
const SIDES: readonly Side[] = ["top", "right", "bottom", "left"];
/** Room left between a fitted drawing and whatever bounds it. */
export const FIT_PADDING = 20;

/** The edge `node` hugs and how far it reaches into `editor`. Reserving that keeps the two apart. */
export function hugging(editor: Box, node: Box): { side: Side; px: number } | null {
  if (node.right <= editor.left || node.left >= editor.right || node.bottom <= editor.top || node.top >= editor.bottom)
    return null;
  const reach: Record<Side, number> = {
    top: node.bottom - editor.top,
    bottom: editor.bottom - node.top,
    left: node.right - editor.left,
    right: editor.right - node.left,
  };
  let best: { side: Side; px: number } | null = null;
  for (const side of SIDES) if (reach[side] > 0 && (!best || reach[side] < best.px)) best = { side, px: reach[side] };
  return best;
}

/**
 * Canvas insets for a fit. Each side takes the editor's own UI or the surface floating over it,
 * whichever reaches further, plus padding.
 */
export function fitOffsets(
  ui: Partial<Record<Side, number>>,
  size: { width: number; height: number },
  floats: Box[] = [],
  pad = FIT_PADDING,
): Required<Offsets> {
  const out = {} as Record<Side, number>;
  for (const side of SIDES) {
    // A hidden surface measures as a zero rect, which the editor reports as an inset reaching past the canvas.
    const fromUI = ui[side] ?? 0;
    const limit = side === "left" || side === "right" ? size.width : size.height;
    out[side] = (fromUI >= limit ? 0 : fromUI) + pad;
  }
  const editor = { left: 0, top: 0, right: size.width, bottom: size.height };
  for (const node of floats) {
    const hug = hugging(editor, node);
    if (hug) out[hug.side] = Math.max(out[hug.side], hug.px + pad);
  }
  return out;
}

// Surfaces outside the editor that float over the canvas: this viewer's phone dock, and the comments
// panel, which the client mounts in a shadow root of its own.
const FLOATING = ".phone-dock, .comments";

function isVisible(el: Element) {
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}

/** How far the editor's top UI reaches down, counting what hangs below it, such as the toolbar's hint line. */
function topUI(editor: HTMLElement) {
  const top = editor.getBoundingClientRect().top;
  let bottom = top;
  for (const node of editor.querySelectorAll('[data-viewport-ui="top"]')) {
    if (!isVisible(node)) continue;
    for (const el of [node, ...node.querySelectorAll("*")])
      if (isVisible(el)) bottom = Math.max(bottom, el.getBoundingClientRect().bottom);
  }
  return bottom - top;
}

/** How far the desktop bottom footer controls (zoom, undo/redo, help) reach up into the canvas. */
function bottomUI(editor: HTMLElement) {
  const bottom = editor.getBoundingClientRect().bottom;
  let top = bottom;
  for (const node of editor.querySelectorAll(
    ".layer-ui__wrapper__footer-left, .layer-ui__wrapper__footer-right, .footer-center",
  )) {
    if (!isVisible(node)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height > 0 && rect.width > 0) top = Math.min(top, rect.top);
  }
  return bottom - top;
}

function floating(doc: Document) {
  const found = [...doc.querySelectorAll(FLOATING)];
  for (const host of doc.body.children) if (host.shadowRoot) found.push(...host.shadowRoot.querySelectorAll(FLOATING));
  return found.filter((node) => node.getClientRects().length);
}

/** What covers the canvas right now, per side: the editor's own UI plus the surfaces floating over it. */
export function visibleOffsets(api: ExcalidrawImperativeAPI, editor: HTMLElement): Required<Offsets> {
  const ui = api.getViewportOffsets({ padding: 0 });
  const { width, height } = api.getAppState();
  const base = editor.getBoundingClientRect();
  const inside = (node: Element): Box => {
    const r = node.getBoundingClientRect();
    return { left: r.left - base.left, top: r.top - base.top, right: r.right - base.left, bottom: r.bottom - base.top };
  };
  const sane = (value: number | undefined, limit: number) => (value && value > 0 && value < limit ? value : 0);
  return fitOffsets(
    {
      ...ui,
      top: Math.max(sane(ui.top, height), topUI(editor)),
      bottom: Math.max(sane(ui.bottom, height), bottomUI(editor)),
    },
    { width, height },
    floating(editor.ownerDocument).map(inside),
  );
}

/** Drawing, editing or a menu open: a fit now would pull the canvas out from under the viewer. */
function busy(s: AppState) {
  return !!(
    s.cursorButton === "down" ||
    s.editingTextElement ||
    s.newElement ||
    s.multiElement ||
    s.resizingElement ||
    s.isRotating ||
    s.croppingElementId ||
    s.editingFrame ||
    s.editingGroupId ||
    s.contextMenu ||
    s.openMenu ||
    s.openPopup ||
    s.openDialog
  );
}

/**
 * Fits the whole drawing to the visible canvas, and fits again when a panel or the window changes
 * what is visible, for as long as the viewport is still the one a fit left. Once the viewer pans,
 * zooms or jumps, the camera is theirs until the next fit.
 */
export function fitController(
  api: ExcalidrawImperativeAPI,
  offsets: () => Offsets,
  held: () => boolean,
  frame: (run: () => void) => unknown = (run) => requestAnimationFrame(run),
) {
  let fitted: View | undefined;
  let fitting = false;
  let lapse: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let queued = false;
  let stopped = false;
  const view = (): View => {
    const s = api.getAppState();
    return { scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value };
  };
  /** The same picture to within a screen pixel. */
  const stays = (a: View, b: View) =>
    Math.abs(a.zoom - b.zoom) < 1e-3 &&
    Math.abs(a.scrollX - b.scrollX) * a.zoom < 1 &&
    Math.abs(a.scrollY - b.scrollY) * a.zoom < 1;
  function fit() {
    if (stopped) return;
    const target = api.getSceneElements();
    if (!target.length) return;
    fitting = true;
    // A fit landing on the current viewport renders nothing back. Stop waiting for that.
    clearTimeout(lapse);
    lapse = setTimeout(() => (fitting = false), 1000);
    api.setViewport({ target, fit: "scale-down", animation: false, offsets: offsets() });
  }
  function refit() {
    if (!fitted) return;
    if (busy(api.getAppState()) || held()) {
      // Fitted once the viewer lets go.
      pending = true;
      return;
    }
    pending = false;
    if (queued || !stays(view(), fitted)) return;
    queued = true;
    frame(() => {
      queued = false;
      // A gesture can start between the layout notification and this frame.
      if (stopped || !fitted || !stays(view(), fitted)) return;
      pending = busy(api.getAppState()) || held();
      if (!pending) fit();
    });
  }
  const off = [
    // The editor reports a fit once rendered. That viewport is the one later changes keep visible.
    api.onChange(() => {
      if (fitting) {
        fitting = false;
        clearTimeout(lapse);
        fitted = view();
      } else if (pending) refit();
    }),
    // Sidebars such as the Library, then any resize of the canvas: the native inspector, the window, the keyboard.
    api.onStateChange(["openSidebar", "width", "height"], refit),
  ];
  return {
    fit,
    /** The comments panel released the camera. */
    released(event: Event) {
      if (!(event as CustomEvent<boolean>).detail) refit();
    },
    stop() {
      stopped = true;
      clearTimeout(lapse);
      for (const unsubscribe of off) unsubscribe();
    },
  };
}
