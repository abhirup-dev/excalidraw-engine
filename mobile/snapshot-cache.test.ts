import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import type { restoreElements as restore } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { EditorApi, EditorAppState, EditorElement } from "../client/excalidraw-binding";
import { outboxKey } from "../client/outbox";
import { IndexedDbStorage } from "../client/outbox-idb";
import type { BoardState, SessionStatus, SocketLike } from "../client/session";
import { snapshot } from "../client/snapshot-cache";
import { connectBoard } from "../client/web-board";
import type { CanonicalElement } from "../src/protocol/index";

function sampleRect(id: string, x = 0): CanonicalElement {
  return {
    id,
    type: "rectangle",
    x,
    y: 0,
    width: 100,
    height: 60,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: "a0",
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
  };
}

async function until(check: () => unknown, label: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test("a slow HTTP snapshot yields to socket sync without aborting a healthy transfer", async () => {
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      signal = request.signal;
      await release.promise;
      return Response.json({ rev: 1 });
    },
  });
  try {
    expect(await snapshot(server.url)).toBeUndefined();
    await Bun.sleep(50);
    expect(signal?.aborted).toBe(false);
  } finally {
    release.resolve();
    await server.stop();
  }
}, 10_000);

test("snapshot cache never renders unvalidated entries when offline or after 404/410 and ignores malformed cache records", async () => {
  const idb = new IDBFactory();
  const origIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: idb });

  let mode: "ok" | "304" | "404" | "410" = "ok";
  const seenIfNoneMatch: (string | null)[] = [];
  const sample: BoardState = {
    epoch: "ep-1",
    rev: 5,
    elements: [sampleRect("cached-box", 12)],
    blocks: [],
    files: {},
    comments: [],
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seenIfNoneMatch.push(req.headers.get("if-none-match"));
      if (mode === "304") return new Response(null, { status: 304 });
      if (mode === "404") return new Response("not found", { status: 404 });
      if (mode === "410") return new Response("archived", { status: 410 });
      return Response.json(sample);
    },
  });
  const url = new URL("/v2/boards/demo/snapshot", server.url);

  try {
    // 200 warms the cache.
    expect(await snapshot(url)).toEqual(sample);
    await Bun.sleep(20);

    // 304 returns the validated cached entry and sends the exact ETag.
    mode = "304";
    expect(await snapshot(url)).toEqual(sample);
    expect(seenIfNoneMatch.at(-1)).toBe('W/"ep-1:5"');

    // 404 and 410 never return unvalidated cached entries.
    mode = "404";
    expect(await snapshot(url)).toBeUndefined();
    mode = "410";
    expect(await snapshot(url)).toBeUndefined();

    // Seed a malformed entry for another board: never sends a bogus If-None-Match header.
    const badUrl = new URL("/v2/boards/corrupt/snapshot", server.url);
    await new Promise<void>((resolve, reject) => {
      const open = idb.open("agentboards-snapshots", 1);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction("boards", "readwrite");
        tx.objectStore("boards").put({ rev: "bad" }, badUrl.href);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
    mode = "ok";
    await snapshot(badUrl);
    expect(seenIfNoneMatch.at(-1)).toBeNull();

    // Stop server (offline): never returns unvalidated cached entry and never rejects.
    await server.stop(true);
    expect(await snapshot(url)).toBeUndefined();
  } finally {
    await server.stop(true).catch(() => {});
    if (origIdb) Object.defineProperty(globalThis, "indexedDB", origIdb);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  }
});

class ScriptedBoardSocket implements SocketLike {
  readyState = 0;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  constructor(
    private readonly online: () => boolean,
    private readonly epoch: string,
  ) {
    queueMicrotask(() => {
      if (this.readyState === 3) return;
      if (!this.online()) {
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: "" });
        return;
      }
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(data: string) {
    const msg = JSON.parse(data) as { type: string; board?: string };
    if (msg.type === "hello") {
      this.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          protocol: 2,
          server: { version: "test", instance: "i1" },
          session: "s1",
          role: "owner",
          caps: [],
        }),
      });
    } else if (msg.type === "sub" && msg.board) {
      this.onmessage?.({
        data: JSON.stringify({
          type: "snapshot",
          board: msg.board,
          epoch: this.epoch,
          rev: 1,
          part: 1,
          parts: 1,
          elements: [],
          blocks: [],
          files: {},
          comments: [],
        }),
      });
    }
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

class MinimalEditor implements EditorApi {
  elements: readonly EditorElement[] = [];
  state: EditorAppState = {};
  getSceneElementsIncludingDeleted() {
    return this.elements;
  }
  getSceneElements() {
    return this.elements.filter((e) => !e.isDeleted);
  }
  getAppState() {
    return { selectedElementIds: {}, ...this.state };
  }
  onChange() {
    return () => {};
  }
  updateScene(scene: { elements?: readonly EditorElement[] }) {
    if (scene.elements) this.elements = scene.elements;
  }
  getFiles() {
    return {};
  }
  addFiles() {}
}

test("connectBoard shows exact-address offline notice with pending count and clears it on reconnect without clobbering recovery notice", async () => {
  const board = "web-board-offline-notice";
  const engineUrl = "ws://board-a.test:3077/v2";

  let online = false;
  const idb = new IDBFactory();
  const store = new Map<string, string>();
  const ToggleWebSocket = new Proxy(ScriptedBoardSocket, {
    construct() {
      return new ScriptedBoardSocket(() => online, "new-epoch");
    },
  });
  const replacements: Record<string, unknown> = {
    indexedDB: idb,
    WebSocket: ToggleWebSocket,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    window: {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
    },
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
  };
  const originals = Object.keys(replacements).map(
    (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const,
  );
  for (const [k, v] of Object.entries(replacements))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });

  try {
    // Seed pending edit for board-a/board from an older epoch.
    const key = outboxKey(engineUrl, board);
    const seed = new IndexedDbStorage();
    const box = await seed.claim(key);
    box.add({ id: "old-epoch-tx", ops: [{ op: "create", element: sampleRect("stale", 5) }] }, "stale-epoch");
    await box.flush();
    await box.close();
    seed.close();

    // Same board ID on another host shows unavailable notice WITHOUT pending count.
    const otherNotices: string[] = [];
    const otherStatuses: SessionStatus[] = [];
    const otherConn = connectBoard({
      api: new MinimalEditor() as unknown as ExcalidrawImperativeAPI,
      board,
      socketUrl: `ws://other-host.test:3077/v2/boards/${board}/discussion`,
      fit: () => {},
      notice: (m) => otherNotices.push(m),
      loading: Promise.resolve(undefined),
      report: (s) => otherStatuses.push(s),
      restoreElements: ((els: readonly unknown[]) => els) as unknown as typeof restore,
      version: "test",
    });
    await until(() => otherStatuses.some((s) => s.state === "offline"), "other host offline");
    expect(otherStatuses.at(-1)).toMatchObject({ state: "offline", rev: null, pending: 0 });
    expect(otherNotices.at(-1)).toBe("Board unavailable offline. Reconnect to load this board.");
    otherConn.stop();

    // Exact board address shows 1 pending change saved, then preserves recovery notice on reconnect.
    const notices: string[] = [];
    const statuses: SessionStatus[] = [];
    const conn = connectBoard({
      api: new MinimalEditor() as unknown as ExcalidrawImperativeAPI,
      board,
      socketUrl: `${engineUrl}/boards/${board}/discussion`,
      fit: () => {},
      notice: (m) => notices.push(m),
      loading: Promise.resolve(undefined),
      report: (s) => statuses.push(s),
      restoreElements: ((els: readonly unknown[]) => els) as unknown as typeof restore,
      version: "test",
    });
    await until(() => statuses.some((s) => s.state === "offline"), "target offline");
    expect(notices.at(-1)).toContain("1 pending change saved");

    online = true;
    await until(() => statuses.at(-1)?.state === "live" && statuses.at(-1)?.pending === 0, "reconnected live");
    await until(() => notices.some((m) => m.includes("Board history changed")), "recovery notice preserved");
    expect(notices.at(-1)).toContain("Board history changed");
    conn.stop();

    // Empty-outbox offline notice clears cleanly to "" upon reconnect.
    online = false;
    const notices2: string[] = [];
    const statuses2: SessionStatus[] = [];
    const conn2 = connectBoard({
      api: new MinimalEditor() as unknown as ExcalidrawImperativeAPI,
      board,
      socketUrl: `${engineUrl}/boards/${board}/discussion`,
      fit: () => {},
      notice: (m) => notices2.push(m),
      loading: Promise.resolve(undefined),
      report: (s) => statuses2.push(s),
      restoreElements: ((els: readonly unknown[]) => els) as unknown as typeof restore,
      version: "test",
    });
    await until(() => statuses2.some((s) => s.state === "offline"), "empty offline");
    expect(notices2.at(-1)).toBe("Board unavailable offline. Reconnect to load this board.");
    online = true;
    await until(() => statuses2.at(-1)?.state === "live", "empty reconnected");
    expect(notices2.at(-1)).toBe("");
    conn2.stop();
  } finally {
    for (const [k, d] of originals) {
      if (d) Object.defineProperty(globalThis, k, d);
      else Reflect.deleteProperty(globalThis, k);
    }
  }
});
