import { expect, test } from "bun:test";
import { prepareElements } from "../src/board/editor-scene.ts";
import { handle } from "../src/board/http.ts";
import { complete } from "../src/core/ingest.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { type Ack, applyTx, type Op } from "../src/core/tx.ts";
import type { CanonicalElement, DiagramBlock } from "../src/protocol/index.ts";
import { Registry } from "../src/sidecar/boards.ts";

const el = (id: string, extra: Record<string, unknown> = {}) =>
  complete({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, ...extra }, 1) as CanonicalElement;
const block = (id: string, members: string[], extra: Partial<DiagramBlock> = {}): DiagramBlock => ({
  id,
  source: "flowchart LR\nA-->B",
  x: 0,
  y: 0,
  members,
  ...extra,
});
let seq = 0;
const run = (s: SqliteStore, ops: Op[]) =>
  applyTx(s, "b", { id: `t${++seq}`, ops }, { create: true, now: () => 1000 + seq });
const ok = (o: ReturnType<typeof run>): Ack => {
  if (!o.ok) throw new Error(o.message);
  return o;
};

test("a block and its elements commit in one transaction, and roll back together", () => {
  const s = new SqliteStore(openDatabase(":memory:"));
  const put = ok(
    run(s, [
      { op: "create", element: el("flow:a") },
      { op: "create", element: el("flow:b") },
      { op: "block.put", block: block("flow", ["flow:a", "flow:b"]) },
    ]),
  );
  expect(put.blocks).toEqual([{ id: "flow", block: block("flow", ["flow:a", "flow:b"]) }]);
  expect(s.blocks("b")).toEqual([block("flow", ["flow:a", "flow:b"])]);
  // A failing op later in the transaction undoes the block change too.
  const bad = run(s, [
    { op: "block.put", block: block("flow", ["flow:a"], { x: 99 }) },
    { op: "set", id: "flow:a", fields: { width: "wide" } },
  ]);
  expect(bad.ok).toBe(false);
  expect(s.block("b", "flow")?.x).toBe(0);
  // Invalid blocks are refused before anything is applied.
  for (const wrong of [block("flow", []), block("flow", ["other:a"]), { ...block("flow", ["flow:a"]), source: "" }]) {
    const n = run(s, [{ op: "block.put", block: wrong }]);
    expect(n.ok).toBe(false);
  }
  const del = ok(
    run(s, [
      { op: "delete", ids: ["flow:a", "flow:b"] },
      { op: "block.delete", id: "flow" },
    ]),
  );
  expect(del.blocks).toEqual([{ id: "flow", block: null }]);
  expect(s.blocks("b")).toEqual([]);
  expect(ok(run(s, [{ op: "block.delete", id: "flow" }])).results).toEqual([{ status: "missing", id: "flow" }]);
});

test("a snapshot holds the live elements and blocks as of its place in the transaction", () => {
  const s = new SqliteStore(openDatabase(":memory:"));
  ok(
    run(s, [
      { op: "create", element: el("keep") },
      { op: "create", element: el("gone") },
    ]),
  );
  const a = ok(
    run(s, [
      { op: "delete", ids: ["gone"] },
      { op: "create", element: el("new:a") },
      { op: "block.put", block: block("new", ["new:a"]) },
      { op: "snapshot.save", name: "first" },
      { op: "set", id: "keep", fields: { x: 500 } },
    ]),
  );
  const snap = s.snapshot("b", "first");
  expect(snap).toMatchObject({ name: "first", rev: a.rev });
  expect(snap?.elements.map((e) => e.id).sort()).toEqual(["keep", "new:a"]);
  // Taken before the later op in the same transaction.
  expect(snap?.elements.find((e) => e.id === "keep")?.x).toBe(0);
  expect(snap?.blocks).toEqual([block("new", ["new:a"])]);
  // Same name again replaces it.
  ok(run(s, [{ op: "snapshot.save", name: "first" }]));
  expect(s.snapshot("b", "first")?.elements.find((e) => e.id === "keep")?.x).toBe(500);
  ok(run(s, [{ op: "snapshot.save", name: "second" }]));
  expect(s.snapshots("b").map((x) => x.name)).toEqual(["first", "second"]);
  expect(s.snapshot("b", "missing")).toBeNull();
  expect(run(s, [{ op: "snapshot.save", name: "" }]).ok).toBe(false);
});

const call = async (boards: Registry, method: string, path: string, body?: unknown) => {
  const r = await handle(
    boards,
    new Request(`http://127.0.0.1${path}`, body === undefined ? { method } : { method, body: JSON.stringify(body) }),
  );
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const settle = async (boards: Registry, id: string) => {
  for (let i = 0; i < 400; i++) {
    await Bun.sleep(5);
    if (!(boards.get(id) as unknown as { converting: unknown }).converting) return;
  }
};

test("Mermaid blocks and snapshots from the REST API run as transactions on the board's store", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  const live = boards.get("m");
  const source = "flowchart LR\nA[Start] --> B[End]";
  expect((await call(boards, "PUT", "/b/m/api/blocks/flow", { source, x: 100, y: 50 })).status).toBe(200);
  await settle(boards, "m");
  const stored = live.canon.block("m", "flow");
  expect(stored).toMatchObject({ id: "flow", source, x: 100, y: 50 });
  const members = stored?.members ?? [];
  expect(members.length).toBeGreaterThan(0);
  for (const id of members) expect(live.canon.element("m", id)?.element.isDeleted).toBe(false);
  // The block row and its elements came from the same transaction.
  const tx = (live.canon as SqliteStore).db
    .query("SELECT rev, summary FROM tx WHERE board = 'm' ORDER BY rev DESC LIMIT 1")
    .get() as { rev: number; summary: string };
  expect(JSON.parse(tx.summary).ops).toMatchObject({ "block.put": 1, create: expect.any(Number) });
  expect(live.canon.element("m", members[0] as string)?.changedRev).toBe(tx.rev);

  expect((await call(boards, "POST", "/b/m/api/snapshots", { name: "with flow" })).status).toBe(200);
  await settle(boards, "m");
  const snap = live.canon.snapshot("m", "with flow");
  expect(snap?.rev).toBe(live.canon.board("m")?.rev as number);
  expect(snap?.blocks.map((b) => b.id)).toEqual(["flow"]);
  // Canonical content: labels are separate text elements, nothing is shorthand.
  expect(snap?.elements.length).toBe(live.prepared.size);
  expect(snap?.elements.some((e) => e.type === "text" && e.containerId)).toBe(true);
  expect(snap?.elements.some((e) => "label" in e)).toBe(false);

  expect((await call(boards, "DELETE", "/b/m/api/blocks/flow")).status).toBe(200);
  await settle(boards, "m");
  expect(live.canon.block("m", "flow")).toBeNull();
  for (const id of members) expect(live.canon.element("m", id)?.element.isDeleted).toBe(true);
  // The snapshot is untouched by later changes.
  expect(live.canon.snapshot("m", "with flow")?.blocks.map((b) => b.id)).toEqual(["flow"]);
});

test("cold snapshot list does not read compressed scene bodies", async () => {
  const store = new SqliteStore(openDatabase(":memory:"));
  ok(
    run(store, [
      { op: "create", element: el("one") },
      { op: "snapshot.save", name: "kept" },
    ]),
  );
  store.db.exec("UPDATE snapshots SET content=x'00'");
  const boards = new Registry(
    async () => [],
    () => {},
    undefined,
    undefined,
    undefined,
    { store },
  );
  const response = await call(boards, "GET", "/b/b/api/snapshots");
  expect(response.status).toBe(200);
  expect(store.snapshotList("b")[0]).toMatchObject({ name: "kept", elementCount: 1 });
  expect(() => store.snapshot("b", "kept")).toThrow();
});
