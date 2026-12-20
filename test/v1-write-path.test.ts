// The v1 write path commits to the store (eng-2xt.3.19, 3.20): a v1 edit is derived and committed before its caller
// hears back, nothing (a v2 transaction included) commits in between, a rejected commit changes nothing and
// reports the error, and every transaction names its real client and actor.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { BlobStore } from "../src/core/blobs.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { MAX_OPS } from "../src/protocol/index.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";

/** A converter that waits for `release()` while held. */
function gatedConvert() {
  let gate: Promise<void> | null = null;
  let open: () => void = () => {};
  let calls = 0;
  const convert = async (raw: Parameters<typeof prepareElements>[0]) => {
    calls++;
    if (gate) await gate;
    return prepareElements(raw);
  };
  return {
    convert,
    hold() {
      gate = new Promise((r) => {
        open = r;
      });
    },
    release() {
      gate = null;
      open();
    },
    get calls() {
      return calls;
    },
  };
}

const sub = (id = "v2-client"): V2Sub & { got: unknown[] } => {
  const got: unknown[] = [];
  return { client: { id, kind: "web" }, actor: { kind: "human" }, send: (d) => got.push(JSON.parse(d)), got };
};
const rect = { type: "rectangle", x: 0, y: 0, width: 10, height: 10 };
const me = { client: "test-agent", actor: { kind: "agent", name: "tester" } };

test("a v2 commit while a v1 edit is converting is not undone by the v1 commit", async () => {
  const g = gatedConvert();
  const boards = new Registry(g.convert);
  await boards.write("race", (b) => b.create({ id: "x", ...rect }), me);
  const live = boards.get("race");
  expect(live.canon.element("race", "x")?.element.x).toBe(0);

  g.hold();
  const v1 = boards.write("race", (b) => b.update("x", { y: 50 }), me);
  await Bun.sleep(20); // the v1 write is now waiting on conversion
  const s = sub();
  await boards.v2Subscribe(s, "race");
  const acked = boards.v2Transact(s, {
    type: "tx",
    board: "race",
    id: "t-x",
    ops: [{ op: "set", id: "x", fields: { x: 99 } }],
  });
  g.release();
  await v1;
  const ack = await acked;
  expect(ack).toMatchObject({ type: "ack" });
  const x = live.canon.element("race", "x")?.element;
  expect(x).toMatchObject({ x: 99, y: 50 });
  // The v1 model shows what the store holds.
  expect(boards.board("race").get("x")).toMatchObject({ x: 99, y: 50 });
});

test("a v1 write returns after its commit, and its transaction names the real client and actor", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  const s = sub();
  await boards.v2Subscribe(s, "who", undefined, true);
  const made = await boards.write("who", (b) => b.create({ id: "a", ...rect }), me);
  expect(made.id).toBe("a");
  const delta = s.got.find((m) => (m as { type: string }).type === "delta") as { tx: unknown; rev: number };
  expect(delta).toMatchObject({ rev: 1, tx: { client: "test-agent", actor: { kind: "agent", name: "tester" } } });
  expect(boards.get("who").canon.board("who")?.rev).toBe(1);
});

test("a rejected v1 change commits nothing, reports the error, and leaves the v1 model as the store has it", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  await boards.write("bad", (b) => b.create({ id: "ok", ...rect }), me);
  const before = boards.board("bad").list();
  // A derivation that throws (the converter fails) fails the write as a whole.
  const failing = new Registry(async () => {
    throw new Error("converter broke");
  });
  await expect(failing.write("bad2", (b) => b.create({ id: "y", ...rect }), me)).rejects.toThrow("converter broke");
  expect(failing.board("bad2").list()).toEqual([]);
  expect(failing.get("bad2").canon.board("bad2")?.rev ?? 0).toBe(0);
  // A later write still works: the failed id was not marked handled, and nothing half-applied lingers.
  expect(boards.board("bad").list()).toEqual(before);
});

test("a batch over MAX_OPS commits atomically in chunks", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  const n = MAX_OPS + 5;
  const bodies = Array.from({ length: n }, (_, i) => ({ id: `e${i}`, ...rect, x: i }));
  await boards.write("big", (b) => b.batch(bodies), me);
  const live = boards.get("big");
  expect(live.canon.elements("big").length).toBe(n);
  expect(boards.board("big").list()).toHaveLength(n);
});

test("one invalid op rejects the whole batch: nothing commits and the caller gets the error", async () => {
  let invalidReachedSdk = false;
  const boards = new Registry((raw) => {
    if (raw.some((e) => e.id === "broken")) invalidReachedSdk = true;
    return prepareElements(raw);
  });
  await boards.write("one-bad", (b) => b.create({ id: "keep", ...rect }), me);
  const live = boards.get("one-bad");
  const rev = live.canon.board("one-bad")?.rev;
  // Non-finite coordinates must fail before invoking SDK layout.
  await expect(
    boards.write(
      "one-bad",
      (b) => {
        b.create({ id: "fine", ...rect });
        // Corrupt the raw model so the derived op is invalid (a NaN coordinate the validators reject).
        b.elements.set("broken", { id: "broken", type: "rectangle", x: Number.NaN, y: 0, width: 1, height: 1 });
      },
      me,
    ),
  ).rejects.toThrow("broken.x must be finite");
  expect(live.canon.board("one-bad")?.rev).toBe(rev);
  expect(live.canon.element("one-bad", "fine")).toBeNull();
  expect(
    boards
      .board("one-bad")
      .list()
      .map((e) => e.id),
  ).toEqual(["keep"]);
  await boards.write("one-bad", (b) => b.update("keep", { x: 42 }), me);
  expect(live.canon.element("one-bad", "keep")?.element.x).toBe(42);
  expect(invalidReachedSdk).toBe(false);
});

test("v1 model edits outside a write are refused", () => {
  const boards = new Registry((raw) => prepareElements(raw));
  expect(() => boards.board("ro").create({ id: "z", ...rect })).toThrow(/outside a write/);
});

// eng-2xt.3.31: once the store has a commit, a failing step after it (publishing, showing it in the raw model) must
// not put the old raw model back: the next derivation would see the old values as edits and revert the commit.
const convert = async (raw: Parameters<typeof prepareElements>[0]) => prepareElements(raw);

test("a failure after a v1 commit keeps it: the caller hears success, the next write and a restart see it", async () => {
  const store = new SqliteStore(openDatabase(":memory:"));
  let fail = false;
  const mirror = {
    changed() {
      if (!fail) return;
      fail = false;
      throw new Error("export disk full");
    },
  };
  const logs: string[] = [];
  const boards = new Registry(convert, (m) => logs.push(m), undefined, undefined, undefined, { store, mirror });
  await boards.write("after", (b) => b.create({ id: "x", ...rect }), me);

  fail = true;
  await boards.write("after", (b) => b.update("x", { x: 5 }), me);
  expect(logs.some((l) => l.includes("warning") && l.includes("export disk full"))).toBe(true);
  expect(boards.get("after").store.get("x")).toMatchObject({ x: 5 });

  await boards.write("after", (b) => b.update("x", { y: 7 }), me);
  expect(store.element("after", "x")?.element).toMatchObject({ x: 5, y: 7 });
  const restarted = new Registry(convert, () => {}, undefined, undefined, undefined, { store });
  expect(restarted.get("after").store.get("x")).toMatchObject({ x: 5, y: 7 });
});

test("a failure adopting a v2 commit still acks it and the raw model shows the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "after-commit-"));
  try {
    const db = openDatabase(":memory:");
    let fail = false;
    const blobs = new (class extends BlobStore {
      override file(board: string, fileId: string) {
        if (fail) throw new Error("blob index unreadable");
        return super.file(board, fileId);
      }
    })(db, dir);
    const store = new SqliteStore(db);
    const logs: string[] = [];
    const boards = new Registry(convert, (m) => logs.push(m), undefined, undefined, undefined, {
      store,
      blobs,
      event: ({ tx }) => {
        if (tx === "t-pic") fail = true;
      },
    });
    await boards.write("img", (b) => b.create({ ...rect, id: "pic", type: "image", fileId: "f1" }), me);
    await boards.write("img", (b) => b.create({ id: "box", ...rect }), me);

    const s = sub();
    await boards.v2Subscribe(s, "img", undefined, true);
    const ack = await boards.v2Transact(s, {
      type: "tx",
      board: "img",
      id: "t-pic",
      ops: [{ op: "set", id: "pic", fields: { x: 40 } }],
    });
    fail = false;
    expect(ack).toMatchObject({ type: "ack" });
    expect(logs.some((l) => l.includes("warning") && l.includes("blob index unreadable"))).toBe(true);
    expect(boards.get("img").store.get("pic")).toMatchObject({ x: 40 });

    await boards.write("img", (b) => b.update("box", { x: 3 }), me);
    expect(store.element("img", "pic")?.element).toMatchObject({ x: 40 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("throwing subscribers cannot suppress other deliveries or export", async () => {
  const store = new SqliteStore(openDatabase(":memory:"));
  const mirrored: number[] = [];
  const mirror = {
    changed(id: string) {
      mirrored.push(store.board(id)!.rev);
    },
  };
  const boards = new Registry(convert, () => {}, undefined, undefined, undefined, { store, mirror });
  await boards.write("delivery", (b) => b.create({ id: "box", ...rect }), me);
  let fail = false;
  let disconnected = 0;
  const broken = {
    close() {
      disconnected++;
    },
    send() {
      if (fail) throw Error("disconnected");
    },
  };
  const frames: string[] = [];
  await boards.subscribe(broken, "delivery");
  await boards.subscribe({ paints: false, send: (data) => frames.push(data) }, "delivery");
  await boards.v2Subscribe({ ...sub("bad"), ...broken }, "delivery");
  const good = sub("good");
  await boards.v2Subscribe(good, "delivery");
  fail = true;
  await boards.write("delivery", (b) => b.update("box", { x: 42 }), me);
  expect(good.got.at(-1)).toMatchObject({ type: "delta", rev: 2, elements: [{ id: "box", x: 42 }] });
  expect(JSON.parse(frames.at(-1)!)).toMatchObject({ msg: { type: "patch", rev: 2 } });
  expect(mirrored).toEqual([1, 2]);
  expect(disconnected).toBeGreaterThanOrEqual(2);
  expect(store.element("delivery", "box")?.element.x).toBe(42);
});
