import { expect, test } from "bun:test";
import { prepareElements } from "../src/board/editor-scene.ts";
import { Board } from "../src/board/store.ts";
import { complete, indexBetween, ingest, type Raw } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { applyTx } from "../src/core/tx.ts";
import { type CanonicalElement, elementProblems, SHORTHAND_FIELDS } from "../src/protocol/index.ts";

/**
 * The agent input path as the engine runs it: the Board applies shorthand rules (validation, arrow routing), ingest
 * turns the changes into ops with the real SDK step, and the ops commit to a canonical store.
 */
function harness() {
  const board = new Board();
  const store = new SqliteStore(openDatabase(":memory:"));
  const canonical = new Map<string, CanonicalElement>();
  let seen = new Map<string, unknown>();
  let prepared = 0;
  const sync = async () => {
    const raw = new Map(board.elements) as Map<string, Raw>;
    const changed = [...raw].flatMap(([id, el]) => (seen.get(id) === el ? [] : [id]));
    const removed = [...seen.keys()].filter((id) => !raw.has(id));
    const result = await ingest({ changed, removed, raw, canonical }, (els) => prepareElements(els));
    prepared = result.prepared;
    seen = new Map(raw);
    if (!result.ops.length) return result;
    const ack = applyTx(store, "b", { id: crypto.randomUUID(), client: "agent", ops: result.ops }, { create: true });
    if (!ack.ok) throw new Error(ack.message);
    for (const e of ack.elements) {
      if (e.isDeleted) canonical.delete(e.id);
      else canonical.set(e.id, e);
    }
    return result;
  };
  const get = (id: string) => canonical.get(id) as CanonicalElement;
  return { board, store, canonical, sync, get, prepared: () => prepared };
}

const noShorthand = (els: Iterable<CanonicalElement>) => {
  for (const e of els) {
    expect(elementProblems(e), e.id).toEqual([]);
    for (const k of SHORTHAND_FIELDS) expect(k in e, `${e.id}.${k}`).toBe(false);
  }
};

test("a shorthand label becomes a container and a bound <id>-label text, ordered after it", async () => {
  const h = harness();
  h.board.create({ id: "box", type: "rectangle", x: 0, y: 0, width: 160, height: 80, label: { text: "Hello" } });
  h.board.create({ id: "top", type: "ellipse", x: 400, y: 0, width: 80, height: 80 });
  await h.sync();
  expect([...h.canonical.keys()].sort()).toEqual(["box", "box-label", "top"]);
  const box = h.get("box");
  const label = h.get("box-label");
  expect(label).toMatchObject({ type: "text", text: "Hello", containerId: "box" });
  expect(box.boundElements).toEqual([{ id: "box-label", type: "text" }]);
  // Centred in the container (the derived field the engine computes for agent input).
  expect(label.x + label.width / 2).toBeCloseTo(80, 0);
  expect(label.y + label.height / 2).toBeCloseTo(40, 0);
  expect((box.index as string) < (label.index as string)).toBe(true);
  expect((label.index as string) < (h.get("top").index as string)).toBe(true);
  noShorthand(h.canonical.values());
  // The store holds exactly the canonical elements, and nothing in it is shorthand.
  noShorthand(h.store.elements("b").map((s) => s.element));
});

test("an arrow's start/end become bindings, and the shapes list the arrow", async () => {
  const h = harness();
  h.board.batch([
    { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
    { id: "b", type: "rectangle", x: 400, y: 0, width: 100, height: 60 },
  ]);
  await h.sync();
  h.board.create({
    id: "link",
    type: "arrow",
    x: 0,
    y: 0,
    start: { id: "a" },
    end: { id: "b" },
    label: { text: "go" },
  });
  const { ops } = await h.sync();
  // The new arrow and its label are created; the two existing shapes only gain the back-link.
  expect(ops.filter((o) => o.op === "create").map((o) => (o.op === "create" ? o.element.id : ""))).toEqual([
    "link",
    "link-label",
  ]);
  expect(ops.filter((o) => o.op === "set")).toEqual([
    { op: "set", id: "a", fields: { boundElements: [{ id: "link", type: "arrow" }] } },
    { op: "set", id: "b", fields: { boundElements: [{ id: "link", type: "arrow" }] } },
  ]);
  const link = h.get("link");
  expect(link.startBinding).toMatchObject({ elementId: "a" });
  expect(link.endBinding).toMatchObject({ elementId: "b" });
  // Routed edge to edge by the Board (8 px gap), not from the shapes' corners.
  expect(link.x).toBeCloseTo(108, 0);
  noShorthand(h.canonical.values());
});

test("only changed elements and their dependents are prepared", async () => {
  const h = harness();
  h.board.batch([
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `n${i}`,
      type: "rectangle",
      x: i * 150,
      y: 300,
      width: 100,
      height: 50,
    })),
    { id: "box", type: "rectangle", x: 0, y: 0, width: 160, height: 80, label: { text: "Hi" } },
  ]);
  await h.sync();
  const before = h.get("box-label");
  h.board.update("box", { x: 50 });
  await h.sync();
  // Just the container (its label is regenerated from it), not the 21-element board.
  expect(h.prepared()).toBe(1);
  expect(h.get("box-label").x).toBeCloseTo(before.x + 50, 5);
  expect(h.get("box-label").version).toBe(before.version + 1);
  expect(h.get("n3").version).toBe(1);
});

test("label edits update the existing label; removing the label removes the text", async () => {
  const h = harness();
  h.board.create({ id: "box", type: "rectangle", x: 0, y: 0, width: 160, height: 80, label: { text: "One" } });
  await h.sync();
  h.board.update("box", { label: { text: "Two" } });
  await h.sync();
  expect(h.get("box-label").text).toBe("Two");
  expect([...h.canonical.keys()].sort()).toEqual(["box", "box-label"]);
  h.board.update("box", { label: undefined });
  await h.sync();
  expect([...h.canonical.keys()]).toEqual(["box"]);
  expect(h.get("box").boundElements).toEqual([]);
});

test("removing elements removes their labels, drops back-links and cuts bindings", async () => {
  const h = harness();
  h.board.batch([
    { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 60, label: { text: "A" } },
    { id: "b", type: "rectangle", x: 400, y: 0, width: 100, height: 60 },
    { id: "link", type: "arrow", x: 0, y: 0, start: { id: "a" }, end: { id: "b" } },
  ]);
  await h.sync();
  h.board.remove("link");
  await h.sync();
  expect(h.get("b").boundElements).toEqual([]);
  expect(h.get("a").boundElements).toEqual([{ id: "a-label", type: "text" }]);
  h.board.create({ id: "link2", type: "arrow", x: 0, y: 0, start: { id: "a" }, end: { id: "b" } });
  await h.sync();
  h.board.remove("a");
  await h.sync();
  expect(h.canonical.has("a-label")).toBe(false);
  expect(h.get("link2").startBinding).toBeNull();
  expect(h.get("link2").endBinding).toMatchObject({ elementId: "b" });
  // Tombstones keep the latest content for restore.
  expect(h.store.element("b", "a-label")?.element).toMatchObject({ isDeleted: true, text: "A" });
});

test("editor elements keep their own clock on create; later changes get engine clocks", async () => {
  const h = harness();
  const native = {
    ...complete({ id: "n", type: "rectangle", x: 5, y: 5, width: 10, height: 10, index: "a1" }, 1),
    version: 14,
    versionNonce: 42,
  };
  h.board.create(native, true);
  await h.sync();
  expect(h.get("n")).toMatchObject({ version: 14, versionNonce: 42, index: "a1" });
  h.board.update("n", { x: 9 });
  const { ops } = await h.sync();
  expect(ops).toEqual([{ op: "set", id: "n", fields: { x: 9 } }]);
  expect(h.get("n").version).toBe(15);
  expect(h.get("n").versionNonce).not.toBe(42);
  // Agent shorthand without a clock starts at version 1.
  h.board.create({ id: "s", type: "diamond", x: 0, y: 0 });
  await h.sync();
  expect(h.get("s").version).toBe(1);
});

test("complete() fills defaults, drops shorthand and server fields, keeps unknown fields", () => {
  const e = complete(
    { id: "q", type: "future-widget", x: 1, y: 2, label: { text: "x" }, createdAt: "t", paints: [], extra: { k: 1 } },
    99,
  );
  expect(elementProblems(e)).toEqual([]);
  expect(e).toMatchObject({ id: "q", type: "future-widget", x: 1, y: 2, extra: { k: 1 }, version: 1, updated: 99 });
  for (const k of ["label", "createdAt", "paints"]) expect(k in e).toBe(false);
  const t = complete({ id: "t", type: "text", x: 0, y: 0, text: "hi" }, 1);
  expect(t).toMatchObject({ originalText: "hi", containerId: null });
  expect(elementProblems(t)).toEqual([]);
  expect(elementProblems(complete({ id: "l", type: "arrow", x: 0, y: 0, width: 5, height: 0 }, 1))).toEqual([]);
});

test("indexBetween gives keys strictly between its bounds", () => {
  const k = indexBetween("a0", "a1");
  expect(k > "a0" && k < "a1").toBe(true);
  expect(indexBetween("a5", null) > "a5").toBe(true);
  expect(indexBetween(null, "a5") < "a5").toBe(true);
});

test("a container brought to the front takes its generated label with it", async () => {
  const h = harness();
  h.board.create({ id: "box", type: "rectangle", x: 0, y: 0, width: 160, height: 80, label: { text: "Hi" } });
  h.board.create({ id: "top", type: "ellipse", x: 400, y: 0, width: 80, height: 80 });
  await h.sync();
  h.board.update("box", { index: indexBetween(h.get("top").index as string, null) });
  await h.sync();
  const order = [...h.canonical.values()].sort((a, b) => ((a.index as string) < (b.index as string) ? -1 : 1));
  expect(order.map((e) => e.id)).toEqual(["top", "box", "box-label"]);
});

/** A raw model as the engine holds a stored board (complete elements; labels are their own text elements). */
async function storedBoard() {
  const h = harness();
  h.board.create({ id: "box", type: "rectangle", x: 0, y: 0, width: 120, height: 60, label: { text: "Old" } });
  h.board.create({ id: "other", type: "rectangle", x: 300, y: 0, width: 80, height: 40 });
  await h.sync();
  const board = new Board(undefined, undefined, { elements: [...h.canonical.values()], blocks: [], snapshots: [] });
  const canonical = h.canonical;
  const run = (changed: string[]) =>
    ingest({ changed, removed: [], raw: board.elements as Map<string, Raw>, canonical }, (els) => prepareElements(els));
  return { board, canonical, run };
}

test("label shorthand on a stored container replaces its existing label text", async () => {
  const { board, run } = await storedBoard();
  expect(board.elements.has("box-label")).toBe(true);
  board.update("box", { label: { text: "New" } });
  const { ops } = await run(["box"]);
  const label = ops.find((o) => o.op === "set" && o.id === "box-label") as { fields: Record<string, unknown> };
  expect(label?.fields).toMatchObject({ text: "New", originalText: "New" });
  expect(ops.filter((o) => o.op === "create")).toEqual([]); // no second label
});

test("a stored container brought to the front takes its label text with it", async () => {
  const { board, canonical, run } = await storedBoard();
  const top = [...canonical.values()]
    .map((e) => e.index as string)
    .sort()
    .at(-1) as string;
  board.update("box", { index: `${top}V` });
  const { ops } = await run(["box"]);
  const label = ops.find((o) => o.op === "set" && o.id === "box-label") as { fields: { index?: string } };
  expect(label?.fields.index && label.fields.index > `${top}V`).toBe(true);
});

test("ingest repairs a one-letter index before generating neighboring keys", async () => {
  const h = harness();
  h.board.create({ id: "box", type: "rectangle", x: 0, y: 0, width: 160, height: 80, index: "a" });
  h.board.create({ id: "top", type: "ellipse", x: 400, y: 0, width: 80, height: 80 });
  await h.sync();
  expect(h.get("box").index).toMatch(/^[A-Za-z][0-9A-Za-z]+$/);
  expect(h.get("top").index).not.toBe(h.get("box").index);
});
