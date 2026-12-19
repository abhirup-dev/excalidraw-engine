// The shared v2 client session (client/session.ts): connect, backoff, subscribe with since, gap detection and the
// standard status object, against an in-process engine and against a scripted fake socket.
import { afterAll, expect, test } from "bun:test";
import {
  type BoardState,
  type Delta,
  Session,
  type SessionOptions,
  type SessionStatus,
  type SocketLike,
  type Timers,
} from "../client/session.ts";
import { prepareElements } from "../src/board/editor-scene.ts";
import { complete } from "../src/core/ingest.ts";
import type { CanonicalElement } from "../src/protocol/index.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { type SocketData, sidecarFetch } from "../src/sidecar/http.ts";
import { V2Server } from "../src/sidecar/v2.ts";

const boards = new Registry((raw) => prepareElements(raw));
const v2 = new V2Server(boards, { version: "test", instance: "instance-1" });
const server = Bun.serve<SocketData>({
  hostname: "127.0.0.1",
  port: 0,
  fetch: sidecarFetch(boards, "", () => {}),
  websocket: {
    open: (ws) => (ws.data?.v2 ? v2.open(ws) : undefined),
    message: (ws, d) => (ws.data?.v2 ? void v2.message(ws, typeof d === "string" ? d : new Uint8Array(d)) : undefined),
    close: (ws) => (ws.data?.v2 ? v2.close(ws) : undefined),
  },
});
afterAll(() => server.stop(true));
const url = `ws://127.0.0.1:${server.port}/v2`;

const rect = (id: string, x = 0) =>
  complete({ id, type: "rectangle", x, y: 0, width: 20, height: 20 }, 1) as unknown as CanonicalElement;

async function until<T>(read: () => T | undefined | false, what: string, ms = 8000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    const v = read();
    if (v) return v;
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

/** A session against the in-process engine that records what it hears and keeps the client's element copy. */
function client(board: string, extra: Partial<SessionOptions> = {}) {
  const seen = { snapshots: [] as BoardState[], deltas: [] as Delta[], statuses: [] as SessionStatus[] };
  const elements = new Map<string, CanonicalElement>();
  const sockets: WebSocket[] = [];
  const s = new Session({
    url,
    board,
    client: { id: `c-${crypto.randomUUID()}`, kind: "web" },
    backoff: { initialMs: 20, maxMs: 100, jitter: 0 },
    socket: (u) => {
      const ws = new WebSocket(u);
      sockets.push(ws);
      return ws as unknown as SocketLike;
    },
    onSnapshot: (st) => {
      seen.snapshots.push(st);
      elements.clear();
      for (const e of st.elements) elements.set(e.id, e);
    },
    onDelta: (d) => {
      seen.deltas.push(d);
      for (const e of d.elements) elements.set(e.id, e);
    },
    onAck: (a) => {
      for (const e of a.elements) elements.set(e.id, e);
    },
    onStatus: (st) => seen.statuses.push(st),
    ...extra,
  });
  return { s, seen, elements, sockets, live: () => until(() => s.status.state === "live", `${board} live`) };
}

test("connects, syncs from a snapshot, sends a transaction and goes pending then live; others get the delta", async () => {
  const a = client("cs-basic");
  const b = client("cs-basic");
  a.s.start();
  b.s.start();
  await a.live();
  await b.live();
  expect(a.seen.statuses.map((x) => x.state).slice(0, 3)).toEqual(["connecting", "syncing", "live"]);
  expect(a.s.status).toMatchObject({ board: "cs-basic", rev: 0, pending: 0, role: "owner", detail: null });
  expect(a.s.status.server).toEqual({ version: "test", instance: "instance-1" });

  a.s.transact([{ op: "create", element: rect("box") }], { id: "t-1" });
  expect(a.s.status).toMatchObject({ state: "pending", pending: 1 });
  await a.live();
  expect(a.s.status.rev).toBe(1);
  await until(() => b.s.status.rev === 1, "b sees rev 1");
  expect(b.elements.get("box")?.x).toBe(0);
  expect(b.seen.deltas.at(-1)?.tx?.id).toBe("t-1");
  a.s.stop();
  b.s.stop();
  expect(a.s.status.state).toBe("offline");
});

test("a large board arrives as several snapshot parts and is applied once, whole", async () => {
  const w = client("cs-big");
  w.s.start();
  await w.live();
  w.s.transact(Array.from({ length: 600 }, (_, i) => ({ op: "create" as const, element: rect(`r${i}`, i) })));
  await w.live();
  const r = client("cs-big");
  r.s.start();
  await r.live();
  expect(r.seen.snapshots).toHaveLength(1);
  expect(r.seen.snapshots[0]?.elements).toHaveLength(600);
  expect(r.elements.size).toBe(600);
  w.s.stop();
  r.s.stop();
});

test("restarting with a cached revision resumes with a delta instead of a snapshot", async () => {
  const w = client("cs-resume");
  w.s.start();
  await w.live();
  w.s.transact([{ op: "create", element: rect("a") }]);
  await w.live();
  const r = client("cs-resume");
  r.s.start();
  await r.live();
  const { epoch, rev } = r.s.status;
  r.s.stop();
  w.s.transact([{ op: "set", id: "a", fields: { x: 77 } }]);
  await w.live();

  // A new session (as after a page reload) given the cached position.
  const again = client("cs-resume", { since: { epoch: epoch as string, rev: rev as number } });
  again.s.start();
  await again.live();
  expect(again.seen.snapshots).toHaveLength(0);
  expect(again.seen.deltas).toHaveLength(1);
  expect(again.seen.deltas[0]).toMatchObject({ tx: null, from: 1, rev: 2 });
  expect(again.elements.get("a")?.x).toBe(77);
  w.s.stop();
  again.s.stop();
});

test("a dropped connection goes offline, reconnects with backoff, resumes, and resends queued transactions", async () => {
  const w = client("cs-drop");
  const c = client("cs-drop");
  w.s.start();
  c.s.start();
  await w.live();
  await c.live();
  (c.sockets.at(-1) as WebSocket).close();
  await until(() => c.s.status.state === "offline", "offline");
  expect(c.s.status.retryInMs).toBe(20);
  // While c is away: someone else writes, and c queues its own edit.
  w.s.transact([{ op: "create", element: rect("w") }]);
  await w.live();
  c.s.transact([{ op: "create", element: rect("mine") }], { id: "queued" });
  expect(c.s.status).toMatchObject({ state: "offline", pending: 1 });

  await c.live();
  expect(c.sockets).toHaveLength(2);
  expect(c.seen.snapshots).toHaveLength(1); // the reconnect resumed
  expect(c.seen.deltas.find((d) => d.tx === null)?.elements.map((e) => e.id)).toEqual(["w"]);
  expect(c.s.status.rev).toBe(2);
  expect(c.elements.has("mine")).toBe(true);
  await until(() => w.elements.has("mine"), "w sees the resent edit");
  w.s.stop();
  c.s.stop();
});

// ---- Scripted socket: exact control over what the engine says and when. ----

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  readonly sent: Record<string, unknown>[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  hear(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  last(type: string) {
    return this.sent.filter((m) => m.type === type).at(-1);
  }
}

class FakeTimers implements Timers {
  readonly pending = new Map<number, { fn: () => void; ms: number }>();
  private n = 0;
  set(fn: () => void, ms: number): unknown {
    this.pending.set(++this.n, { fn, ms });
    return this.n;
  }
  clear(h: unknown): void {
    this.pending.delete(h as number);
  }
  /** Runs the pending timer with the given delay. */
  fire(ms: number): void {
    for (const [k, t] of this.pending)
      if (t.ms === ms) {
        this.pending.delete(k);
        t.fn();
        return;
      }
    throw new Error(`no timer for ${ms}ms (have ${[...this.pending.values()].map((t) => t.ms)})`);
  }
  delays(): number[] {
    return [...this.pending.values()].map((t) => t.ms);
  }
}

function scripted(extra: Partial<SessionOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const timers = new FakeTimers();
  const deltas: Delta[] = [];
  const s = new Session({
    url: "ws://engine/v2",
    board: "b",
    client: { id: "me", kind: "web" },
    timers,
    random: () => 0.5, // no jitter
    socket: () => {
      const ws = new FakeSocket();
      sockets.push(ws);
      return ws;
    },
    onDelta: (d) => deltas.push(d),
    ...extra,
  });
  const ws = () => sockets.at(-1) as FakeSocket;
  /** Opens the current socket and plays welcome plus a one-part snapshot at `rev`. */
  const sync = (rev: number, role = "owner") => {
    ws().open();
    ws().hear({
      type: "welcome",
      protocol: 2,
      server: { version: "x", instance: "i" },
      session: "s1",
      role,
      caps: [],
    });
    ws().hear(snap(rev));
  };
  return { s, sockets, timers, deltas, ws, sync };
}
const snap = (rev: number, epoch = "e1") => ({
  type: "snapshot",
  board: "b",
  epoch,
  rev,
  part: 1,
  parts: 1,
  elements: [],
  blocks: [],
  files: {},
  comments: [],
});
const live = (from: number, id = `t${from}`) => ({
  type: "delta",
  board: "b",
  rev: from + 1,
  from,
  tx: { id, client: "other", actor: { kind: "human" } },
  elements: [],
  blocks: [],
  files: {},
  comments: [],
});

test("hello carries protocol, client, token and caps; sub carries since once a revision is known", () => {
  const t = scripted({ token: "tok", caps: ["server-undo"], since: { epoch: "e0", rev: 9 } });
  t.s.start();
  t.ws().open();
  expect(t.ws().sent[0]).toEqual({
    type: "hello",
    protocol: 2,
    client: { id: "me", kind: "web" },
    token: "tok",
    caps: ["server-undo"],
  });
  t.ws().hear({
    type: "welcome",
    protocol: 2,
    server: { version: "x", instance: "i" },
    session: "s",
    role: "edit",
    caps: [],
  });
  expect(t.ws().last("sub")).toEqual({ type: "sub", board: "b", since: { epoch: "e0", rev: 9 } });
});

test("a delta that skips revisions triggers a resubscribe from the last applied revision", () => {
  const t = scripted();
  t.s.start();
  t.sync(5);
  t.ws().hear(live(5));
  expect(t.s.status.rev).toBe(6);
  t.ws().hear(live(8)); // 7 and 8 were missed
  expect(t.ws().last("sub")).toEqual({ type: "sub", board: "b", since: { epoch: "e1", rev: 6 } });
  expect(t.s.status.state).toBe("syncing");
  // Live deltas before the resume answer are covered by it and dropped.
  t.ws().hear(live(9));
  expect(t.s.status.rev).toBe(6);
  t.ws().hear({ ...live(6), tx: null, rev: 10 });
  expect(t.s.status).toMatchObject({ state: "live", rev: 10 });
  expect(t.deltas.map((d) => d.rev)).toEqual([6, 10]);
  // An old delta is ignored; the next live one applies.
  t.ws().hear(live(9));
  t.ws().hear(live(10));
  expect(t.s.status.rev).toBe(11);
});

test("an ack that skips revisions also triggers a resubscribe; a duplicate ack never moves rev", () => {
  const t = scripted();
  t.s.start();
  t.sync(3);
  const id = t.s.transact([{ op: "delete", ids: ["x"] }]);
  expect(t.ws().last("tx")).toMatchObject({ type: "tx", board: "b", id });
  expect(t.s.status).toMatchObject({ state: "pending", pending: 1 });
  t.ws().hear({ type: "ack", board: "b", id, rev: 3, results: [], elements: [], blocks: [], duplicate: true });
  expect(t.s.status).toMatchObject({ state: "live", pending: 0, rev: 3 });
  const id2 = t.s.transact([{ op: "delete", ids: ["y"] }]);
  t.ws().hear({ type: "ack", board: "b", id: id2, rev: 6, results: [], elements: [], blocks: [] });
  expect(t.ws().last("sub")).toMatchObject({ since: { epoch: "e1", rev: 3 } });
});

test("reconnect delays grow exponentially to the cap and reset after a successful sync", () => {
  const t = scripted({ backoff: { initialMs: 100, maxMs: 1000, factor: 2 } });
  t.s.start();
  const seen: number[] = [];
  for (let i = 0; i < 6; i++) {
    t.ws().close(1006);
    expect(t.s.status.state).toBe("offline");
    const [d] = t.timers.delays().filter((ms) => ms !== 30_000);
    seen.push(d as number);
    expect(t.s.status.retryInMs).toBe(d as number);
    t.timers.fire(d as number);
    expect(t.s.status.state).toBe("connecting");
  }
  expect(seen).toEqual([100, 200, 400, 800, 1000, 1000]);
  t.sync(1);
  t.ws().close(1006);
  expect(t.s.status.retryInMs).toBe(100);
});

test("jitter scales the delay within the configured band", () => {
  const t = scripted({ random: () => 1, backoff: { initialMs: 1000, jitter: 0.2 } });
  t.s.start();
  t.ws().close(1006);
  expect(t.s.status.retryInMs).toBe(1200);
});

test("protocol_unsupported makes the session incompatible and stops reconnecting", () => {
  const t = scripted();
  t.s.start();
  t.ws().open();
  t.ws().hear({ type: "error", code: "protocol_unsupported", message: "no", min: 3, max: 4 });
  expect(t.s.status.state).toBe("incompatible");
  expect(t.s.status.detail).toContain("Update this app");
  expect(t.timers.delays()).toEqual([]);
  expect(() => t.s.transact([])).toThrow();
});

test("a view role is read-only: status says so and transactions are refused", () => {
  const t = scripted();
  t.s.start();
  t.sync(2, "view");
  expect(t.s.status).toMatchObject({ state: "read-only", role: "view" });
  expect(() => t.s.transact([{ op: "delete", ids: ["x"] }])).toThrow(/read-only/);
});

test("transactions queued before sync go out after it, in order, with their original ids", () => {
  const t = scripted();
  t.s.start();
  t.s.transact([{ op: "delete", ids: ["a"] }], { id: "one" });
  t.s.transact([{ op: "delete", ids: ["b"] }], { id: "two" });
  expect(t.s.status).toMatchObject({ state: "connecting", pending: 2 });
  t.sync(0);
  expect(
    t
      .ws()
      .sent.filter((m) => m.type === "tx")
      .map((m) => m.id),
  ).toEqual(["one", "two"]);
  expect(t.s.status.state).toBe("pending");
  // Dropped before the acks: both are resent on the next connection.
  t.ws().close(1006);
  t.timers.fire(t.s.status.retryInMs as number);
  t.sync(0);
  expect(
    t
      .ws()
      .sent.filter((m) => m.type === "tx")
      .map((m) => m.id),
  ).toEqual(["one", "two"]);
});

test("a precondition nack is a conflict; a retryable nack reconnects and resends", () => {
  const t = scripted();
  t.s.start();
  t.sync(4);
  const id = t.s.transact([{ op: "delete", ids: ["a"] }], { ifRev: 3 });
  t.ws().hear({
    type: "nack",
    board: "b",
    id,
    code: "precondition_failed",
    message: "rev is 4",
    retryable: false,
    rev: 4,
  });
  expect(t.s.status).toMatchObject({ state: "conflict", pending: 0, detail: "rev is 4" });
  t.s.resolveConflict();
  expect(t.s.status.state).toBe("live");

  const id2 = t.s.transact([{ op: "delete", ids: ["b"] }]);
  t.ws().hear({ type: "nack", board: "b", id: id2, code: "unavailable", message: "busy", retryable: true });
  expect(t.s.status).toMatchObject({ state: "offline", pending: 1 });
  t.timers.fire(t.s.status.retryInMs as number);
  t.sync(4);
  expect(t.ws().last("tx")).toMatchObject({ id: id2 });
});

test("pings are answered; silence for two ping intervals closes the socket and reconnects", () => {
  const t = scripted();
  t.s.start();
  t.sync(0);
  t.ws().hear({ type: "ping", t: 42 });
  expect(t.ws().last("pong")).toEqual({ type: "pong", t: 42 });
  const first = t.ws();
  t.timers.fire(30_000);
  expect(first.readyState).toBe(3);
  expect(t.s.status.state).toBe("offline");
});

test("a snapshot in a new epoch replaces the copy and says the epoch changed", () => {
  const epochs: boolean[] = [];
  const t = scripted({ since: { epoch: "old", rev: 50 }, onSnapshot: (_s, i) => epochs.push(i.epochChanged) });
  t.s.start();
  t.sync(2);
  expect(epochs).toEqual([true]);
  expect(t.s.status).toMatchObject({ epoch: "e1", rev: 2 });
});

test("invalid_board and unauthorized halt the session with the reason instead of retrying", () => {
  for (const code of ["invalid_board", "unauthorized"]) {
    const t = scripted();
    t.s.start();
    t.sync(1);
    t.ws().hear({ type: "error", code, message: "nope", board: "b" });
    expect(t.s.status).toMatchObject({ state: "offline", detail: `${code}: nope`, retryInMs: null });
    expect(t.ws().readyState).toBe(3);
    expect(t.timers.delays()).toEqual([]);
    t.s.start(); // the surface may try again (new token, another board)
    expect(t.sockets).toHaveLength(2);
  }
});
