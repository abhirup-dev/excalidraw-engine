import { expect, test } from "bun:test";
import { fitController, FIT_PADDING, fitOffsets, hugging } from "../client/fit";

// A 1240×780 window: the app bar takes 64px, the canvas has the rest.
const canvas = { width: 1240, height: 716 };
// The audit's tall board: top row hidden under the toolbar and its hint, right column under the Library.
const toolbar = 61,
  hint = 97,
  library = 218;

/** Where the editor's fit lands a drawing: centred in the canvas the offsets leave free. */
function lands(
  canvas: { width: number; height: number },
  bounds: { width: number; height: number },
  offsets: { top: number; right: number; bottom: number; left: number },
) {
  const zoom = Math.min(
    1,
    (canvas.width - offsets.left - offsets.right) / bounds.width,
    (canvas.height - offsets.top - offsets.bottom) / bounds.height,
  );
  const edge = (whole: number, end: number, start: number, size: number) =>
    (whole - end + start) / 2 + (size * zoom) / 2;
  return {
    zoom,
    top: edge(canvas.height, offsets.bottom, offsets.top, -bounds.height),
    bottom: edge(canvas.height, offsets.bottom, offsets.top, bounds.height),
    right: edge(canvas.width, offsets.right, offsets.left, bounds.width),
  };
}

test("a surface is cleared by reserving the edge it hugs", () => {
  const editor = { left: 0, top: 64, right: 1240, bottom: 780 };
  // Phone dock: centred along the bottom edge.
  expect(hugging(editor, { left: 12, top: 702, right: 378, bottom: 768 })).toEqual({ side: "bottom", px: 78 });
  // Comments panel: along the right edge, overlapping top and bottom.
  expect(hugging(editor, { left: 822, top: 62, right: 1182, bottom: 748 })).toEqual({ side: "right", px: 418 });
  // Phone comments sheet: full width, rising from the bottom.
  expect(hugging(editor, { left: 0, top: 500, right: 1240, bottom: 780 })).toEqual({ side: "bottom", px: 280 });
  // Outside the canvas: the app bar, or a hidden sheet.
  expect(hugging(editor, { left: 0, top: 0, right: 1240, bottom: 64 })).toBeNull();
  expect(hugging(editor, { left: 0, top: 0, right: 0, bottom: 0 })).toBeNull();
});

test("fit keeps a tall board below the toolbar and hint, above the dock and beside the Library", () => {
  const tall = { width: 900, height: 3400 };
  // Audit F6: the top was a constant, so scene row zero landed under the toolbar and hint.
  expect(lands(canvas, tall, fitOffsets({}, canvas)).top).toBeLessThan(toolbar);
  const dock = { left: 420, top: 716 - 78, right: 820, bottom: 716 };
  const offsets = fitOffsets({ top: hint, right: library }, canvas, [dock]);
  expect(offsets).toEqual({ top: hint + FIT_PADDING, right: library + FIT_PADDING, bottom: 78 + FIT_PADDING, left: FIT_PADDING });
  const after = lands(canvas, tall, offsets);
  expect(after.top).toBeGreaterThan(hint);
  expect(after.bottom).toBeLessThan(716 - 78);
  // Audit F3: the right column ends before the Library. A wide board too.
  expect(after.right).toBeLessThan(1240 - library);
  const wide = lands(canvas, { width: 3400, height: 900 }, fitOffsets({ top: toolbar, right: library }, canvas));
  expect(wide.right).toBeLessThanOrEqual(1240 - library);
  expect(wide.top).toBeGreaterThan(toolbar);
});

test("fit ignores the inset a hidden surface reports and keeps the larger of two on one side", () => {
  // The viewer hides the editor's bottom bar on phones. Its zero rect reads as an inset past the canvas.
  const phone = { width: 390, height: 776 };
  const dock = { left: 12, top: 776 - 78, right: 378, bottom: 776 - 12 };
  expect(fitOffsets({ top: 30, bottom: 776 + 56 }, phone, [dock])).toEqual({
    top: 30 + FIT_PADDING,
    right: FIT_PADDING,
    bottom: 78 + FIT_PADDING,
    left: FIT_PADDING,
  });
  // Shown again by the full tools, the bar is reserved below the dock.
  expect(fitOffsets({ bottom: 48 }, phone, [dock]).bottom).toBe(78 + FIT_PADDING);
  expect(fitOffsets({ bottom: 48 }, phone).bottom).toBe(48 + FIT_PADDING);
  // The comments panel is wider than the Library.
  const panel = { left: 1240 - 418, top: -2, right: 1182, bottom: 684 };
  expect(fitOffsets({ right: library }, canvas, [panel]).right).toBe(418 + FIT_PADDING);
});

type Offsets = ReturnType<typeof fitOffsets>;
type State = { scrollX: number; scrollY: number; zoom: { value: number }; width: number; height: number } & Record<
  string,
  unknown
>;

/** The editor as the controller sees it: a fit lands with its next render, as the editor reports it. */
function editor() {
  const board = { width: 900, height: 3400 };
  const ui = { top: hint, right: 0 };
  const tracked = ["openSidebar", "width", "height"];
  let state: State = { scrollX: 0, scrollY: 0, zoom: { value: 1 }, ...canvas, openSidebar: null };
  let next = state;
  const change: (() => void)[] = [];
  const layout: (() => void)[] = [];
  const frames: (() => void)[] = [];
  const views: Offsets[] = [];
  const commit = () => {
    state = next;
    for (const run of change) run();
  };
  const api = {
    getSceneElements: () => [{ id: "board" }],
    getAppState: () => state,
    setViewport({ offsets }: { offsets: Offsets }) {
      views.push(offsets);
      const { width, height } = next;
      const zoom = Math.min(
        1,
        (width - offsets.left - offsets.right) / board.width,
        (height - offsets.top - offsets.bottom) / board.height,
      );
      next = {
        ...next,
        zoom: { value: zoom },
        scrollX: (width - offsets.right + offsets.left) / 2 / zoom - board.width / 2,
        scrollY: (height - offsets.bottom + offsets.top) / 2 / zoom - board.height / 2,
      };
    },
    onChange: (run: () => void) => (change.push(run), () => change.splice(change.indexOf(run), 1)),
    onStateChange: (_: string[], run: () => void) => (layout.push(run), () => layout.splice(layout.indexOf(run), 1)),
  };
  return {
    api,
    views,
    state: () => state,
    offsets: () => fitOffsets(ui, canvas),
    frame: (run: () => void) => frames.push(run),
    frames: () => frames.length,
    flush: () => frames.splice(0).forEach((run) => run()),
    render: commit,
    /** A change the editor renders: a panel, a resize, or the viewer moving the camera. */
    change(patch: Record<string, unknown>) {
      next = { ...next, ...patch };
      if (patch.openSidebar) ui.right = library;
      if (patch.openSidebar === null) ui.right = 0;
      commit();
      if (tracked.some((key) => key in patch)) for (const run of layout) run();
    },
  };
}

function follow(ed: ReturnType<typeof editor>, held = () => false) {
  const control = fitController(ed.api as never, ed.offsets, held, ed.frame);
  control.fit();
  ed.render();
  return control;
}

test("panel and window changes keep a fitted board fitted", () => {
  const ed = editor();
  // Nothing to keep visible before the first fit.
  ed.change({ openSidebar: { name: "default" } });
  ed.change({ openSidebar: null });
  expect(ed.frames()).toBe(0);
  const control = follow(ed);
  const loaded = { ...ed.state() };
  // Audit F3: the Library opens over the right of the canvas.
  ed.change({ openSidebar: { name: "default", tab: "library" } });
  expect(ed.frames()).toBe(1);
  ed.flush();
  expect(ed.views.at(-1)).toMatchObject({ top: hint + FIT_PADDING, right: library + FIT_PADDING });
  ed.render();
  // Tall board: the zoom holds, the drawing moves left to sit beside the Library.
  expect(ed.state().zoom.value).toBe(loaded.zoom.value);
  expect(ed.state().scrollX).toBeLessThan(loaded.scrollX);
  // Audit Mac 3: the native inspector shrinks the canvas. Two changes share one fit.
  ed.change({ width: 1000 });
  ed.change({ height: 600 });
  expect(ed.frames()).toBe(1);
  ed.flush();
  ed.render();
  expect(ed.state().zoom.value).toBeLessThan(loaded.zoom.value);
  // Both close again.
  ed.change({ openSidebar: null, width: 1240, height: 716 });
  ed.flush();
  ed.render();
  expect(ed.views.at(-1)).toMatchObject({ right: FIT_PADDING });
  expect(ed.state().scrollX).toBe(loaded.scrollX);
  control.stop();
});

test("the viewer's own pan, zoom or jump keeps the camera until the next fit", () => {
  const ed = editor();
  const control = follow(ed);
  const fitted = { ...ed.state() };
  ed.change({ scrollX: fitted.scrollX + 300 });
  ed.change({ openSidebar: { name: "default" } });
  ed.change({ width: 1000 });
  expect(ed.frames()).toBe(0);
  expect(ed.views).toHaveLength(1);
  // Back to the fitted picture, within a screen pixel: following resumes.
  ed.change({ ...fitted, scrollX: fitted.scrollX + 0.5 });
  ed.change({ width: 1000 });
  expect(ed.frames()).toBe(1);
  ed.flush();
  ed.render();
  ed.change({ zoom: { value: fitted.zoom.value * 2 } });
  ed.change({ openSidebar: { name: "default" } });
  expect(ed.frames()).toBe(0);
  // Fit is an explicit request. It fits what is visible and hands control back.
  ed.change({ openSidebar: null });
  control.fit();
  expect(ed.views.at(-1)).toMatchObject({ top: hint + FIT_PADDING, right: FIT_PADDING });
  ed.render();
  ed.change({ openSidebar: { name: "default" } });
  expect(ed.frames()).toBe(1);
  control.stop();
});

test("no fit pulls the canvas away while the viewer draws, edits, or the comments own the camera", () => {
  const ed = editor();
  let comments = false;
  const control = follow(ed, () => comments);
  // Drawing when the Library opens: fitted once the shape is done.
  ed.change({ newElement: { id: "shape" } });
  ed.change({ openSidebar: { name: "default" } });
  expect(ed.frames()).toBe(0);
  ed.change({ newElement: null });
  expect(ed.frames()).toBe(1);
  ed.flush();
  ed.render();
  // A menu, text editing, a held pointer and a dialog each wait their turn.
  const waits: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ contextMenu: {} }, { contextMenu: null }],
    [{ editingTextElement: {} }, { editingTextElement: null }],
    [{ cursorButton: "down" }, { cursorButton: "up" }],
    [{ openDialog: {} }, { openDialog: null }],
  ];
  for (const [busy, idle] of waits) {
    ed.change(busy);
    ed.change({ width: 1000 });
    expect(ed.frames()).toBe(0);
    ed.change(idle);
    expect(ed.frames()).toBe(1);
    ed.flush();
    ed.render();
  }
  // The web comments panel moves the camera itself. A resize under it waits for it to close.
  comments = true;
  ed.change({ width: 900 });
  expect(ed.frames()).toBe(0);
  comments = false;
  control.released({ detail: false } as unknown as Event);
  expect(ed.frames()).toBe(1);
  ed.flush();
  ed.render();
  expect(ed.views.at(-1)).toMatchObject({ top: hint + FIT_PADDING });
  // A panel that opens changes nothing.
  control.released({ detail: true } as unknown as Event);
  expect(ed.frames()).toBe(0);
  control.stop();
});

test("manual movement cancels an already queued fit", () => {
  const ed = editor();
  const control = follow(ed);
  ed.change({ width: 900 });
  ed.change({ scrollX: ed.state().scrollX + 100 });
  ed.flush();
  expect(ed.views).toHaveLength(1);
  control.stop();
});

test("desktop bottom footer controls stay clear on fit and when Library opens", () => {
  const desktop = { width: 1309, height: 990 };
  const footer = 52;
  const board = { width: 1200, height: 1000 };
  const offsets = fitOffsets({ top: hint, bottom: footer }, desktop);
  expect(offsets).toEqual({
    top: hint + FIT_PADDING,
    right: FIT_PADDING,
    bottom: footer + FIT_PADDING,
    left: FIT_PADDING,
  });
  const initial = lands(desktop, board, offsets);
  expect(initial.top).toBeGreaterThanOrEqual(hint + FIT_PADDING - 1e-6);
  expect(initial.bottom).toBeLessThanOrEqual(desktop.height - footer - FIT_PADDING + 1e-6);
  // Opening Library shifts the drawing left over the zoom/undo column while keeping it above the footer.
  const withLibrary = lands(desktop, board, fitOffsets({ top: hint, bottom: footer, right: 294 }, desktop));
  expect(withLibrary.right).toBeLessThanOrEqual(desktop.width - 294 - FIT_PADDING + 1e-6);
  expect(withLibrary.bottom).toBeLessThanOrEqual(desktop.height - footer - FIT_PADDING + 1e-6);
});

test("leaving a board cancels automatic fits", () => {
  const ed = editor();
  const control = follow(ed);
  control.stop();
  ed.change({ openSidebar: { name: "default" } });
  control.fit();
  expect(ed.frames()).toBe(0);
  expect(ed.views).toHaveLength(1);
});
