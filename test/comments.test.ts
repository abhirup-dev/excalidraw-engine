import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Comments } from "../src/core/comments.ts";
import { discussionMessageSchema } from "../src/core/comments-schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { openDatabase } from "../src/core/schema.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { parseDiscussion } from "../src/sidecar/viewer.ts";
import { readReview } from "../client/annotations/model.ts";
import { commentDiff } from "../src/protocol/comments.ts";
import { MAX_ID_LENGTH } from "../src/protocol/fields.ts";
import { MAX_OPS, MAX_REVIEW } from "../src/protocol/ops.ts";
import { REVIEW_PATH } from "./fixtures/base.ts";

test("the author of each message survives edits, conflicts and restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "discussion-"));
  const file = join(root, "boards.db");
  const db = openDatabase(file);
  try {
    const store = new SqliteStore(db);
    store.createBoard("b", { now: 1 });
    const comments = new Comments(store);
    const seed = readReview(readFileSync(REVIEW_PATH, "utf8"));
    comments.commit(
      "b",
      { version: 0, ops: seed.threads.map((thread) => ({ op: "comment.put", thread })), labels: seed.labels },
      { client: "seed", actor: { kind: "human" } },
    );
    const boards = new Registry(
      async () => [],
      () => {},
      { store, comments },
    );
    const live = boards.reviewerSubscribe("b", { send() {}, close() {} });
    const frames: unknown[] = [];
    await boards.v2Subscribe(
      { client: { id: "s", kind: "web" }, actor: { kind: "human" }, send: (s) => frames.push(JSON.parse(s)) },
      "b",
    );
    const original = comments.read("b");
    expect(original.version).toBe(1);
    expect(frames[0]).toMatchObject({ type: "snapshot", comments: original.threads });
    const before = readReview(original.value);
    const next = readReview(original.value);
    const thread = next.threads[0]!;
    thread.messages.push({ id: "reply", created: 5, links: ["shape"], text: "Hello", author: { name: "forged" } });
    const who = { client: "browser", actor: { kind: "human", tailscale: "person@test" } };
    const change = { version: 1, ops: commentDiff(before, next), labels: next.labels };
    const [first, second] = await Promise.all([live.changeComments(change, who), live.changeComments(change, who)]);
    expect(first.conflict).toBe(false);
    expect(second.conflict).toBe(true);
    expect(frames.at(-1)).toMatchObject({ type: "delta", rev: 2 });
    expect(first.review.threads[0]?.messages.at(-1)?.author).toEqual(who.actor);
    thread.messages.at(-1)!.text = "Updated";
    await live.changeComments(
      { version: 2, ops: [{ op: "comment.put", thread }], labels: next.labels },
      { client: "agent", actor: { kind: "agent" } },
    );
    await live.changeComments(
      { version: 3, ops: [{ op: "comment.resolve", id: thread.id, resolved: true }], labels: next.labels },
      who,
    );
    expect(comments.read("b").threads[0]).toMatchObject({ resolved: true });
    expect(db.query("SELECT text,author FROM messages WHERE id='reply'").get()).toEqual({
      text: "Updated",
      author: JSON.stringify(who.actor),
    });
    await expect(
      live.changeComments(
        { version: 4, ops: [{ op: "comment.put", thread: { ...thread, messages: [] } }], labels: {} },
        who,
      ),
    ).rejects.toThrow();
    expect(comments.read("b").version).toBe(4);
    await live.changeComments({ version: 4, ops: [{ op: "comment.delete", id: thread.id }], labels: {} }, who);
    expect(db.query("SELECT deleted FROM messages WHERE id='reply'").get()).toEqual({ deleted: 1 });
    db.close();
    const reopened = openDatabase(file);
    try {
      const again = new Comments(new SqliteStore(reopened));

      expect(again.read("b").version).toBe(5);
      expect(again.read("b").threads.some((t) => t.id === thread.id)).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseDiscussion enforces Zod schema, fields-schema limits, and quotas", () => {
  const validMessage = {
    id: "m1",
    text: "Hello",
    created: 10,
    edited: 12,
    links: ["el-1"],
    author: { kind: "human", name: "viewer", tailscale: "person@test" },
  };
  const validThread = {
    id: "t1",
    ids: ["el-1"],
    resolved: false,
    created: 10,
    messages: [validMessage],
  };
  const base = {
    epoch: "e1",
    version: 0,
    requestId: "req-1",
    ops: [
      { op: "comment.put" as const, thread: validThread },
      { op: "comment.resolve" as const, id: "t1", resolved: true },
      { op: "comment.delete" as const, id: "t1" },
    ],
    labels: { "el-1": "Box" },
  };

  expect(parseDiscussion(JSON.stringify(base))).toEqual(base);
  const withoutEpoch = { version: 0, requestId: "", ops: [], labels: {} };
  const parsedNoEpoch = parseDiscussion(JSON.stringify(withoutEpoch));
  expect(parsedNoEpoch).toEqual(withoutEpoch);
  expect("epoch" in parsedNoEpoch).toBe(false);
  expect(parseDiscussion(JSON.stringify({ ...base, epoch: "e".repeat(MAX_ID_LENGTH) })).epoch).toHaveLength(
    MAX_ID_LENGTH,
  );
  expect(parseDiscussion(JSON.stringify({ ...base, requestId: "r".repeat(100) })).requestId).toHaveLength(100);
  expect(
    parseDiscussion(
      JSON.stringify({
        ...base,
        ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, author: {} }] } }],
      }),
    ).ops,
  ).toHaveLength(1);

  const rejected: unknown[] = [
    { ...base, kind: "board" },
    { ...base, token: "old-link" },
    { ...base, value: "{}" },
    { ...base, extra: true },
    { ...base, epoch: "" },
    { ...base, epoch: "e".repeat(MAX_ID_LENGTH + 1) },
    { ...base, epoch: 123 },
    { ...base, version: -1 },
    { ...base, version: 1.5 },
    { ...base, version: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, version: "0" },
    { ...base, requestId: "r".repeat(101) },
    { ...base, requestId: 42 },
    { ...base, labels: [] },
    { ...base, labels: null },
    { ...base, labels: { a: 1 } },
    { ...base, ops: "nope" },
    { ...base, ops: [{ op: "comment.unknown", id: "t1" }] },
    { ...base, ops: [{ op: "comment.delete", id: "" }] },
    { ...base, ops: [{ op: "comment.delete", id: "t1", extra: 1 }] },
    { ...base, ops: [{ op: "comment.resolve", id: "", resolved: true }] },
    { ...base, ops: [{ op: "comment.resolve", id: "t1", resolved: "yes" }] },
    { ...base, ops: [{ op: "comment.resolve", id: "t1", resolved: true, extra: 1 }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, id: "" } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, ids: [1] } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, resolved: 1 } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, created: null } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, messages: [] } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, extra: true } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, id: "" }] } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, text: 1 }] } }] },
    {
      ...base,
      ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, created: "now" }] } }],
    },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, edited: "x" }] } }] },
    { ...base, ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, links: [1] }] } }] },
    {
      ...base,
      ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, extra: true }] } }],
    },
    {
      ...base,
      ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, author: "forged" }] } }],
    },
    {
      ...base,
      ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, author: { kind: 123 } }] } }],
    },
    {
      ...base,
      ops: [
        {
          op: "comment.put",
          thread: { ...validThread, messages: [{ ...validMessage, author: { role: "admin" } }] },
        },
      ],
    },
    {
      ...base,
      ops: Array.from({ length: MAX_OPS + 1 }, (_, i) => ({ op: "comment.delete", id: `t${i}` })),
    },
  ];
  for (const payload of rejected) expect(() => parseDiscussion(JSON.stringify(payload))).toThrow();

  expect(() =>
    discussionMessageSchema.parse({
      ...base,
      ops: [{ op: "comment.put", thread: { ...validThread, messages: [{ ...validMessage, edited: Number.NaN }] } }],
    }),
  ).toThrow();
  expect(() =>
    discussionMessageSchema.parse({
      ...base,
      ops: [
        {
          op: "comment.put",
          thread: { ...validThread, messages: [{ ...validMessage, created: Number.POSITIVE_INFINITY }] },
        },
      ],
    }),
  ).toThrow();
  expect(() => parseDiscussion(JSON.stringify({ ...base, requestId: "x" }).padEnd(MAX_REVIEW + 1, " "))).toThrow(
    "Invalid discussion",
  );
  // Oversized payload is refused before JSON.parse runs.
  expect(() => parseDiscussion("{".repeat(MAX_REVIEW + 1))).toThrow("Invalid discussion");
});

test("Comments.commit enforces schema, semantic uniqueness, CAS, version overflow, and MAX_REVIEW", () => {
  const root = mkdtempSync(join(tmpdir(), "discussion-checks-"));
  const db = openDatabase(join(root, "boards.db"));
  const who = { client: "reviewer", actor: { kind: "human", name: "Alice" } } as const;
  const thread = {
    id: "t1",
    ids: ["shape"],
    resolved: false,
    created: 1,
    messages: [{ id: "m1", text: "First", created: 1, links: [] }],
  };
  try {
    const store = new SqliteStore(db);
    store.createBoard("b", { now: 1 });
    const comments = new Comments(store);

    // Schema validation accepts parsed wire messages containing envelope keys (epoch, requestId).
    const wire = parseDiscussion(
      JSON.stringify({
        epoch: store.board("b")!.epoch,
        version: 0,
        requestId: "r1",
        ops: [{ op: "comment.put", thread }],
        labels: { shape: "Box" },
      }),
    );
    expect(comments.commit("b", wire, who)).toMatchObject({ ok: true, rev: 1 });
    expect(comments.read("b").version).toBe(1);

    // Malformed payloads throw before CAS returns a conflict.
    expect(() =>
      comments.commit(
        "b",
        {
          version: 999,
          ops: [{ op: "comment.put", thread: { ...thread, messages: [] } }],
          labels: {},
        },
        who,
      ),
    ).toThrow();
    expect(() =>
      comments.commit(
        "b",
        {
          version: 1,
          ops: [
            {
              op: "comment.put",
              thread: { ...thread, messages: [{ ...thread.messages[0]!, edited: Number.POSITIVE_INFINITY }] },
            },
          ],
          labels: {},
        },
        who,
      ),
    ).toThrow();

    // Semantic checks: duplicate message ids and unknown threads roll back without advancing version.
    expect(() =>
      comments.commit(
        "b",
        {
          version: 1,
          ops: [
            {
              op: "comment.put",
              thread: {
                ...thread,
                messages: [
                  { id: "dup", text: "a", created: 1, links: [] },
                  { id: "dup", text: "b", created: 2, links: [] },
                ],
              },
            },
          ],
          labels: {},
        },
        who,
      ),
    ).toThrow("Invalid comment message");
    expect(() =>
      comments.commit("b", { version: 1, ops: [{ op: "comment.delete", id: "missing" }], labels: {} }, who),
    ).toThrow("Unknown thread");
    expect(() =>
      comments.commit(
        "b",
        { version: 1, ops: [{ op: "comment.resolve", id: "missing", resolved: true }], labels: {} },
        who,
      ),
    ).toThrow("Unknown thread");
    expect(comments.read("b").version).toBe(1);

    // CAS mismatch returns null without mutating state.
    expect(comments.commit("b", { version: 0, ops: [{ op: "comment.delete", id: "t1" }], labels: {} }, who)).toBeNull();
    expect(comments.read("b").version).toBe(1);

    // Cumulative discussion size exceeding MAX_REVIEW rolls back cleanly.
    expect(() =>
      comments.commit(
        "b",
        {
          version: 1,
          ops: [
            {
              op: "comment.put",
              thread: {
                ...thread,
                messages: [{ id: "big", text: "x".repeat(MAX_REVIEW), created: 1, links: [] }],
              },
            },
          ],
          labels: {},
        },
        who,
      ),
    ).toThrow("Discussion too large");
    expect(comments.read("b").version).toBe(1);

    // Version overflow beyond MAX_SAFE_INTEGER throws.
    db.query("UPDATE boards SET discussion_version=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, "b");
    expect(() => comments.commit("b", { version: Number.MAX_SAFE_INTEGER, ops: [], labels: {} }, who)).toThrow(
      "Invalid discussion version",
    );
    expect(comments.read("b").version).toBe(Number.MAX_SAFE_INTEGER);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
