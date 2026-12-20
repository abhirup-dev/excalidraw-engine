// Protocol v2 validators (src/protocol/v2.ts, docs/PROTOCOL-v2.md): one valid example of every message in each
// direction, and the ways each can be wrong.
import { describe, expect, test } from "bun:test";
import { complete } from "../src/core/ingest.ts";
import {
  type ClientMessage,
  MAX_MESSAGE_BYTES,
  MAX_OPS,
  NACK_CODES,
  opsProblem,
  RETRYABLE_NACKS,
  type ServerMessage,
  SNAPSHOT_PART_ELEMENTS,
  serverMessageProblems,
  snapshotParts,
} from "../src/protocol/index.ts";
import { clientMessageProblems, parseClientMessage } from "../src/protocol/socket-schema.ts";

const box = complete({ id: "box", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }, 1);
const block = { id: "flow", source: "flowchart LR\nA-->B", x: 0, y: 0, members: ["flow:a"] };
const client = { id: "install-1", kind: "web", name: "Phone", version: "1.0" };

const validClient: ClientMessage[] = [
  { type: "hello", protocol: 2, client, token: "t", caps: ["paints", "future-cap"] },
  { type: "hello", protocol: 2, client: { id: "c", kind: "cli" } },
  { type: "sub", board: "b" },
  { type: "sub", board: "b", since: { epoch: "e1", rev: 41 } },
  { type: "unsub", board: "b" },
  { type: "tx", board: "b", id: "t1", ops: [{ op: "create", element: box }] },
  {
    type: "tx",
    board: "b",
    id: "t2",
    ifRev: 3,
    undoGroup: "g",
    ops: [
      { op: "set", id: "box", fields: { x: 5 }, base: { version: 1, nonce: 2 }, clock: { version: 2, nonce: 9 } },
      { op: "delete", ids: ["box"] },
      { op: "restore", ids: ["box"] },
      { op: "block.put", block },
      { op: "block.delete", id: "flow" },
      { op: "snapshot.save", name: "before" },
    ],
  },
  {
    type: "presence",
    board: "b",
    cursor: { x: 1, y: 2 },
    selection: ["box"],
    editing: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  },
  { type: "presence", board: "b", cursor: null },
  { type: "undo", board: "b" },
  { type: "redo", board: "b" },
  { type: "history.skip", board: "b", direction: "undo", guard: "guard" },
  { type: "ping", t: 1 },
  { type: "pong" },
];

const validServer: ServerMessage[] = [
  {
    type: "welcome",
    protocol: 2,
    server: { version: "0.2.0", instance: "i-1" },
    session: "s1",
    role: "owner",
    caps: ["paints"],
  },
  { type: "error", code: "protocol_unsupported", message: "speak 2", min: 2, max: 2 },
  { type: "error", code: "invalid_board", message: "no", board: "b" },
  {
    type: "snapshot",
    board: "b",
    epoch: "e1",
    rev: 7,
    part: 1,
    parts: 2,
    elements: [box],
    blocks: [block],
    files: { f1: { hash: "a".repeat(64), mime: "image/png", size: 10 } },
    comments: [],
  },
  {
    type: "delta",
    board: "b",
    rev: 8,
    from: 7,
    tx: { id: "t1", client: "install-2", actor: { kind: "human", name: "A" } },
    elements: [box],
    blocks: [{ id: "flow", block: null }],
    files: {},
    comments: [],
  },
  { type: "delta", board: "b", rev: 12, from: 7, tx: null, elements: [], blocks: [], files: {}, comments: [] },
  { type: "delta", board: "b", rev: 12, from: 12, tx: null, elements: [], blocks: [], files: {}, comments: [] },
  {
    type: "ack",
    board: "b",
    id: "t1",
    rev: 8,
    results: [{ status: "rebased", id: "box", overwrote: ["x"] }],
    elements: [box],
    blocks: [],
    duplicate: true,
  },
  { type: "nack", board: "b", id: "t1", code: "precondition_failed", message: "board moved", retryable: false, rev: 9 },
  { type: "presence", board: "b", session: "s2", client, cursor: { x: 1, y: 1 } },
  { type: "presence", board: "b", session: "s2", client, left: true },
  { type: "camera", board: "b", x: 0, y: 0, zoom: 1 },
  { type: "history", board: "b", canUndo: true, canRedo: false },
  {
    type: "history",
    board: "b",
    canUndo: true,
    canRedo: false,
    error: "Undo exceeds the message limit",
    skip: { direction: "undo", guard: "guard" },
  },
  { type: "ping" },
];

describe("client messages", () => {
  test("every valid example parses", () => {
    for (const m of validClient) {
      expect(clientMessageProblems(m), JSON.stringify(m)).toEqual([]);
      expect(parseClientMessage(JSON.stringify(m))).toEqual({ ok: true, msg: m });
    }
  });

  const invalid: [string, unknown, RegExp][] = [
    ["not an object", [1], /JSON object/],
    ["unknown type", { type: "subscribe", board: "b" }, /unknown message type/],
    ["hello without protocol", { type: "hello", client }, /protocol/],
    ["hello without client id", { type: "hello", protocol: 2, client: { kind: "web" } }, /client\.id/],
    ["hello with a bad kind", { type: "hello", protocol: 2, client: { id: "c", kind: "Web App" } }, /client\.kind/],
    ["hello with too many caps", { type: "hello", protocol: 2, client, caps: Array(33).fill("x") }, /caps/],
    ["sub with a bad board", { type: "sub", board: "../etc" }, /board/],
    ["sub with a bad since", { type: "sub", board: "b", since: { epoch: "e", rev: -1 } }, /since/],
    ["tx without id", { type: "tx", board: "b", ops: [{ op: "delete", ids: ["x"] }] }, /id/],
    ["tx with a long id", { type: "tx", board: "b", id: "x".repeat(129), ops: [{ op: "delete", ids: ["x"] }] }, /id/],
    ["tx without ops", { type: "tx", board: "b", id: "t", ops: [] }, /ops/],
    [
      "tx with a bad ifRev",
      { type: "tx", board: "b", id: "t", ifRev: 1.5, ops: [{ op: "delete", ids: ["x"] }] },
      /ifRev/,
    ],
    ["presence with a bad cursor", { type: "presence", board: "b", cursor: { x: "1", y: 2 } }, /cursor/],
    ["presence with zero zoom", { type: "presence", board: "b", viewport: { x: 0, y: 0, zoom: 0 } }, /viewport/],
    ["presence selecting too much", { type: "presence", board: "b", selection: Array(1001).fill("a") }, /selection/],
    ["undo without board", { type: "undo" }, /board/],
    ["history.skip without guard", { type: "history.skip", board: "b", direction: "undo" }, /guard/],
    [
      "history.skip with a bad direction",
      { type: "history.skip", board: "b", direction: "both", guard: "g" },
      /direction/,
    ],
    [
      "history.skip with a long guard",
      { type: "history.skip", board: "b", direction: "redo", guard: "g".repeat(129) },
      /guard/,
    ],
    ["ping with a bad t", { type: "ping", t: "now" }, /t:/],
  ];
  for (const [name, value, why] of invalid)
    test(`rejects ${name}`, () => {
      const problems = clientMessageProblems(value);
      expect(problems.join("; ")).toMatch(why);
      const parsed = parseClientMessage(JSON.stringify(value));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.code).toBe("bad_message");
    });

  const badOps: [string, unknown, RegExp][] = [
    ["an unknown op", [{ op: "move" }], /unknown op/],
    ["an incomplete element", [{ op: "create", element: { id: "x", type: "rectangle" } }], /create/],
    ["setting the clock", [{ op: "set", id: "x", fields: { version: 9 } }], /cannot set version/],
    ["a bad base", [{ op: "set", id: "x", fields: {}, base: { version: "1" } }], /base/],
  ];
  for (const [name, ops, why] of badOps)
    test(`a tx with ${name} parses as an envelope; opsProblem names it (the engine nacks it invalid)`, () => {
      expect(parseClientMessage(JSON.stringify({ type: "tx", board: "b", id: "t", ops })).ok).toBe(true);
      expect(opsProblem(ops)).toMatch(why);
    });

  test("non-JSON is bad_message; over 4 MB is too_large", () => {
    expect(parseClientMessage("{nope")).toMatchObject({ ok: false, code: "bad_message" });
    const big = JSON.stringify({ type: "ping", pad: "x".repeat(MAX_MESSAGE_BYTES) });
    expect(parseClientMessage(big)).toMatchObject({ ok: false, code: "too_large" });
    expect(parseClientMessage(new TextEncoder().encode(big))).toMatchObject({ ok: false, code: "too_large" });
    // Multi-byte text is measured in UTF-8 bytes, not characters.
    const wide = JSON.stringify({ type: "ping", pad: "é".repeat(MAX_MESSAGE_BYTES / 2 + 10) });
    expect(wide.length < MAX_MESSAGE_BYTES).toBe(true);
    expect(parseClientMessage(wide)).toMatchObject({ ok: false, code: "too_large" });
  });

  test("a tx with too many ops parses, so the engine can nack it too_large by id", () => {
    const ops = Array.from({ length: MAX_OPS + 1 }, () => ({ op: "delete", ids: ["x"] }));
    expect(parseClientMessage(JSON.stringify({ type: "tx", board: "b", id: "t", ops })).ok).toBe(true);
  });
});

describe("server messages", () => {
  test("every valid example passes", () => {
    for (const m of validServer) expect(serverMessageProblems(m), JSON.stringify(m)).toEqual([]);
  });

  const snapshot = validServer.find((m) => m.type === "snapshot") as Record<string, unknown>;
  const delta = validServer.find((m) => m.type === "delta") as Record<string, unknown>;
  test("additive server comment fields pass without relaxing comment writes", () => {
    const message = { id: "m", created: 1, text: "hello", links: [], author: { extra: 1 }, extra: true };
    const thread = { id: "c", created: 1, resolved: false, ids: [], messages: [message], extra: true };
    expect(serverMessageProblems({ ...delta, comments: [thread, { id: "d", deleted: true, extra: true }] })).toEqual([]);
    expect(opsProblem([{ op: "comment.put", thread }])).not.toBeNull();
    expect(serverMessageProblems({ ...delta, comments: [{ ...thread, messages: [] }] })).not.toEqual([]);
  });
  const invalid: [string, unknown, RegExp][] = [
    ["welcome with an unknown role", { ...validServer[0], role: "admin" }, /role/],
    ["error with an unknown code", { type: "error", code: "oops", message: "" }, /code/],
    ["bad discussion", { ...snapshot, comments: [{ id: "bad" }] }, /comments/],
    ["snapshot part beyond parts", { ...snapshot, part: 3 }, /part/],
    [
      "snapshot part over 500 elements",
      { ...snapshot, elements: Array(SNAPSHOT_PART_ELEMENTS + 1).fill(box) },
      /at most 500/,
    ],
    ["snapshot with an invalid element", { ...snapshot, elements: [{ id: "x" }] }, /elements\[0\]/],
    ["snapshot with a bad file", { ...snapshot, files: { f: { hash: 1 } } }, /files\.f/],
    ["live delta that skips a revision", { ...delta, from: 6 }, /from = rev - 1/],
    ["delta going backwards", { ...delta, from: 9 }, /from <= rev/],
    ["live delta that moves no revision", { ...delta, from: 8 }, /from = rev - 1/],
    ["delta with a bad block change", { ...delta, blocks: [{ id: "flow", block: { id: "flow" } }] }, /blocks\[0\]/],
    [
      "ack with an unknown status",
      { type: "ack", board: "b", id: "t", rev: 1, results: [{ status: "done", id: "x" }], elements: [], blocks: [] },
      /results\[0\]/,
    ],
    [
      "nack with an unknown code",
      { type: "nack", board: "b", id: "t", code: "nope", message: "", retryable: false },
      /code/,
    ],
    ["nack without retryable", { type: "nack", board: "b", id: "t", code: "invalid", message: "" }, /retryable/],
    ["presence without session", { type: "presence", board: "b", client }, /session/],
    ["history without flags", { type: "history", board: "b" }, /canUndo/],
    [
      "history with a non-text error",
      { type: "history", board: "b", canUndo: true, canRedo: false, error: 413 },
      /error/,
    ],
    [
      "history with an empty skip guard",
      {
        type: "history",
        board: "b",
        canUndo: true,
        canRedo: false,
        error: "Too large",
        skip: { direction: "undo", guard: "" },
      },
      /skip\.guard/,
    ],
    ["unknown type", { type: "scene", board: "b" }, /unknown message type/],
  ];
  for (const [name, value, why] of invalid)
    test(`rejects ${name}`, () => expect(serverMessageProblems(value).join("; ")).toMatch(why));
});

test("nack codes say which are retryable", () => {
  expect(NACK_CODES.filter((c) => RETRYABLE_NACKS.has(c))).toEqual(["unavailable", "internal"]);
});

test("snapshots split into parts of at most 500 elements, always at least one part", () => {
  expect(snapshotParts([])).toEqual([[]]);
  expect(snapshotParts(Array(1001).fill(0)).map((p) => p.length)).toEqual([500, 500, 1]);
});
