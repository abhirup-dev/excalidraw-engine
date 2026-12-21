// excalidraw-binding (client/excalidraw-binding.ts): local editor changes to ops with per-element deferral, remote
// changes applied outside undo with pending edits laid over them. Covers no echo, held remote changes during a text edit, pending edits not overwritten,
// offline edits restored into a fresh editor, local undo after a remote change.
import { afterAll, expect, test } from "bun:test";
import {
  type BindingSession,
  type EditorApi,
  type EditorAppState,
  type EditorElement,
  type EditorFile,
  ExcalidrawBinding,
  type FileTransport,
  httpFiles,
  orderedForRestore,
  withoutDeletedBindings,
} from "../client/excalidraw-binding.ts";
import type { Delta, PendingTx } from "../client/session.ts";
import { Session } from "../client/session.ts";
import { complete } from "../src/core/ingest.ts";
import type { CanonicalElement, Op } from "../src/protocol/index.ts";
import { rect, startEngine, until } from "./support/v2-engine.ts";

const engine = startEngine();
afterAll(engine.stop);

/** An in-memory editor with the public API slice: user edits bump the clock and fire onChange, like Excalidraw. */
class FakeEditor implements EditorApi {
  elements: EditorElement[] = [];
  state: EditorAppState = {};
  files: Record<string, EditorFile> = {};
  readonly updates: string[] = [];
  private readonly listeners = new Set<() => void>();
  getSceneElementsIncludingDeleted() {
    return this.elements;
  }
  getAppState() {
    return this.state;
  }
  onChange(l: () => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  updateScene(scene: { elements: readonly EditorElement[]; captureUpdate: "NEVER" }) {
    this.updates.push(scene.captureUpdate);
    this.elements = [...scene.elements];
    this.emit();
  }
  getFiles() {
    return this.files;
  }
  addFiles(files: EditorFile[]) {
    for (const f of files) this.files[f.id] = f;
    this.emit();
  }
  emit() {
    for (const l of this.listeners) l();
  }
  get(id: string) {
    return this.elements.find((e) => e.id === id);
  }
  // User actions.
  draw(el: CanonicalElement) {
    this.elements = [...this.elements, el as unknown as EditorElement];
    this.emit();
  }
  edit(id: string, fields: Record<string, unknown>) {
    this.elements = this.elements.map((e) =>
      e.id === id ? { ...e, ...fields, version: e.version + 1, versionNonce: Math.floor(Math.random() * 1e9) } : e,
    );
    this.emit();
  }
  setState(state: EditorAppState) {
    this.state = state;
    this.emit();
  }
}

/** A session stand-in: transactions stay pending until `ack`. */
class FakeSession implements BindingSession {
  pending: PendingTx[] = [];
  readonly sent: Op[][] = [];
  private n = 0;
  transact(ops: readonly Op[]) {
    const id = `t${++this.n}`;
    this.pending.push({ id, ops });
    this.sent.push([...ops]);
    return id;
  }
  ack(id: string) {
    this.pending = this.pending.filter((t) => t.id !== id);
  }
}

const delta = (rev: number, elements: CanonicalElement[]): Delta => ({
  type: "delta",
  board: "b",
  rev,
  from: rev - 1,
  tx: { id: `r${rev}`, client: "other", actor: { kind: "human" } },
  elements,
  blocks: [],
  files: {},
  comments: [],
});
const snapshot = (elements: CanonicalElement[]) => ({
  epoch: "e",
  rev: 1,
  elements,
  blocks: [],
  files: {},
  comments: [],
});
/** The engine's view of an element after a change: fields and a higher clock. */
const bumped = (el: CanonicalElement, fields: Record<string, unknown>, by = 1) =>
  ({ ...el, ...fields, version: el.version + by, versionNonce: el.versionNonce + 7 }) as CanonicalElement;

function local() {
  const editor = new FakeEditor();
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({ coalesceMs: 0, editor });
  binding.attach(session);
  return { editor, session, binding };
}

test("a snapshot fills the editor outside undo; local edits become create, set (changed fields only), delete", () => {
  const { editor, session, binding } = local();
  const box = rect("box");
  binding.handlers.onSnapshot?.(snapshot([box]), { epochChanged: false });
  expect(editor.get("box")).toMatchObject({ id: "box", x: 0 });
  expect(editor.updates).toEqual(["NEVER"]);
  expect(session.sent).toEqual([]); // applying is not editing

  editor.draw(rect("new", 30));
  editor.edit("box", { x: 50, strokeColor: "#f00" });
  editor.edit("new", { isDeleted: true });
  expect(session.sent).toEqual([
    [{ op: "create", element: rect("new", 30) }],
    [{ op: "set", id: "box", fields: { x: 50, strokeColor: "#f00" }, base: { version: 1, nonce: box.versionNonce } }],
    [{ op: "delete", ids: ["new"] }],
  ]);
});

test("a field the editor drops is sent as unset, and a pending removal is not undone by a remote patch", () => {
  const { editor, session, binding } = local();
  const r = { ...rect("r"), customData: { note: "x" } } as CanonicalElement;
  binding.handlers.onSnapshot?.(snapshot([r]), { epochChanged: false });
  const { customData: _drop, ...without } = editor.get("r") as EditorElement;
  editor.elements = [{ ...without, version: r.version + 1 } as EditorElement];
  editor.emit();
  expect(session.sent).toEqual([[expect.objectContaining({ op: "set", id: "r", fields: {}, unset: ["customData"] })]]);
  binding.handlers.onDelta?.(delta(2, [bumped(r, { x: 30 })]));
  expect(editor.get("r")).toMatchObject({ x: 30 });
  expect(editor.get("r")).not.toHaveProperty("customData");
});

test("an element mid-gesture sends nothing until the gesture ends, then one set with the final value", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([rect("r"), rect("other", 100)]), { epochChanged: false });
  editor.setState({ selectedElementsAreBeingDragged: true, selectedElementIds: { r: true } });
  for (const x of [5, 10, 15]) editor.edit("r", { x });
  editor.edit("other", { y: 9 }); // not part of the gesture: sent at once
  expect(session.sent).toEqual([[expect.objectContaining({ op: "set", id: "other", fields: { y: 9 } })]]);
  editor.setState({});
  expect(session.sent.at(-1)).toEqual([expect.objectContaining({ op: "set", id: "r", fields: { x: 15 } })]);
  expect(session.sent).toHaveLength(2);
});

test("an ack during the next pen stroke keeps the editor's live points through scene repair", () => {
  const editor = new FakeEditor();
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({
    editor, coalesceMs: 0, restore: (elements) => structuredClone(elements),
  });
  binding.attach(session);
  const stroke = (id: string) => complete({ id, type: "freedraw", x: 1, y: 2, points: [[0, 0], [3, 4]] }, 1) as CanonicalElement;
  const first = stroke("first");
  editor.draw(first);
  const pen = stroke("pen");
  editor.state = { newElement: pen };
  editor.draw(pen);
  session.ack("t1");
  binding.handlers.onAck?.({
    type: "ack", board: "b", id: "t1", rev: 1, results: [],
    elements: [bumped(first, { index: "a1" })], blocks: [],
  });
  expect(editor.get("first")?.index).toBe("a1");
  expect(editor.get("pen")).toBe(pen as unknown as EditorElement);
  // Excalidraw continues mutating the same object held by its pointer handler.
  Object.assign(pen, { points: [[0, 0], [3, 4], [7, 8]], version: 3 });
  editor.setState({});
  expect(session.sent[1]).toEqual([{ op: "create", element: expect.objectContaining({ id: "pen", points: pen.points }) }]);
});

test("a new element being drawn is created once the drawing ends", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([]), { epochChanged: false });
  const r = rect("drawn");
  editor.state = { newElement: { id: "drawn" } };
  editor.draw(r);
  editor.edit("drawn", { width: 80 });
  expect(session.sent).toEqual([]);
  editor.setState({});
  expect(session.sent).toEqual([[{ op: "create", element: expect.objectContaining({ id: "drawn", width: 80 }) }]]);
});

test("remote changes to an element being text-edited are held; others apply at once; held ones after", () => {
  const { editor, session, binding } = local();
  const t = complete({ id: "t", type: "text", x: 0, y: 0, text: "a", originalText: "a" }, 1) as CanonicalElement;
  const o = rect("o");
  binding.handlers.onSnapshot?.(snapshot([t, o]), { epochChanged: false });
  editor.setState({ editingTextElement: { id: "t" } });
  editor.edit("t", { text: "ab", originalText: "ab" });

  binding.handlers.onDelta?.(delta(2, [bumped(t, { strokeColor: "#0a0" }), bumped(o, { x: 40 })]));
  expect(editor.get("o")?.x).toBe(40);
  expect(editor.get("t")).toMatchObject({ text: "ab", strokeColor: "#1e1e1e" }); // untouched mid-edit
  expect(session.sent).toEqual([]);

  editor.setState({}); // editing ends
  expect(session.sent).toEqual([
    [expect.objectContaining({ op: "set", id: "t", fields: { text: "ab", originalText: "ab" } })],
  ]);
  expect(editor.get("t")).toMatchObject({ text: "ab", strokeColor: "#0a0" });
  expect(editor.updates.every((u) => u === "NEVER")).toBe(true);
});

test("a remote patch never overwrites a pending edit or resurrects a pending delete", () => {
  const { editor, session, binding } = local();
  const a = rect("a");
  const gone = rect("gone", 50);
  binding.handlers.onSnapshot?.(snapshot([a, gone]), { epochChanged: false });
  editor.edit("a", { x: 99 });
  editor.edit("gone", { isDeleted: true });
  binding.handlers.onDelta?.(delta(2, [bumped(a, { x: 1, strokeColor: "#00f" }), bumped(gone, { y: 7 })]));
  expect(editor.get("a")).toMatchObject({ x: 99, strokeColor: "#00f" });
  expect(editor.get("gone")?.isDeleted).toBe(true);
  expect(session.sent).toHaveLength(2); // applying the patch sent nothing

  // The acks arrive with the engine's final states: nothing changes in the editor.
  for (const tx of [...session.pending]) session.ack(tx.id);
  const before = editor.updates.length;
  binding.handlers.onAck?.({
    type: "ack",
    board: "b",
    id: "t1",
    rev: 3,
    results: [],
    elements: [bumped(a, { x: 99, strokeColor: "#00f" }, 2)],
    blocks: [],
  });
  expect(editor.get("a")).toMatchObject({ x: 99, strokeColor: "#00f" });
  expect(editor.updates.length).toBe(before);
});

test("a snapshot deletes editor elements the board lacks, but keeps pending creates", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([rect("keep"), rect("drop", 30)]), { epochChanged: false });
  editor.draw(rect("mine", 60));
  expect(session.pending).toHaveLength(1);
  binding.handlers.onSnapshot?.(snapshot([rect("keep")]), { epochChanged: false });
  expect(editor.get("drop")?.isDeleted).toBe(true);
  expect(editor.get("mine")?.isDeleted).toBe(false);
  expect(editor.get("keep")?.isDeleted).toBe(false);
});

test("pending edits from a durable outbox show in a fresh editor before any sync", () => {
  const editor = new FakeEditor();
  const session = new FakeSession();
  session.pending = [{ id: "old", ops: [{ op: "create", element: rect("offline", 10) }] }];
  const binding = new ExcalidrawBinding({ coalesceMs: 0, editor });
  binding.attach(session);
  expect(editor.get("offline")).toMatchObject({ x: 10, isDeleted: false });
  session.pending = [];
  binding.handlers.onOversize?.("old");
  expect(editor.get("offline")?.isDeleted).toBe(true);
  expect(session.sent).toEqual([]); // shown, not sent again
});

test("undoing a delete sends restore (plus any changed fields)", () => {
  const { editor, session, binding } = local();
  const a = rect("a");
  binding.handlers.onSnapshot?.(snapshot([a]), { epochChanged: false });
  editor.edit("a", { isDeleted: true });
  session.ack("t1");
  binding.handlers.onAck?.({
    type: "ack",
    board: "b",
    id: "t1",
    rev: 2,
    results: [],
    elements: [bumped(a, { isDeleted: true })],
    blocks: [],
  });
  editor.edit("a", { isDeleted: false });
  expect(session.sent.at(-1)).toEqual([{ op: "restore", ids: ["a"] }]);
});

test("bound text layout is not sent on its own; elements stay in board order; deleted bindings are cleared", () => {
  const { editor, session, binding } = local();
  const label = complete(
    { id: "l", type: "text", x: 0, y: 0, text: "hi", originalText: "hi", containerId: "c" },
    1,
  ) as CanonicalElement;
  binding.handlers.onSnapshot?.(snapshot([rect("c"), label]), { epochChanged: false });
  editor.edit("l", { width: 33, y: 4 });
  expect(session.sent).toEqual([]);

  const els = [
    { ...rect("z"), index: "a2" },
    { ...rect("y"), index: "a0", isDeleted: true },
    { ...rect("x"), index: "a1" },
  ] as unknown as EditorElement[];
  expect(orderedForRestore(els).map((e) => e.id)).toEqual(["x", "y", "z"]);
  const arrow = { ...rect("ar"), type: "arrow", startBinding: { elementId: "y" }, endBinding: null } as unknown;
  const fixed = withoutDeletedBindings([...els, arrow as EditorElement]);
  expect(fixed.find((e) => e.id === "ar")?.startBinding).toBeNull();
});

test("a local image waits for its upload before the create goes out; a remote image is downloaded", async () => {
  const uploads: string[] = [];
  const files: FileTransport = {
    upload: async (f) => {
      await Bun.sleep(10);
      uploads.push(f.id);
    },
    download: async (id, info) => ({ id, mimeType: info.mime, dataURL: "data:image/png;base64,AA==", created: 1 }),
  };
  const editor = new FakeEditor();
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({ coalesceMs: 0, editor, files });
  binding.attach(session);
  binding.handlers.onSnapshot?.(snapshot([]), { epochChanged: false });
  editor.files.f1 = { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AA==", created: 1 };
  editor.draw(complete({ id: "img", type: "image", x: 0, y: 0, width: 10, height: 10, fileId: "f1" }, 1));
  editor.edit("img", { x: 5 }); // queued behind the upload, in order
  expect(session.sent).toEqual([]);
  await until(() => session.sent.length === 2, "sent after upload");
  expect(uploads).toEqual(["f1"]);
  expect(session.sent.map((ops) => ops[0]?.op)).toEqual(["create", "set"]);

  const remote = complete({ id: "rimg", type: "image", x: 0, y: 0, width: 10, height: 10, fileId: "f2" }, 1);
  binding.handlers.onDelta?.({ ...delta(2, [remote]), files: { f2: { hash: "h", mime: "image/png", size: 1 } } });
  await until(() => editor.files.f2, "downloaded");
});

test("httpFiles derives the engine's file routes from the session URL", async () => {
  const calls: string[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response(new Uint8Array([1, 2]), { status: 200 });
  }) as typeof fetch;
  const t = httpFiles("wss://host.example:3077/v2", "my board", fake);
  await t.upload({ id: "f", mimeType: "image/png", dataURL: "data:image/png;base64,AQI=", created: 1 });
  const file = await t.download("f", { hash: "h", mime: "image/png", size: 2 });
  expect(calls).toEqual([
    "POST https://host.example:3077/b/my%20board/files",
    "GET https://host.example:3077/b/my%20board/files/f?v=h",
  ]);
  expect(file?.dataURL).toBe("data:image/png;base64,AQI=");
});

// ---- Two editors on one board through the engine. ----

function client(board: string) {
  const editor = new FakeEditor();
  const binding = new ExcalidrawBinding({ editor });
  const sent: Op[][] = [];
  const session = new Session({
    create: true,
    url: engine.url,
    board,
    client: { id: `c-${crypto.randomUUID()}`, kind: "web" },
    backoff: { initialMs: 20, jitter: 0 },
    ...binding.handlers,
  });
  binding.attach({
    transact: (ops) => {
      sent.push([...ops]);
      return session.transact(ops);
    },
    get pending() {
      return session.pending;
    },
  });
  session.start();
  return { editor, binding, session, sent, live: () => until(() => session.status.state === "live", "live") };
}

test("two editors: creates, edits and deletes reach the other side outside undo, with no echo", async () => {
  const a = client("bind-two");
  const b = client("bind-two");
  await a.live();
  await b.live();
  a.editor.draw(rect("box"));
  await until(() => b.editor.get("box"), "b has box");
  a.editor.edit("box", { x: 70 });
  await until(() => b.editor.get("box")?.x === 70, "b sees x");
  b.editor.edit("box", { strokeColor: "#c00" });
  await until(() => a.editor.get("box")?.strokeColor === "#c00", "a sees colour");
  a.editor.edit("box", { isDeleted: true });
  await until(() => b.editor.get("box")?.isDeleted, "b sees delete");
  await a.live();
  await b.live();
  expect(a.sent.map((ops) => ops.map((o) => o.op))).toEqual([["create"], ["set"], ["delete"]]);
  expect(b.sent.map((ops) => ops.map((o) => o.op))).toEqual([["set"]]); // b's only edit: no echoes
  expect([...a.editor.updates, ...b.editor.updates].every((u) => u === "NEVER")).toBe(true);
  expect(a.editor.get("box")).toMatchObject({ x: 70, strokeColor: "#c00", isDeleted: true });
  a.session.stop();
  b.session.stop();
});

test("two editors: a local undo after a remote change sends only the undone field", async () => {
  const a = client("bind-undo");
  const b = client("bind-undo");
  await a.live();
  await b.live();
  a.editor.draw(rect("u"));
  await until(() => b.editor.get("u"), "b has u");
  a.editor.edit("u", { x: 10 });
  await until(() => b.editor.get("u")?.x === 10, "b sees x");
  b.editor.edit("u", { strokeColor: "#00c" });
  await until(() => a.editor.get("u")?.strokeColor === "#00c", "a sees colour");
  // The editor's undo restores a's previous x (its undo stack never held b's colour change).
  a.editor.edit("u", { x: 0 });
  await until(() => b.editor.get("u")?.x === 0, "b sees undo");
  expect(a.sent.at(-1)).toEqual([expect.objectContaining({ op: "set", id: "u", fields: { x: 0 } })]);
  expect(b.editor.get("u")?.strokeColor).toBe("#00c");
  a.session.stop();
  b.session.stop();
});

// eng-2xt.3.33: an edit the engine rejects, or that could not be sent, never stays on screen as if it were saved.
const nack = (id: string) =>
  ({ type: "nack", board: "b", id, code: "invalid", message: "rejected", retryable: false }) as const;

test("a nacked transaction reverts its elements to the engine's state; a rejected create disappears", () => {
  const { editor, session, binding } = local();
  const box = rect("box");
  binding.handlers.onSnapshot?.(snapshot([box]), { epochChanged: false });
  editor.edit("box", { x: 50 });
  editor.draw(rect("bad", 30));
  expect(session.pending.map((t) => t.id)).toEqual(["t1", "t2"]);
  // The session drops a non-retryable nack's transaction before telling the binding.
  for (const id of ["t1", "t2"]) {
    session.ack(id);
    binding.handlers.onNack?.(nack(id));
  }
  expect(editor.get("box")).toMatchObject({ x: 0, isDeleted: false });
  expect(editor.get("bad")?.isDeleted).toBe(true);
  expect(session.sent).toHaveLength(2); // reverting is not editing
});

test("a nack keeps the element's other pending edits", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([rect("box")]), { epochChanged: false });
  editor.edit("box", { x: 50 });
  editor.edit("box", { strokeColor: "#f00" });
  session.ack("t1");
  binding.handlers.onNack?.(nack("t1"));
  expect(editor.get("box")).toMatchObject({ x: 0, strokeColor: "#f00" });
});

test("an edit the session cannot queue (full outbox) is reverted and reported", () => {
  const editor = new FakeEditor();
  const errors: unknown[] = [];
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({ coalesceMs: 0, editor, onError: (e) => errors.push(e) });
  binding.attach(session);
  binding.handlers.onSnapshot?.(snapshot([rect("box")]), { epochChanged: false });
  session.transact = () => {
    throw new Error("Outbox full: 5000 ops");
  };
  editor.edit("box", { x: 50 });
  editor.draw(rect("new", 30));
  expect(editor.get("box")).toMatchObject({ x: 0 });
  expect(editor.get("new")?.isDeleted).toBe(true);
  expect(errors.map(String)).toEqual(["Error: Outbox full: 5000 ops", "Error: Outbox full: 5000 ops"]);
});

test("an image whose upload fails is removed from the editor and reported, not left diverged", async () => {
  const errors: unknown[] = [];
  const files: FileTransport = {
    upload: async () => {
      throw new Error("upload failed: 413");
    },
    download: async () => null,
  };
  const editor = new FakeEditor();
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({ coalesceMs: 0, editor, files, onError: (e) => errors.push(e) });
  binding.attach(session);
  binding.handlers.onSnapshot?.(snapshot([]), { epochChanged: false });
  editor.files.f1 = { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AA==", created: 1 };
  editor.draw(complete({ id: "img", type: "image", x: 0, y: 0, width: 10, height: 10, fileId: "f1" }, 1));
  await until(() => errors.length > 0, "upload error");
  expect(String(errors[0])).toContain("upload failed");
  await until(() => editor.get("img")?.isDeleted === true, "image reverted");
  expect(session.sent.some((ops) => ops.some((op) => op.op === "create"))).toBe(false);
});

// eng-2xt.3.34: editor changes are coalesced (default 100 ms), each element's changes merged into one op.
test("a 2 s drag with a rerouted bound arrow sends at most ~20 transactions, one op per element each", () => {
  let now = 0;
  const due: { at: number; fn: () => void; h: number }[] = [];
  let next = 0;
  const timers = {
    set: (fn: () => void, ms: number) => {
      due.push({ at: now + ms, fn, h: ++next });
      return next;
    },
    clear: (h: unknown) => {
      const i = due.findIndex((d) => d.h === h);
      if (i >= 0) due.splice(i, 1);
    },
  };
  const tick = (ms: number) => {
    now += ms;
    for (const d of due.filter((x) => x.at <= now)) {
      timers.clear(d.h);
      d.fn();
    }
  };
  const editor = new FakeEditor();
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({ editor, timers });
  binding.attach(session);
  const arrow = complete(
    {
      id: "ar",
      type: "arrow",
      x: 0,
      y: 0,
      points: [
        [0, 0],
        [50, 0],
      ],
    },
    1,
  ) as CanonicalElement;
  binding.handlers.onSnapshot?.(snapshot([rect("box"), arrow]), { epochChanged: false });

  // The user drags the box for 2 s at 60 fps; the editor reroutes the bound arrow every frame.
  editor.setState({ selectedElementsAreBeingDragged: true, selectedElementIds: { box: true } });
  for (let frame = 1; frame <= 120; frame++) {
    tick(1000 / 60);
    editor.edit("box", { x: frame });
    editor.edit("ar", { x: frame, width: 50 + frame });
  }
  editor.setState({ selectedElementsAreBeingDragged: false, selectedElementIds: {} });
  tick(100);

  expect(session.sent.length).toBeGreaterThan(1);
  expect(session.sent.length).toBeLessThanOrEqual(21);
  for (const ops of session.sent) expect(new Set(ops.map((op) => (op as { id: string }).id)).size).toBe(ops.length);
  const sets = session.sent.flat().filter((op) => op.op === "set") as Extract<Op, { op: "set" }>[];
  expect(sets.filter((op) => op.id === "box")).toHaveLength(1); // mid-gesture: once, at the end
  expect(sets.filter((op) => op.id === "box")[0]?.fields).toMatchObject({ x: 120 });
  expect(sets.filter((op) => op.id === "ar").at(-1)?.fields).toMatchObject({ x: 120, width: 170 });
});

test("a coalesced change is flushed by stop() and before a remote change is applied", () => {
  const timers = { set: () => 1, clear: () => {} };
  const editor = new FakeEditor();
  const session = new FakeSession();
  const binding = new ExcalidrawBinding({ editor, timers });
  binding.attach(session);
  binding.handlers.onSnapshot?.(snapshot([rect("a"), rect("b")]), { epochChanged: false });
  editor.edit("a", { x: 5 });
  expect(session.sent).toEqual([]); // waiting for the window
  binding.handlers.onDelta?.(delta(2, [bumped(rect("b"), { x: 9 })]));
  expect(session.sent.map((ops) => ops.map((op) => op.op))).toEqual([["set"]]);
  editor.edit("a", { x: 6 });
  binding.stop();
  expect(session.sent).toHaveLength(2);
});

test("an in-place Excalidraw drag keeps its pre-gesture baseline", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([rect("drag")]), { epochChanged: false });
  const el = editor.get("drag");
  if (!el) throw Error("missing drag target");
  Object.assign(el, { x: 120, version: el.version + 1 });
  editor.emit();
  expect(session.sent).toEqual([[expect.objectContaining({ op: "set", id: "drag", fields: { x: 120 } })]]);
});

test("direct web boards use the v2 session and binding exclusively", async () => {
  const read = (file: string) => Bun.file(new URL("../mobile/" + file, import.meta.url)).text();
  const viewer = await read("viewer.tsx");
  const direct = await read("../client/web-board.ts");
  expect(viewer).toContain("connectBoard(");
  const shared = await read("../client/browser-session.ts");
  const mac = await read("../src/excalidrawz/sync.js");
  expect(shared).toContain("new Session(");
  for (const adapter of [direct, mac]) expect(adapter).toContain("browserSession(");
  expect(direct).toContain("new ExcalidrawBinding(");
  expect(viewer + direct + mac + shared).not.toMatch(
    /startSync|client\/sync\.js|confirmationDelayed|awaitingConfirmation|echoGuard/,
  );
});

test("file-only deltas replace cached images and discard superseded downloads", async () => {
  const editor = new FakeEditor();
  const hashes: string[] = [];
  const slow = Promise.withResolvers<void>();
  const binding = new ExcalidrawBinding({
    editor,
    files: {
      upload: async () => {},
      download: async (id, info) => {
        hashes.push(info.hash);
        if (info.hash === "second") await slow.promise;
        return { id, mimeType: info.mime, dataURL: info.hash, created: 1 };
      },
    },
  });
  binding.attach(new FakeSession());
  const image = complete({ id: "img", type: "image", fileId: "f", x: 0, y: 0, width: 10, height: 10 }, 1);
  const update = (rev: number, hash: string) =>
    binding.handlers.onDelta?.({
      ...delta(rev, rev === 1 ? [image] : []),
      files: { f: { hash, mime: "image/png", size: 1 } },
    });
  update(1, "first");
  await until(() => editor.files.f?.dataURL === "first", "initial image");
  update(2, "first");
  update(3, "second");
  update(4, "third");
  slow.resolve();
  await until(() => editor.files.f?.dataURL === "third", "latest image");
  expect(hashes).toEqual(["first", "second", "third"]);
  binding.stop();
});

for (const resume of ["snapshot", "delta"])
  test("duplicate ack only clears the overlay after " + resume + " resume", () => {
    const { editor, session, binding } = local();
    const box = rect("box");
    binding.handlers.onSnapshot?.({ ...snapshot([box]), rev: 3 }, { epochChanged: false });
    editor.edit("box", { x: 10 });
    const committed = bumped(box, { x: 10 });
    const peer = bumped(committed, { x: 20 });
    if (resume === "snapshot") binding.handlers.onSnapshot?.({ ...snapshot([peer]), rev: 5 }, { epochChanged: false });
    else binding.handlers.onDelta?.({ ...delta(5, [peer]), from: 3, tx: null });
    session.ack("t1");
    binding.handlers.onAck?.({
      type: "ack",
      board: "b",
      id: "t1",
      rev: 4,
      duplicate: true,
      results: [],
      elements: [committed],
      blocks: [],
    });
    expect(session.pending).toHaveLength(0);
    expect(editor.get("box")?.x).toBe(20);
    editor.edit("box", { y: 50 });
    expect(session.sent.at(-1)).toMatchObject([
      { op: "set", fields: { y: 50 }, base: { version: peer.version, nonce: peer.versionNonce } },
    ]);
    expect(editor.get("box")?.x).toBe(20);
  });

test("one independent shape restores alone, but a binding change repairs the scene", () => {
  const editor = new FakeEditor(),
    session = new FakeSession();
  const batches: number[] = [];
  const binding = new ExcalidrawBinding({
    editor,
    coalesceMs: 0,
    restore: (elements) => {
      batches.push(elements.length);
      return elements;
    },
  });
  binding.attach(session);
  const box = rect("box");
  binding.handlers.onSnapshot?.(snapshot([box, rect("other")]), { epochChanged: false });
  binding.handlers.onDelta?.(delta(2, [bumped(box, { x: 12 })]));
  binding.handlers.onDelta?.(delta(3, [bumped(box, { boundElements: [{ id: "other", type: "arrow" }] }, 2)]));
  expect(batches).toEqual([2, 1, 2]);
  expect(session.sent).toEqual([]);
});

test("a multi-shape delta repairs old and new binding peers without restoring unrelated elements", () => {
  const editor = new FakeEditor(),
    session = new FakeSession();
  const repaired: string[][] = [];
  const binding = new ExcalidrawBinding({
    editor,
    coalesceMs: 0,
    restore(elements) {
      repaired.push(elements.map((e) => e.id).sort());
      return elements;
    },
  });
  binding.attach(session);
  const a = { ...rect("a"), boundElements: [{ type: "arrow" as const, id: "old" }] };
  const b = rect("b");
  binding.handlers.onSnapshot?.(snapshot([a, b, rect("old"), rect("new"), rect("unrelated")]), { epochChanged: false });
  binding.handlers.onDelta?.(
    delta(2, [bumped(a, { boundElements: [{ type: "arrow", id: "new" }] }), bumped(b, { x: 40 })]),
  );
  expect(repaired.at(-1)).toEqual(["a", "b", "new", "old"]);
  expect(session.sent).toEqual([]);
});

test("a rejected local create disappears when its active gesture ends", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([]), { epochChanged: false });
  editor.draw(rect("bad", 30));
  editor.setState({ selectedElementsAreBeingDragged: true, selectedElementIds: { bad: true } });
  session.ack("t1");
  binding.handlers.onOversize?.("t1");
  expect(editor.get("bad")?.isDeleted).toBe(false);
  editor.edit("bad", { x: 90 });
  editor.setState({});
  expect(editor.get("bad")?.isDeleted).toBe(true);
  expect(session.sent).toHaveLength(1);
});

test("a queued move cannot keep a rejected create visible", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([rect("other")]), { epochChanged: false });
  editor.draw(rect("bad", 30));
  editor.edit("bad", { x: 90 });
  session.ack("t1");
  binding.handlers.onOversize?.("t1");
  expect(editor.get("bad")?.isDeleted).toBe(true);
  binding.handlers.onDelta?.(delta(2, [rect("other", 50)]));
  expect(editor.get("bad")?.isDeleted).toBe(true);
  expect(editor.get("other")?.x).toBe(50);
  expect(session.sent).toHaveLength(2);
});

test("a rejected move does not cancel a drag on a still-pending create", () => {
  const { editor, session, binding } = local();
  binding.handlers.onSnapshot?.(snapshot([]), { epochChanged: false });
  editor.draw(rect("kept", 30));
  editor.edit("kept", { x: 90 });
  editor.setState({ selectedElementsAreBeingDragged: true, selectedElementIds: { kept: true } });
  session.ack("t2");
  binding.handlers.onNack?.(nack("t2"));
  editor.edit("kept", { x: 120 });
  editor.setState({});
  expect(editor.get("kept")).toMatchObject({ x: 120, isDeleted: false });
  expect(session.sent).toHaveLength(3);
});

test("a diagram and following edit paint together, with no stale paint after replacement or stop", () => {
  const editor = new FakeEditor();
  const session = new FakeSession();
  const pending = new Set<() => void>();
  const binding = new ExcalidrawBinding({
    editor,
    diagramBatchMs: 16,
    timers: {
      set(fn) {
        pending.add(fn);
        return fn;
      },
      clear(handle) {
        pending.delete(handle as () => void);
      },
    },
  });
  binding.attach(session);
  const diagram = { ...delta(2, [rect("chart")]), blocks: [{ id: "old", block: null }] };
  binding.handlers.onDelta?.(diagram);
  expect(editor.updates).toHaveLength(0);
  binding.handlers.onDelta?.(delta(3, [rect("box")]));
  expect(editor.updates).toHaveLength(1);
  expect(editor.elements.map((e) => e.id).sort()).toEqual(["box", "chart"]);
  expect(pending.size).toBe(0);
  binding.handlers.onDelta?.({ ...diagram, elements: [rect("extra")] });
  for (const paint of pending) paint();
  expect(editor.get("extra")).toBeDefined();
  binding.handlers.onDelta?.(diagram);
  binding.handlers.onSnapshot?.(snapshot([rect("fresh")]), { epochChanged: true });
  expect(pending.size).toBe(0);
  binding.handlers.onDelta?.(diagram);
  binding.stop();
  expect(pending.size).toBe(0);
  expect(session.sent).toEqual([]);
});

test("restore ordering keeps unindexed slots and tombstones fixed", () => {
  const elements = [
    { ...rect("front"), index: "a2" },
    { ...rect("removed"), index: "a3", isDeleted: true },
    { ...rect("missing"), index: null },
    { ...rect("back"), index: "a1" },
  ];
  expect(orderedForRestore(elements).map((e) => e.id)).toEqual(["back", "removed", "missing", "front"]);
});
