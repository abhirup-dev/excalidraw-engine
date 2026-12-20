import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Comments } from "../src/core/comments.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { MAX_REVIEW } from "../src/protocol/ops.ts";
import { parseDiscussion } from "../src/sidecar/viewer.ts";

const makeThread = (id: string, text: string, msgId = "m1") => ({
  id,
  ids: ["shape"],
  resolved: false,
  created: 1,
  messages: [{ id: msgId, text, created: 1, links: [] as string[] }],
});

const fillBytes = (targetBytes: number, unit: string) => {
  const unitBytes = Buffer.byteLength(unit, "utf8");
  return unit.repeat(Math.floor(targetBytes / unitBytes)) + "a".repeat(targetBytes % unitBytes);
};

const wireFor = (text: string) =>
  JSON.stringify({
    version: 0,
    requestId: "r1",
    ops: [{ op: "comment.put", thread: makeThread("t1", text) }],
    labels: {},
  });

const snapshotStore = (db: ReturnType<typeof openDatabase>, store: SqliteStore, comments: Comments, board: string) => ({
  rev: store.board(board)?.rev,
  discussion: comments.read(board),
  threads: db.query("SELECT * FROM threads WHERE board=? ORDER BY id").all(board),
  messages: db.query("SELECT * FROM messages WHERE board=? ORDER BY thread, id").all(board),
  tx: db.query("SELECT * FROM tx WHERE board=? ORDER BY rev").all(board),
});

test("parseDiscussion enforces MAX_REVIEW in UTF-8 bytes, not UTF-16 length", () => {
  const overhead = Buffer.byteLength(wireFor(""), "utf8");
  const exactText = fillBytes(MAX_REVIEW - overhead, "中");
  const atLimit = wireFor(exactText);
  expect(atLimit.length).toBeLessThan(MAX_REVIEW);
  expect(Buffer.byteLength(atLimit, "utf8")).toBe(MAX_REVIEW);
  expect(parseDiscussion(atLimit).ops).toHaveLength(1);

  const overByOne = wireFor(`${exactText}a`);
  expect(overByOne.length).toBeLessThan(MAX_REVIEW);
  expect(Buffer.byteLength(overByOne, "utf8")).toBe(MAX_REVIEW + 1);
  expect(() => parseDiscussion(overByOne)).toThrow("Invalid discussion");

  const emojiOver = wireFor(fillBytes(MAX_REVIEW - overhead + 1, "😀"));
  expect(emojiOver.length).toBeLessThan(MAX_REVIEW);
  expect(Buffer.byteLength(emojiOver, "utf8")).toBe(MAX_REVIEW + 1);
  expect(() => parseDiscussion(emojiOver)).toThrow("Invalid discussion");

  // Refuses oversized malformed UTF-8 payload before JSON.parse runs.
  const malformed = "中".repeat(Math.floor(MAX_REVIEW / 3) + 1);
  expect(malformed.length).toBeLessThan(MAX_REVIEW);
  expect(Buffer.byteLength(malformed, "utf8")).toBeGreaterThan(MAX_REVIEW);
  expect(() => parseDiscussion(malformed)).toThrow("Invalid discussion");
});

test("Comments.commit enforces MAX_REVIEW in UTF-8 bytes and leaves store unchanged on error", () => {
  const root = mkdtempSync(join(tmpdir(), "discussion-bytes-"));
  const db = openDatabase(join(root, "boards.db"));
  const who = { client: "reviewer", actor: { kind: "human", name: "Alice" } } as const;
  try {
    const store = new SqliteStore(db);
    store.createBoard("b", { now: 1 });
    const comments = new Comments(store);

    // Measure exact overhead using the stored JSON shape produced by Comments.read.
    const seed = { version: 0, ops: [{ op: "comment.put" as const, thread: makeThread("t1", "") }], labels: {} };
    expect(comments.commit("b", seed, who)).toMatchObject({ ok: true, rev: 1 });
    const baseValue = comments.read("b").value;
    if (baseValue === null) throw new Error("Expected seeded discussion value");
    const overhead = Buffer.byteLength(baseValue, "utf8");
    const exactText = fillBytes(MAX_REVIEW - overhead, "中");

    // Exact UTF-8 byte boundary succeeds even though UTF-16 length is smaller.
    const ok = comments.commit(
      "b",
      { version: 1, ops: [{ op: "comment.put", thread: makeThread("t1", exactText) }], labels: {} },
      who,
    );
    expect(ok).toMatchObject({ ok: true, rev: 2 });
    const committed = comments.read("b");
    expect(committed.version).toBe(2);
    if (committed.value === null) throw new Error("Expected committed discussion value");
    expect(committed.value.length).toBeLessThan(MAX_REVIEW);
    expect(Buffer.byteLength(committed.value, "utf8")).toBe(MAX_REVIEW);

    const before = snapshotStore(db, store, comments, "b");

    // 1 byte over limit with 3-byte CJK rolls back completely.
    expect(() =>
      comments.commit(
        "b",
        { version: 2, ops: [{ op: "comment.put", thread: makeThread("t1", `${exactText}a`) }], labels: {} },
        who,
      ),
    ).toThrow("Discussion too large");
    expect(snapshotStore(db, store, comments, "b")).toEqual(before);

    // Over limit with 4-byte emoji (surrogate pairs) rolls back completely.
    const emojiText = fillBytes(MAX_REVIEW - overhead + 1, "😀");
    expect(emojiText.length).toBeLessThan(MAX_REVIEW);
    expect(() =>
      comments.commit(
        "b",
        { version: 2, ops: [{ op: "comment.put", thread: makeThread("t1", emojiText) }], labels: {} },
        who,
      ),
    ).toThrow("Discussion too large");
    expect(snapshotStore(db, store, comments, "b")).toEqual(before);

    // Adding a label that pushes the serialized discussion past MAX_REVIEW bytes rolls back completely.
    expect(() => comments.commit("b", { version: 2, ops: [], labels: { k: "é" } }, who)).toThrow(
      "Discussion too large",
    );
    expect(snapshotStore(db, store, comments, "b")).toEqual(before);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
