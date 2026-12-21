import { afterAll, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { browserSession, editingBlocked } from "../client/browser-session.ts";
import {
  type EditorApi,
  type EditorAppState,
  type EditorElement,
  ExcalidrawBinding,
} from "../client/excalidraw-binding.ts";
import { outboxKey } from "../client/outbox.ts";
import { IndexedDbStorage } from "../client/outbox-idb.ts";
import type { BoardState, SessionStatus, SocketLike } from "../client/session.ts";
import { rect, startEngine, until } from "./support/v2-engine.ts";

const engine = startEngine();
afterAll(engine.stop);

class TestEditor implements EditorApi {
  elements: readonly EditorElement[] = [];
  state: EditorAppState = {};
  private readonly listeners = new Set<() => void>();
  getSceneElementsIncludingDeleted() {
    return this.elements;
  }
  getAppState() {
    return { selectedElementIds: {}, ...this.state };
  }
  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  updateScene(scene: { elements?: readonly EditorElement[] }) {
    if (scene.elements) this.elements = scene.elements;
  }
  getFiles() {
    return {};
  }
  addFiles() {}
  edit(id: string, x: number) {
    this.elements = this.elements.map((el) => (el.id === id ? { ...el, x, version: el.version + 1 } : el));
    for (const l of this.listeners) l();
  }
  draw(el: EditorElement) {
    this.elements = [...this.elements, el];
    for (const l of this.listeners) l();
  }
}

class OfflineSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor() {
    queueMicrotask(() => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "" });
    });
  }
  send() {}
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function mockBrowserEnv(opts: { online?: () => boolean; idb?: InstanceType<typeof IDBFactory> } = {}) {
  const idb = opts.idb ?? new IDBFactory();
  const isOnline = opts.online ?? (() => true);
  const store = new Map<string, string>();
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  let visibilityState: "visible" | "hidden" = "visible";

  const RealWebSocket = globalThis.WebSocket;
  const ToggleWebSocket = new Proxy(RealWebSocket, {
    construct(_target, args) {
      return isOnline() ? new RealWebSocket(args[0] as string) : new OfflineSocket();
    },
  });

  const addListener = (map: Map<string, Set<(ev: unknown) => void>>, type: string, fn: (ev: unknown) => void) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };

  const mockDocument = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      addListener(docListeners, type, fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const mockWindow = {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      addListener(winListeners, type, fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
  };

  const replacements: Record<string, unknown> = {
    indexedDB: idb,
    WebSocket: ToggleWebSocket,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    document: mockDocument,
    window: mockWindow,
  };
  const originals = Object.keys(replacements).map(
    (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
  );
  for (const [k, v] of Object.entries(replacements))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });

  return {
    idb,
    hide() {
      visibilityState = "hidden";
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn({});
    },
    pagehide(persisted = false) {
      for (const fn of [...(winListeners.get("pagehide") ?? [])]) fn({ persisted });
    },
    restore() {
      for (const [k, d] of originals) {
        if (d) Object.defineProperty(globalThis, k, d);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

async function seedBoardWithCard(board: string) {
  const row = await engine.boards.lifecycle(board, "create");
  const seed = await fetch(`${engine.origin}/v2/boards/${board}/add`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Id": "seed" },
    body: JSON.stringify({
      id: "seed-rect",
      ifEpoch: row.epoch,
      ifRev: 0,
      element: rect("card", 10),
    }),
  });
  expect(seed.status).toBe(200);
  if (!row.epoch) throw new Error("expected board epoch");
  return row.epoch;
}

function openTestSession(opts: {
  board: string;
  editor: TestEditor;
  leases: { now: () => number; ttlMs: number; setInterval: () => number; clearInterval: () => void };
  statuses: SessionStatus[];
  recoveryIntervalMs?: number;
}) {
  return browserSession({
    url: engine.url,
    board: opts.board,
    kind: "web",
    version: "test",
    binding: new ExcalidrawBinding({ editor: opts.editor, coalesceMs: 0 }),
    loading: Promise.resolve(undefined),
    leases: opts.leases,
    ...(opts.recoveryIntervalMs !== undefined && { recoveryIntervalMs: opts.recoveryIntervalMs }),
    onStatus: (s) => opts.statuses.push(s),
    notice: () => {},
    fit: () => {},
  });
}

test("offline reopen within lease TTL shows pending count, blocks unknown-state edits, replays once on reconnect, and keeps second reconnect audit identical", async () => {
  const board = "offline-reopen-lease";
  const epoch = await seedBoardWithCard(board);
  let online = false;
  let now = 1000;
  const leases = { now: () => now, ttlMs: 15_000, setInterval: () => 0, clearInterval: () => {} };
  const env = mockBrowserEnv({ online: () => online });

  try {
    const priorStorage = new IndexedDbStorage();
    const key = outboxKey(engine.url, board);
    const priorBox = await priorStorage.claim(key, leases);
    priorBox.add({ id: "off-tx-1", ops: [{ op: "set", id: "card", fields: { x: 42 } }] }, epoch);
    priorBox.add({ id: "off-tx-2", ops: [{ op: "create", element: rect("added-offline", 90) }] }, epoch);
    await priorBox.flush();

    now = 4000;
    const editor = new TestEditor();
    const statuses: SessionStatus[] = [];
    const reopened = openTestSession({ board, editor, leases, statuses, recoveryIntervalMs: 25 });

    await until(
      () => statuses.some((s) => s.state === "offline" && s.pending === 2 && s.rev === null),
      "offline reopen shows 2 pending edits before lease expiry",
    );
    const offlineStatus = statuses.at(-1);
    expect(offlineStatus).toMatchObject({ state: "offline", rev: null, pending: 2 });
    expect(offlineStatus ? editingBlocked(offlineStatus) : false).toBe(true);

    editor.draw(rect("spurious", 1) as unknown as EditorElement);
    expect(await new IndexedDbStorage().pendingCount(key)).toBe(2);

    online = true;
    now = 20_000;
    await until(
      () => statuses.at(-1)?.state === "live" && statuses.at(-1)?.pending === 0 && statuses.at(-1)?.rev === 3,
      "reconnected, replayed once, and cleared pending",
    );
    expect(editor.elements.find((e) => e.id === "card")?.x).toBe(42);
    expect(editor.elements.find((e) => e.id === "added-offline")?.x).toBe(90);
    expect(await new IndexedDbStorage().pendingCount(key)).toBe(0);

    const audit1 = await (await fetch(`${engine.origin}/v2/boards/${board}/log`)).text();
    expect((JSON.parse(audit1).entries as { txId: string }[]).map((e) => e.txId)).toEqual([
      "seed-rect",
      "off-tx-1",
      "off-tx-2",
    ]);
    reopened.stop();

    const statuses2: SessionStatus[] = [];
    const second = openTestSession({ board, editor: new TestEditor(), leases, statuses: statuses2 });
    await until(() => statuses2.at(-1)?.state === "live", "second reconnect live");
    await Bun.sleep(40);
    expect(statuses2.at(-1)).toMatchObject({ state: "live", pending: 0, rev: 3 });
    expect(await (await fetch(`${engine.origin}/v2/boards/${board}/log`)).text()).toBe(audit1);

    second.stop();
    priorStorage.close();
  } finally {
    env.restore();
  }
});

test("pending count is strictly scoped to exact board URL (empty outbox and same board ID on another host stay 0)", async () => {
  const env = mockBrowserEnv({ online: () => false });
  const now = 1000;
  const leases = { now: () => now, ttlMs: 15_000, setInterval: () => 0, clearInterval: () => {} };

  try {
    const hostA = "ws://host-a.test:3077/v2";
    const hostB = "ws://host-b.test:3077/v2";
    const storage = new IndexedDbStorage();
    const boxA = await storage.claim(outboxKey(hostA, "shared-id"), leases);
    boxA.add({ id: "a-1", ops: [{ op: "create", element: rect("x1") }] }, "epoch-a");
    boxA.add({ id: "a-2", ops: [{ op: "create", element: rect("x2") }] }, "epoch-a");
    await boxA.flush();
    await boxA.close();
    storage.close();

    const reader = new IndexedDbStorage();
    expect(await reader.pendingCount(outboxKey(hostA, "shared-id"))).toBe(2);
    expect(await reader.pendingCount(outboxKey(hostB, "shared-id"))).toBe(0);
    expect(await reader.pendingCount(outboxKey(hostA, "empty-board"))).toBe(0);
    reader.close();

    const statusesB: SessionStatus[] = [];
    const sessionB = browserSession({
      url: hostB,
      board: "shared-id",
      kind: "web",
      version: "test",
      binding: new ExcalidrawBinding({ editor: new TestEditor(), coalesceMs: 0 }),
      loading: Promise.resolve(undefined),
      leases,
      onStatus: (s) => statusesB.push(s),
      notice: () => {},
      fit: () => {},
    });
    await until(() => statusesB.some((s) => s.state === "offline"), "host-b offline");
    expect(statusesB.at(-1)).toMatchObject({ state: "offline", rev: null, pending: 0 });
    sessionB.stop();

    const statusesEmpty: SessionStatus[] = [];
    const sessionEmpty = browserSession({
      url: hostA,
      board: "empty-board",
      kind: "web",
      version: "test",
      binding: new ExcalidrawBinding({ editor: new TestEditor(), coalesceMs: 0 }),
      loading: Promise.resolve(undefined),
      leases,
      onStatus: (s) => statusesEmpty.push(s),
      notice: () => {},
      fit: () => {},
    });
    await until(() => statusesEmpty.some((s) => s.state === "offline"), "empty board offline");
    expect(statusesEmpty.at(-1)).toMatchObject({ state: "offline", rev: null, pending: 0 });
    sessionEmpty.stop();

    // Host A's edits remain preserved in IndexedDB.
    const verify = new IndexedDbStorage();
    expect(await verify.pendingCount(outboxKey(hostA, "shared-id"))).toBe(2);
    verify.close();
  } finally {
    env.restore();
  }
});

test("early pending status is reported immediately even while HTTP snapshot loading is still hanging", async () => {
  const env = mockBrowserEnv({ online: () => false });
  const never = new Promise<BoardState | undefined>(() => {});
  try {
    const key = outboxKey("ws://hang.test:3077/v2", "slow");
    const s = new IndexedDbStorage();
    const box = await s.claim(key);
    box.add({ id: "early-1", ops: [{ op: "create", element: rect("e1") }] }, "ep");
    await box.flush();
    await box.close();
    s.close();

    const statuses: SessionStatus[] = [];
    const session = browserSession({
      url: "ws://hang.test:3077/v2",
      board: "slow",
      kind: "web",
      version: "test",
      binding: new ExcalidrawBinding({ editor: new TestEditor(), coalesceMs: 0 }),
      loading: never,
      onStatus: (st) => statuses.push(st),
      notice: () => {},
      fit: () => {},
    });

    await until(() => statuses.length > 0, "early pending status emitted before loading resolves");
    expect(statuses[0]).toMatchObject({ state: "connecting", rev: null, pending: 1 });
    expect(session.status).toMatchObject({ state: "connecting", rev: null, pending: 1 });

    // Stopping while opts.loading is still pending releases the claimed slot immediately.
    session.stop();
    await Bun.sleep(20);
    const reclaim = new IndexedDbStorage();
    const reclaimed = await reclaim.claim(key);
    expect(reclaimed.key).toBe(key);
    expect(reclaimed.list().map((tx) => tx.id)).toEqual(["early-1"]);
    await reclaimed.close();
    reclaim.close();
  } finally {
    env.restore();
  }
});

test("visibilitychange hidden and pagehide flush coalesced drafts to IndexedDB and release lease cleanly", async () => {
  const board = "flush-drafts";
  await engine.boards.lifecycle(board, "create");
  const env = mockBrowserEnv({ online: () => true });
  const now = 1000;
  const leases = { now: () => now, ttlMs: 15_000, setInterval: () => 0, clearInterval: () => {} };

  try {
    const editor = new TestEditor();
    const statuses: SessionStatus[] = [];
    browserSession({
      url: engine.url,
      board,
      kind: "web",
      version: "test",
      // Long coalesce window so the edit would be lost without visibilitychange/pagehide flush.
      binding: new ExcalidrawBinding({ editor, coalesceMs: 10_000 }),
      loading: Promise.resolve(undefined),
      leases,
      onStatus: (s) => statuses.push(s),
      notice: () => {},
      fit: () => {},
    });

    await until(() => statuses.at(-1)?.state === "live", "session live");
    editor.draw(rect("bg-draft", 55) as unknown as EditorElement);
    expect(statuses.at(-1)?.pending).toBe(0);

    // Backgrounding flushes the coalesced edit immediately without stopping the session.
    env.hide();
    await until(() => engine.boards.read(board).shorthandElements().some((e) => e.id === "bg-draft"), "flushed on hide");

    // Another coalesced edit followed by pagehide (unload) flushes and releases the lease immediately.
    editor.draw(rect("unload-draft", 77) as unknown as EditorElement);
    env.pagehide(false);
    await Bun.sleep(40);

    // Slot 0 can be reclaimed immediately before the 15s TTL because pagehide closed the outbox cleanly.
    const key = outboxKey(engine.url, board);
    const check = new IndexedDbStorage();
    const next = await check.claim(key, leases);
    expect(next.key).toBe(key);
    const savedOnServer = engine.boards.read(board).shorthandElements().some((e) => e.id === "unload-draft");
    const savedInOutbox = next.list().some((t) => t.ops.some((o) => o.op === "create" && o.element.id === "unload-draft"));
    expect(savedOnServer || savedInOutbox).toBe(true);
    await next.close();
    check.close();
  } finally {
    env.restore();
  }
});

test("unknown op types in persisted IndexedDB rows do not break claim or pendingCount", async () => {
  const idb = new IDBFactory();
  const storage = new IndexedDbStorage("unknown-op-test", idb);
  const key = outboxKey("ws://host/v2", "future");
  await storage.putTx(key, 1, { id: "future-tx", ops: [{ op: "future.op" } as never] });
  expect(await storage.pendingCount(key)).toBe(1);
  const box = await storage.claim(key);
  expect(box.list().map((t) => t.id)).toEqual(["future-tx"]);
  await box.close();
  storage.close();
});
