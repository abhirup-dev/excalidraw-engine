import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { browserSession } from "../client/browser-session.ts";
import {
  type EditorApi,
  type EditorAppState,
  type EditorElement,
  ExcalidrawBinding,
} from "../client/excalidraw-binding.ts";
import { outboxKey } from "../client/outbox.ts";
import { IndexedDbStorage } from "../client/outbox-idb.ts";
import { type Ack, type Recovery, Session, type SessionStatus, type SocketLike } from "../client/session.ts";
import type { CanonicalElement } from "../src/protocol/index.ts";
import { rect, until } from "./support/v2-engine.ts";

class Editor implements EditorApi {
  elements: readonly EditorElement[] = [];
  state: EditorAppState = {};
  listener: (() => void) | undefined;
  getSceneElementsIncludingDeleted() {
    return this.elements;
  }
  getAppState() {
    return this.state;
  }
  onChange(listener: () => void) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }
  updateScene({ elements }: { elements: readonly EditorElement[] }) {
    this.elements = elements;
  }
  getFiles() {
    return {};
  }
  addFiles() {}
  edit(id: string, x: number) {
    this.elements = this.elements.map((el) => (el.id === id ? { ...el, x, version: el.version + 1 } : el));
    this.listener?.();
  }
}

const url = "ws://engine/v2";
const board = "board";
const key = outboxKey(url, board);
const scene = { board, blocks: [], files: {}, comments: [] };

class ScriptedSocket implements SocketLike {
  readyState = 1;
  onopen: SocketLike["onopen"] = null;
  onclose = null;
  onerror = null;
  onmessage: SocketLike["onmessage"] = null;
  readonly frames: { type: string; id?: string }[] = [];

  send(data: string) {
    this.frames.push(JSON.parse(data));
  }
  close() {}
  hear(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  welcome() {
    this.onopen?.({});
    this.hear({
      type: "welcome",
      protocol: 2,
      server: { version: "x", instance: "x" },
      role: "owner",
      session: "s",
      caps: [],
    });
  }
  snapshot(epoch: string, elements: CanonicalElement[]) {
    this.hear({ ...scene, type: "snapshot", epoch, part: 1, parts: 1, rev: 1, elements });
  }
}

test("coalesced and mid-gesture edits at an epoch rollover reach IndexedDB recovery", async () => {
  const storage = new IndexedDbStorage("epoch-recovery", new IDBFactory());
  const box = await storage.claim(key);
  const editor = new Editor();
  const binding = new ExcalidrawBinding({ editor, coalesceMs: 100, timers: { set: () => 1, clear() {} } });
  const socket = new ScriptedSocket();
  const recoveries: Recovery[] = [];
  const session = new Session({
    url,
    board,
    client: { id: "web", kind: "web" },
    socket: () => socket,
    outbox: box,
    onRecovery: (record) => recoveries.push(record),
    ...binding.handlers,
  });
  const pair = (x: number) => [rect("coalesced", x), rect("dragged", x)];
  try {
    binding.attach(session);
    session.start();
    socket.welcome();
    socket.snapshot("old", pair(1));
    editor.state = { selectedElementsAreBeingDragged: true, selectedElementIds: { dragged: true } };
    editor.edit("coalesced", 20);
    editor.edit("dragged", 30);
    expect(session.pending).toEqual([]);

    socket.snapshot("new", pair(2));
    editor.edit("dragged", 40);
    editor.state = {};
    editor.listener?.();
    await box.flush();

    const disk = await storage.recoveries();
    expect(disk).toMatchObject([
      {
        epoch: "old",
        newEpoch: "new",
        txs: [
          {
            ops: [
              { op: "set", id: "coalesced", fields: { x: 20 } },
              { op: "set", id: "dragged", fields: { x: 30 } },
            ],
          },
        ],
      },
    ]);
    expect(recoveries).toMatchObject(disk);
    expect(socket.frames.filter((f) => f.type === "tx")).toEqual([]);
    expect(session.pending).toEqual([]);
    expect(editor.elements.map((el) => el.x)).toEqual([2, 2]);
  } finally {
    binding.stop();
    session.stop();
    await box.close();
    storage.close();
  }
});

test("opt-in unsupported elements are updated during gestures and retain opaque bindings", () => {
  const editor = new Editor();
  const binding = new ExcalidrawBinding({ editor, displayUnknown: true, coalesceMs: 0 });
  const captures: unknown[] = [];
  binding.attach({
    pending: [],
    transact: (ops) => {
      captures.push(ops);
      return "local";
    },
  });
  const unknown = {
    ...rect("opaque"),
    type: "future",
    containerId: "deleted",
    boundElements: [{ id: "deleted", type: "text" }],
  } as unknown as CanonicalElement;
  const deleted = { ...rect("deleted"), isDeleted: true } as CanonicalElement;
  const scene = { epoch: "old", rev: 1, blocks: [], files: {}, comments: [] };
  binding.handlers.onSnapshot?.({ ...scene, elements: [unknown, deleted] }, { epochChanged: false });
  expect(editor.elements.find((element) => element.id === "opaque")).toMatchObject(unknown);
  editor.edit("opaque", 10);
  editor.state = { selectedElementsAreBeingDragged: true, selectedElementIds: { opaque: true } };
  binding.handlers.onSnapshot?.(
    {
      ...scene,
      rev: 2,
      elements: [{ ...unknown, x: 30, version: 3 }, deleted],
    },
    { epochChanged: false },
  );
  expect(editor.elements.find((element) => element.id === "opaque")).toMatchObject({
    type: "future",
    x: 30,
    containerId: "deleted",
    boundElements: [{ id: "deleted", type: "text" }],
  });
  binding.stop();
  expect(captures).toEqual([]);
});

function browserGlobals() {
  let activeSocket: ScriptedSocket | undefined;
  class BrowserSocket extends ScriptedSocket {
    constructor() {
      super();
      activeSocket = this;
    }
  }
  const globals = {
    indexedDB: new IDBFactory(),
    WebSocket: BrowserSocket,
    localStorage: {
      getItem: () => "install",
      setItem() {},
    },
  };
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  return {
    socket: () => activeSocket,
    restore() {
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("browser acks update the binding and status, and recoveries only include this endpoint and board", async () => {
  const editor = new Editor();
  const globals = browserGlobals();
  const storage = new IndexedDbStorage();
  const statuses: SessionStatus[] = [];
  const acks: Ack[] = [];
  const recovered: Recovery[] = [];
  const browser = browserSession({
    url,
    board,
    kind: "web",
    version: "test",
    binding: new ExcalidrawBinding({ editor, coalesceMs: 0 }),
    onAck: (ack) => acks.push(ack),
    onRecovery: (record) => recovered.push(record),
    onStatus: (status) => statuses.push(status),
    notice: () => {},
    fit: () => {},
  });
  try {
    for (const recoveryKey of [`${key}#2`, `${key}x`, outboxKey("ws://other/v2", board)]) {
      await storage.saveRecovery({ key: recoveryKey, epoch: "old", newEpoch: "new", savedAt: "test", txs: [] });
    }
    const socket = await until(globals.socket, "browser socket");
    socket.welcome();
    socket.snapshot("old", [rect("box")]);
    expect(statuses.at(-1)?.lastAck).toBeNull();
    editor.edit("box", 10);
    const id = await until(() => socket.frames.find((frame) => frame.type === "tx")?.id, "browser transaction");
    socket.hear({
      type: "ack",
      ...scene,
      id,
      rev: 2,
      results: [],
      elements: [{ ...rect("box", 20), version: 3 }],
    });
    expect(acks.map((ack) => ack.id)).toEqual([id]);
    expect(editor.elements[0]?.x).toBe(20);
    expect(statuses.at(-1)).toMatchObject({ rev: 2, lastAck: { id, rev: 2 } });
    socket.hear({
      type: "delta",
      ...scene,
      from: 2,
      rev: 3,
      tx: { id: "peer", client: "other", actor: { kind: "human" } },
      elements: [],
    });
    expect(statuses.at(-1)).toMatchObject({ rev: 3, lastAck: { id, rev: 2 } });
    editor.edit("box", 30);
    socket.snapshot("new", [rect("box")]);
    await until(() => recovered.length, "browser recovery callback");
    expect(statuses.at(-1)?.lastAck).toBeNull();
    expect((await browser.recoveries()).map((record) => record.key)).toEqual([`${key}#2`, key]);
  } finally {
    browser.stop();
    storage.close();
    globals.restore();
  }
});
