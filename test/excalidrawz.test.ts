import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadExcalidrawNode } from "../src/board/upstream/core/render/excalidraw-node/dom.js";

type Element = {
  index?: string;
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  points?: [number, number][];
  fillStyle?: string;
  label?: { text: string };
  text?: string;
  originalText?: string;
  containerId?: string;
  boundElements?: { id: string; type: "arrow" | "text" }[];
  startBinding?: { elementId: string; focus: number; gap: number };
};

type Options = { captureUpdate: "IMMEDIATELY" | "EVENTUALLY" | "NEVER"; sanitize?: boolean };
type Update = { id: string; updates: Partial<Element> };
type SyncStatus = {
  phase: string;
  connected: boolean;
  rev: number | null;
  received: number;
  sentBatches: number;
  sentOps: number;
  error: string | null;
  warning: string | null;
  pending: number;
  conflict: string | null;
  recoveryError: string | null;
};

const rect = (id: string): Element => ({
  id,
  type: "rectangle",
  x: 10,
  y: 20,
  width: 90,
  height: 60,
  version: 1,
  versionNonce: 42,
});

const { restoreElements } = await loadExcalidrawNode();

class FakeHelper {
  private readonly listeners = new Set<() => void>();
  private suppressionDepth = 0;
  dirtyRemoteChanges = 0;
  inPlaceMutations = 0;
  appState: {
    selectedElementsAreBeingDragged: boolean;
    selectedElementIds: Record<string, boolean>;
    editingTextElement?: Element;
  } = { selectedElementsAreBeingDragged: false, selectedElementIds: {} };
  readonly _api = {
    getAppState: () => this.appState,
    onChange: (listener: () => void) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
    updateScene: ({ elements, captureUpdate }: Options & { elements: Element[] }) => {
      this.calls.push({ name: "scene", captureUpdate });
      this.scene = elements;
      if (!this.suppressionDepth) this.dirtyRemoteChanges++;
      this.change();
    },
  };
  readonly calls: { name: string; captureUpdate: Options["captureUpdate"] }[] = [];
  scene: Element[] = [];

  getElementsIncludingDeleted() {
    return this.scene;
  }

  change() {
    for (const listener of this.listeners) listener();
  }

  _beginStateChangeSuppression() {
    this.suppressionDepth++;
    return () => this.suppressionDepth--;
  }

  replaceAllElements(elements: Element[], options: Options) {
    this._api.updateScene({ elements: this.restore(elements, options), captureUpdate: options.captureUpdate });
  }

  updateElements(patches: Update[], options: Options) {
    let count = 0;
    for (const { id, updates } of patches) {
      const current = this.scene.find((element) => element.id === id);
      if (!current) continue;
      // The fork mutates the live object before it can schedule a NEVER scene update.
      Object.assign(current, updates, {
        version: updates.version ?? current.version + 1,
        versionNonce: updates.versionNonce ?? current.versionNonce + 1,
      });
      this.inPlaceMutations++;
      count++;
    }
    if (count > 0 && options.sanitize !== false) {
      this._api.updateScene({ elements: this.restore(this.scene, options), captureUpdate: options.captureUpdate });
    }
    return count;
  }

  current(id: string) {
    const element = this.scene.find((entry) => entry.id === id);
    if (!element) throw new Error(`No editor element with ID ${id}`);
    return element;
  }

  private restore(elements: Element[], options: Options): Element[] {
    for (const element of elements) {
      expect(element.type).toEqual(expect.any(String));
      expect(element.width).toEqual(expect.any(Number));
      expect(element.height).toEqual(expect.any(Number));
      expect(element).not.toHaveProperty("paints");
    }
    return options.sanitize === false ? elements : restoreElements(elements, this.scene, { repairBindings: true });
  }
}

async function eventually(check: () => unknown | Promise<unknown>) {
  const end = performance.now() + 4000;
  while (performance.now() < end) {
    try {
      await check();
      return;
    } catch {
      await Bun.sleep(25);
    }
  }
  await check();
}

const bundle = await Bun.build({
  entrypoints: [new URL("../src/excalidrawz/sync.js", import.meta.url).pathname],
  target: "browser",
  format: "iife",
});
if (!bundle.success) throw new AggregateError(bundle.logs);
const script = await bundle.outputs[0]!.text();

type EditorConfig = { url: string; board: string; allowedBoards: string[]; badge: boolean };
type Storage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

function editorWindow(helper: FakeHelper, config: Partial<EditorConfig> = {}, localStorage = memoryStorage()) {
  return {
    excalidrawZHelper: helper,
    agentBoardConfig: { url: "ws://127.0.0.1:0/", board: "poc", allowedBoards: ["poc"], badge: false, ...config },
    agentBoardSync: undefined as { status: SyncStatus; stop(): void } | undefined,
    localStorage,
  };
}

test("syncs scenes, patches and editor ops through a real sidecar without echo", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "excalidrawz-test-"));
  let origin = "";
  const api = () => `${origin}/b/poc/api/elements`;
  const child = Bun.spawn([process.execPath, "src/sidecar/main.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      // Keep the sidecar's optional hc watcher off the developer's live Herdr session.
      PATH: "/usr/bin:/bin",
      CANVAS_SIDECAR_PORT: "0",
      HERDR_DRAW_ALLOWED_ORIGINS: "",
      HERDR_DRAW_BOARDS: join(scratch, "boards"),
      AGENT_BOARDS_STORE_DIR: join(scratch, "store"),
      HERDR_DRAW_LOGS: join(scratch, "logs"),
      HERDR_APP_HOME: join(scratch, "herdr"),
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  const helper = new FakeHelper();
  const holdPositions = new Set([10, 125, 225]);
  const heldEchoes = new Map<number, string>();
  let holdRemove = true;
  let heldRemove: string | undefined;
  let sawDragPatch = false;
  class TrackedSocket extends WebSocket {
    static latest: WebSocket | undefined;

    constructor(url: string) {
      super(url);
      TrackedSocket.latest = this;
      this.addEventListener("message", (event) => {
        const { msg } = JSON.parse(event.data);
        const upsert: Element[] = msg?.upsert ?? [];
        if (upsert.some((el) => el.id === "seed" && el.x === 11)) sawDragPatch = true;
        const local = upsert.find(({ id }) => id === "local");
        if (local && holdPositions.delete(local.x)) heldEchoes.set(local.x, event.data);
        else if (holdRemove && msg?.remove?.includes("local")) {
          holdRemove = false;
          heldRemove = event.data;
        } else return;
        event.stopImmediatePropagation();
      });
    }
  }
  const window = editorWindow(helper);

  async function write(method: "POST" | "PUT" | "DELETE", id = "", element?: Partial<Element>) {
    const res = await fetch(api() + id, {
      method,
      headers: { "content-type": "application/json" },
      body: element ? JSON.stringify(element) : null,
    });
    expect(await res.json()).toMatchObject({ success: true });
  }

  async function get(id: string): Promise<Element> {
    const res = await fetch(`${api()}/${id}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { element: Element }).element;
  }

  try {
    await eventually(async () => {
      const log = await Bun.file(join(scratch, "logs", "sidecar.log")).text();
      const port = /on http:\/\/127\.0\.0\.1:(\d+)/.exec(log)?.[1];
      if (!port) throw new Error("Waiting for sidecar port");
      origin = `http://127.0.0.1:${port}`;
      window.agentBoardConfig.url = `ws://127.0.0.1:${port}/`;
      const res = await fetch(`${origin}/health`);
      expect(await res.json()).toMatchObject({ pid: child.pid, service: "herdr-draw-sidecar" });
    });
    await write("POST", "", { ...rect("seed"), label: { text: "Agent" } });
    // Wait for the sidecar's initial conversion before subscribing.
    await eventually(async () => {
      const log = await Bun.file(join(scratch, "logs", "sidecar.log")).text();
      expect(log).toContain("poc rev 1:");
    });
    new Function("window", "WebSocket", script)(window, TrackedSocket);
    await eventually(() => expect(window.agentBoardSync?.status).toMatchObject({ phase: "synced", rev: 1 }));
    expect(helper.calls[0]).toEqual({ name: "scene", captureUpdate: "NEVER" });
    expect(helper.current("seed").x).toBe(10);
    expect(helper.current("seed-label")).toMatchObject({ text: "Agent", containerId: "seed" });
    expect(helper.current("seed").boundElements).toContainEqual({ id: "seed-label", type: "text" });

    await write("POST", "", rect("remote"));
    await eventually(() => expect(helper.current("remote").x).toBe(10));
    await write("PUT", "/remote", { x: 70 });
    await eventually(() => expect(helper.current("remote").x).toBe(70));
    expect(window.agentBoardSync?.status.sentOps).toBe(0);

    helper.scene.push({ ...rect("local"), version: 15 });
    helper.change();
    await eventually(() => expect(heldEchoes.has(10)).toBe(true));
    const created = await get("local");
    expect(created).toMatchObject({ x: 10, versionNonce: 42 });
    const local = helper.current("local");
    Object.assign(local, { x: 20, version: local.version + 1 });
    helper.change();
    TrackedSocket.latest?.dispatchEvent(new MessageEvent("message", { data: heldEchoes.get(10) }));
    expect(helper.current("local").x).toBe(20);
    await eventually(async () => expect(await get("local")).toMatchObject({ x: 20, version: created.version + 1 }));
    await eventually(() => expect(window.agentBoardSync?.status.rev).toBe(5));

    const moving = helper.current("local");
    Object.assign(moving, { x: 125, version: moving.version + 1 });
    helper.change();
    await eventually(() => expect(heldEchoes.has(125)).toBe(true));
    // REST reads show the store's element (its clock, as the mod's patches do), not the editor's last copy.
    expect(await get("local")).toMatchObject({ x: 125, version: created.version + 2 });
    Object.assign(moving, { x: 175, version: moving.version + 1 });
    helper.change();
    TrackedSocket.latest?.dispatchEvent(new MessageEvent("message", { data: heldEchoes.get(125) }));
    expect(helper.current("local").x).toBe(175);
    await eventually(async () => expect(await get("local")).toMatchObject({ x: 175, version: created.version + 3 }));
    await eventually(() => expect(window.agentBoardSync?.status.rev).toBe(7));

    await write("DELETE", "/remote");
    await eventually(() => expect(helper.current("remote").isDeleted).toBe(true));
    await write("POST", "", { ...rect("remote"), x: 94 });
    await eventually(() => expect(helper.current("remote")).toMatchObject({ isDeleted: false, x: 94 }));
    expect(helper.scene.filter(({ id }) => id === "remote")).toHaveLength(1);

    // Hold an older update until the local deletion has already reached the sidecar.
    const deleting = helper.current("local");
    Object.assign(deleting, { x: 225, version: deleting.version + 1 });
    helper.change();
    await eventually(() => expect(heldEchoes.has(225)).toBe(true));
    deleting.isDeleted = true;
    helper.change();
    await eventually(async () => expect((await fetch(`${api()}/local`)).status).toBe(404));
    await eventually(() => expect(heldRemove).toBeDefined());
    TrackedSocket.latest?.dispatchEvent(new MessageEvent("message", { data: heldEchoes.get(225) }));
    expect(helper.current("local").isDeleted).toBe(true);
    TrackedSocket.latest?.dispatchEvent(new MessageEvent("message", { data: heldRemove }));
    await eventually(() => expect(window.agentBoardSync?.status.rev).toBe(11));

    // An entire extra polling window after the final echo must stay quiet.
    await Bun.sleep(700);
    expect(window.agentBoardSync?.status).toMatchObject({
      connected: true,
      phase: "synced",
      rev: 11,
      sentBatches: 6,
      sentOps: 6,
      error: null,
    });

    const arrow = {
      id: "widthless-arrow",
      type: "arrow",
      x: 10,
      y: 20,
      points: [
        [0, 0],
        [-30, 20],
        [70, -15],
      ] as [number, number][],
      fillStyle: "unsupported",
    };
    await write("POST", "", arrow);
    // REST reads show the stored, complete arrow: its size comes from its points.
    expect(await get(arrow.id)).toMatchObject({ width: 100, height: 35, points: arrow.points });
    await eventually(() =>
      expect(helper.current(arrow.id)).toMatchObject({
        width: 100,
        height: 35,
        points: arrow.points,
        fillStyle: "solid",
      }),
    );

    // An unrelated remote position for a dragged element waits until the drag ends.
    helper.current("seed").version = 100;
    helper.appState = { selectedElementsAreBeingDragged: true, selectedElementIds: { seed: true } };
    await write("PUT", "/seed", { x: 11 });
    await eventually(() => expect(sawDragPatch).toBe(true));
    await write("PUT", "/remote", { x: 96 });
    await eventually(() => expect(helper.current("remote").x).toBe(96));
    expect(helper.current("seed").x).toBe(10);
    helper.appState = { selectedElementsAreBeingDragged: false, selectedElementIds: {} };
    helper.change();
    await eventually(() => expect(helper.current("seed")).toMatchObject({ x: 11, version: 100 }));
    await Bun.sleep(350);
    expect(window.agentBoardSync?.status.sentOps).toBe(6);

    const container = helper.current("remote");
    container.boundElements = [{ type: "text", id: "user-label" }];
    container.version++;
    helper.scene.push({
      ...rect("user-label"),
      type: "text",
      text: "User label",
      originalText: "User label",
      containerId: "remote",
    });
    helper.change();
    await eventually(async () => {
      expect(await get("user-label")).toMatchObject({ type: "text", text: "User label", containerId: "remote" });
      expect(await get("remote")).toMatchObject({ boundElements: [{ type: "text", id: "user-label" }] });
    });
    await eventually(() => {
      expect(helper.current("user-label")).toMatchObject({ text: "User label", containerId: "remote" });
      expect(helper.current("remote").boundElements).toContainEqual({ type: "text", id: "user-label" });
    });
    // Observe a conversion after all label operations have reached the raw store.
    await write("PUT", "/seed", { x: 12 });
    await eventually(() => expect(helper.current("seed").x).toBe(12));
    const lastRev = window.agentBoardSync?.status.rev ?? 0;
    expect(window.agentBoardSync?.status.sentOps).toBe(8);

    // A gap closes the socket. The next scene rebases and replays an edit made while reconnecting.
    TrackedSocket.latest?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          kind: "board",
          board: "poc",
          msg: { type: "patch", rev: lastRev + 2, upsert: [], remove: [] },
        }),
      }),
    );
    expect(window.agentBoardSync?.status.error).toContain("expected revision");
    const offline = helper.current("seed");
    Object.assign(offline, { x: 999, version: offline.version + 1 });
    helper.change();
    await write("PUT", "/seed", { y: 240 });
    await eventually(async () => {
      expect(await get("seed")).toMatchObject({ x: 999, y: 240 });
      expect(window.agentBoardSync?.status).toMatchObject({
        connected: true,
        phase: "synced",
        sentOps: 9,
        pending: 0,
      });
    });
    const recoveredRev = window.agentBoardSync?.status.rev ?? 0;
    expect(recoveredRev).toBeGreaterThan(lastRev);
    expect(helper.calls.at(-1)).toEqual({ name: "scene", captureUpdate: "NEVER" });
    expect(helper.current("seed")).toMatchObject({ x: 999, y: 240 });
    expect(helper.current("user-label")).toMatchObject({ text: "User label", containerId: "remote" });
    expect(helper.current("remote").boundElements).toContainEqual({ type: "text", id: "user-label" });

    // Exercise one mixed scene update, including sparse geometry and an unsupported wire type.
    const beforePatch = helper.current("seed");
    const previousApplies = helper.calls.length;
    TrackedSocket.latest?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          kind: "board",
          board: "poc",
          msg: {
            type: "patch",
            rev: recoveredRev + 1,
            remove: ["remote"],
            upsert: [
              { ...beforePatch, x: 13 },
              { ...arrow, id: "sparse-wire-arrow", startBinding: { elementId: "missing", gap: 4, focus: 0 } },
              { ...rect("image"), type: "iframe" },
            ],
          },
        }),
      }),
    );
    expect(helper.current("sparse-wire-arrow")).toMatchObject({
      width: 100,
      height: 35,
      strokeStyle: "solid",
      groupIds: [],
      isDeleted: false,
    });
    expect(helper.current("sparse-wire-arrow").startBinding).toBeNull();
    expect(helper.current("seed").x).toBe(13);
    expect(beforePatch.x).toBe(999);
    expect(helper.current("remote").isDeleted).toBe(true);
    expect(helper.calls).toHaveLength(previousApplies + 1);
    expect(helper.scene.some(({ id }) => id === "image")).toBe(false);
    expect(window.agentBoardSync?.status).toMatchObject({
      warning: expect.stringContaining("iframe"),
      phase: "synced",
    });
    await Bun.sleep(350);
    expect(window.agentBoardSync?.status.sentOps).toBe(9);
    TrackedSocket.latest?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ kind: "board", board: "poc", msg: { type: "error", message: "ops rejected" } }),
      }),
    );
    expect(window.agentBoardSync?.status).toMatchObject({ phase: "synced", error: "ops rejected" });
    expect(helper.calls.every(({ captureUpdate }) => captureUpdate === "NEVER")).toBe(true);
    expect(helper.inPlaceMutations).toBe(0);
    expect(helper.dirtyRemoteChanges).toBe(0);
  } finally {
    window.agentBoardSync?.stop();
    child.kill();
    await child.exited;
    await rm(scratch, { recursive: true, force: true });
  }
}, 15000);

test("accepts a populated subset on an allowed board and preserves an editor with unknown live IDs", () => {
  const sockets: SceneSocket[] = [];
  class SceneSocket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }
    close() {}
  }
  function attach(board: string, elements: Element[], allowedBoards?: string[]) {
    const nextSocket = sockets.length;
    const helper = new FakeHelper();
    helper.scene = elements;
    const window = editorWindow(helper, { board, allowedBoards: allowedBoards ?? ["poc"] });
    new Function("window", "WebSocket", script)(window, SceneSocket);
    const socket = sockets[nextSocket];
    socket?.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          kind: "board",
          board,
          msg: { type: "scene", rev: 1, elements: [rect("seed"), rect("remote")] },
        }),
      }),
    );
    const status = window.agentBoardSync?.status;
    window.agentBoardSync?.stop();
    return { helper, socket, status };
  }

  const denied = attach("spike", []);
  expect(denied.status).toMatchObject({ phase: "blocked", error: expect.stringContaining("allowedBoards") });
  expect(denied.socket).toBeUndefined();
  const subset = attach("spike", [{ ...rect("seed"), x: 80 }], ["spike"]);
  expect(subset.status?.phase).toBe("synced");
  expect(subset.helper.current("seed").x).toBe(10);
  expect(subset.helper.current("remote").x).toBe(10);

  const image = { ...rect("image"), type: "image" };
  const blocked = attach("poc", [rect("seed"), image]);
  expect(blocked.status).toMatchObject({ phase: "blocked", error: expect.stringContaining("image") });
  expect(blocked.helper.scene).toEqual([rect("seed"), image]);
  expect(blocked.helper.calls).toEqual([]);
});

test("applies unrelated patches immediately during a text edit and replays held edits in order", async () => {
  const helper = new FakeHelper();
  const text = (value: string): Element => ({ ...rect("a"), type: "text", text: value, originalText: value });
  const sockets: SceneSocket[] = [];
  class SceneSocket extends EventTarget {
    static readonly OPEN = 1;
    readonly readyState = SceneSocket.OPEN;

    constructor() {
      super();
      sockets.push(this);
    }

    close() {}

    message(
      msg:
        | { type: "scene"; rev: number; elements: Element[] }
        | { type: "patch"; rev: number; upsert: Element[]; remove: string[] },
    ) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ kind: "board", board: "poc", msg }) }));
    }
  }
  const window = editorWindow(helper);

  try {
    new Function("window", "WebSocket", script)(window, SceneSocket);
    const [socket] = sockets;
    if (!socket) throw new Error("Expected a bridge socket");
    socket.message({ type: "scene", rev: 1, elements: [text("Draft"), rect("b")] });
    helper.appState.editingTextElement = helper.current("a");
    socket.message({ type: "patch", rev: 2, upsert: [text("First")], remove: [] });
    socket.message({ type: "patch", rev: 3, upsert: [{ ...rect("b"), x: 30 }], remove: [] });
    // Assert in the same turn, before any editor throttle can fire.
    expect(helper.current("b").x).toBe(30);
    expect(helper.current("a").text).toBe("Draft");

    socket.message({ type: "patch", rev: 4, upsert: [text("Second"), { ...rect("b"), x: 50 }], remove: [] });
    expect(helper.current("b").x).toBe(50);
    expect(helper.current("a").text).toBe("Draft");
    expect(window.agentBoardSync?.status).toMatchObject({ phase: "synced", rev: 4, received: 4 });

    const replayed: (string | undefined)[] = [];
    helper._api.onChange(() => replayed.push(helper.current("a").text));
    delete helper.appState.editingTextElement;
    helper.change();
    await eventually(() => expect(replayed.slice(1)).toEqual(["First", "Second"]));
    expect(helper.current("b").x).toBe(50);
    expect(window.agentBoardSync?.status).toMatchObject({ phase: "synced", rev: 4, received: 4, sentOps: 0 });
  } finally {
    window.agentBoardSync?.stop();
  }
});

type WireMessage =
  | { type: "scene"; rev: number; elements: Element[] }
  | { type: "patch"; rev: number; upsert: Element[]; remove: string[] }
  | { type: "status"; upstream: "connected" | "disconnected"; detail?: string }
  | { type: "error"; detail: string };

function mockTransport() {
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    sent: { kind: string; board: string; msg: { type: string; ops?: object[] } }[] = [];

    constructor() {
      super();
      sockets.push(this);
    }

    open() {
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event("open"));
    }

    send(data: string) {
      this.sent.push(JSON.parse(data));
    }

    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }

    message(msg: WireMessage, board = "poc") {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ kind: "board", board, msg }) }));
    }

    get ops() {
      return this.sent.flatMap(({ msg }) => msg.ops ?? []);
    }
  }

  function inject(window: ReturnType<typeof editorWindow>) {
    const index = sockets.length;
    new Function("window", "WebSocket", script)(window, Socket);
    return sockets[index];
  }

  function attach(window: ReturnType<typeof editorWindow>) {
    const socket = inject(window);
    if (!socket) throw new Error("Expected a sync socket");
    return socket;
  }

  return { attach, inject, sockets };
}

function move(helper: FakeHelper, id: string, changes: Partial<Element>) {
  const el = helper.current(id);
  Object.assign(el, changes, { version: el.version + 1 });
  helper.change();
}

test("recovers offline updates, creates, and deletes in a new editor before any send", async () => {
  const storage = memoryStorage();
  const { attach } = mockTransport();
  const helper = new FakeHelper();
  const first = editorWindow(helper, {}, storage);
  const socket = attach(first);
  socket.open();
  socket.message({ type: "scene", rev: 3, elements: [rect("move"), rect("remove")] });
  socket.message({ type: "status", upstream: "disconnected", detail: "relay lost" });
  move(helper, "move", { x: 67 });
  helper.scene.push(rect("new"));
  move(helper, "remove", { isDeleted: true });
  expect(first.agentBoardSync?.status).toMatchObject({ phase: "offline", pending: 3, recoveryError: null });
  expect(socket.ops).toEqual([]);

  // A second page on the same origin simulates a relaunch, with no in-memory editor scene.
  const restarted = new FakeHelper();
  const next = editorWindow(restarted, {}, storage);
  const resumed = attach(next);
  try {
    expect(next.agentBoardSync?.status.pending).toBe(3);
    expect(restarted.current("move").x).toBe(67);
    expect(restarted.current("new").x).toBe(10);
    first.agentBoardSync?.stop();
    resumed.open();
    resumed.message({ type: "scene", rev: 4, elements: [{ ...rect("move"), y: 200 }, rect("remove"), rect("remote")] });
    expect(restarted.current("move")).toMatchObject({ x: 67, y: 200 });
    expect(restarted.current("remove").isDeleted).toBe(true);
    expect(restarted.current("remote").x).toBe(10);
    expect(restarted.current("new").x).toBe(10);
    await eventually(() =>
      expect(resumed.ops).toEqual([
        { op: "update", id: "move", fields: { x: 67 } },
        { op: "remove", ids: ["remove"] },
        { op: "create", element: expect.objectContaining({ id: "new", x: 10 }) },
      ]),
    );
    expect(next.agentBoardSync?.status.pending).toBe(3);
    resumed.message({
      type: "patch",
      rev: 5,
      upsert: [restarted.current("move"), restarted.current("new")],
      remove: ["remove"],
    });
    expect(next.agentBoardSync?.status.pending).toBe(0);
    expect(restarted.calls.every(({ captureUpdate }) => captureUpdate === "NEVER")).toBe(true);
  } finally {
    first.agentBoardSync?.stop();
    next.agentBoardSync?.stop();
  }
});

test("scopes recovery by board and endpoint and recognizes previously delivered edits", async () => {
  const storage = memoryStorage();
  const { attach } = mockTransport();
  const helper = new FakeHelper();
  const first = editorWindow(helper, {}, storage);
  const socket = attach(first);
  try {
    socket.open();
    socket.message({ type: "scene", rev: 1, elements: [rect("a")] });
    move(helper, "a", { x: 44 });
    helper.scene.push(rect("local"));
    helper.change();
    await eventually(() => expect(socket.ops).toHaveLength(2));
    expect(first.agentBoardSync?.status.pending).toBe(2);
  } finally {
    first.agentBoardSync?.stop();
  }

  for (const config of [{ board: "other", allowedBoards: ["other"] }, { url: "ws://127.0.0.1:1/" }]) {
    const isolated = editorWindow(new FakeHelper(), config, storage);
    attach(isolated);
    expect(isolated.agentBoardSync?.status.pending).toBe(0);
    isolated.agentBoardSync?.stop();
  }
  const next = editorWindow(new FakeHelper(), {}, storage);
  const resumed = attach(next);
  try {
    expect(next.agentBoardSync?.status.pending).toBe(2);
    resumed.open();
    resumed.message({ type: "scene", rev: 2, elements: [{ ...rect("a"), x: 44 }, rect("local")] });
    expect(next.agentBoardSync?.status.pending).toBe(0);
    await Bun.sleep(350);
    expect(resumed.ops).toEqual([]);
  } finally {
    next.agentBoardSync?.stop();
  }
});

test("does not overwrite a pending edit with a remote patch or resurrect a remotely removed element", async () => {
  const { attach } = mockTransport();
  const helper = new FakeHelper();
  const window = editorWindow(helper);
  const socket = attach(window);
  try {
    socket.open();
    socket.message({ type: "scene", rev: 1, elements: [rect("a"), rect("b")] });
    move(helper, "a", { x: 15 });
    socket.message({
      type: "patch",
      rev: 2,
      upsert: [
        { ...rect("a"), y: 77 },
        { ...rect("b"), x: 51 },
      ],
      remove: [],
    });
    expect(helper.current("a")).toMatchObject({ x: 15, y: 77 });
    expect(helper.current("b").x).toBe(51);
    socket.message({ type: "patch", rev: 3, upsert: [], remove: ["a"] });
    expect(helper.current("a")).toMatchObject({ x: 15, isDeleted: false });
    expect(window.agentBoardSync?.status).toMatchObject({ pending: 1, conflict: expect.stringContaining("removed") });
    await Bun.sleep(350);
    expect(socket.ops).toEqual([]);
    socket.message({ type: "patch", rev: 4, upsert: [{ ...rect("a"), y: 90 }], remove: [] });
    expect(helper.current("a")).toMatchObject({ x: 15, y: 90 });
    await eventually(() => expect(socket.ops).toEqual([{ op: "update", id: "a", fields: { x: 15 } }]));
    socket.message({ type: "patch", rev: 5, upsert: [helper.current("a")], remove: [] });
    expect(window.agentBoardSync?.status).toMatchObject({ pending: 0, conflict: null });
  } finally {
    window.agentBoardSync?.stop();
  }
});

test("sends a local Undo after a remote change without recording the remote change in Undo", async () => {
  const { attach } = mockTransport();
  const helper = new FakeHelper();
  const window = editorWindow(helper);
  const socket = attach(window);
  try {
    socket.open();
    socket.message({ type: "scene", rev: 1, elements: [rect("a")] });
    move(helper, "a", { x: 30 });
    await eventually(() => expect(socket.ops).toHaveLength(1));
    socket.message({ type: "patch", rev: 2, upsert: [{ ...rect("a"), x: 30, y: 50 }], remove: [] });
    move(helper, "a", { x: 10 });
    await eventually(() => expect(socket.ops[1]).toEqual({ op: "update", id: "a", fields: { x: 10 } }));
    expect(helper.current("a")).toMatchObject({ x: 10, y: 50 });
    expect(helper.calls.every(({ captureUpdate }) => captureUpdate === "NEVER")).toBe(true);
  } finally {
    window.agentBoardSync?.stop();
  }
});

test("replays an offline Undo after an older write that the reconnect scene has not seen", async () => {
  const { attach } = mockTransport();
  const helper = new FakeHelper();
  const window = editorWindow(helper);
  const socket = attach(window);
  try {
    socket.open();
    socket.message({ type: "scene", rev: 1, elements: [rect("a")] });
    move(helper, "a", { x: 58 });
    await eventually(() => expect(socket.ops).toHaveLength(1));
    socket.message({ type: "status", upstream: "disconnected" });
    move(helper, "a", { x: 10 });
    socket.message({ type: "scene", rev: 1, elements: [rect("a")] });
    expect(window.agentBoardSync?.status.pending).toBe(1);
    socket.message({ type: "patch", rev: 2, upsert: [{ ...rect("a"), x: 58 }], remove: [] });
    expect(helper.current("a").x).toBe(10);
    await eventually(() => expect(socket.ops[1]).toEqual({ op: "update", id: "a", fields: { x: 10 } }));
    socket.message({ type: "patch", rev: 3, upsert: [rect("a")], remove: [] });
    expect(window.agentBoardSync?.status.pending).toBe(0);
  } finally {
    window.agentBoardSync?.stop();
  }
});

test("surfaces storage failure and leaves corrupt recovery data intact", async () => {
  const { attach, inject } = mockTransport();
  const corrupt = memoryStorage();
  const key = 'herdr-draw:recovery:v1:["ws://127.0.0.1:0/","poc"]';
  corrupt.setItem(key, "{");
  const blocked = editorWindow(new FakeHelper(), {}, corrupt);
  expect(inject(blocked)).toBeUndefined();
  expect(blocked.agentBoardSync?.status).toMatchObject({
    phase: "blocked",
    recoveryError: expect.stringContaining("could not be read"),
  });
  expect(corrupt.getItem(key)).toBe("{");

  const storage = memoryStorage();
  storage.setItem = () => {
    throw new Error("Quota exceeded");
  };
  const helper = new FakeHelper();
  const window = editorWindow(helper, {}, storage);
  const socket = attach(window);
  try {
    socket.open();
    socket.message({ type: "scene", rev: 1, elements: [rect("a")] });
    move(helper, "a", { x: 19 });
    expect(window.agentBoardSync?.status).toMatchObject({
      pending: 1,
      recoveryError: expect.stringContaining("Quota exceeded"),
    });
    expect(helper.current("a").x).toBe(19);
    await eventually(() => expect(socket.ops).toHaveLength(1));
  } finally {
    window.agentBoardSync?.stop();
  }
});

test("an order-only patch moves an existing element before restoring the scene", () => {
  const helper = new FakeHelper();
  const window = editorWindow(helper);
  const socket = mockTransport().attach(window);
  try {
    socket.open();
    socket.message({
      type: "scene",
      rev: 1,
      elements: [
        { ...rect("left"), index: "a1" },
        { ...rect("right"), index: "a2" },
      ],
    });
    socket.message({ type: "patch", rev: 2, upsert: [{ ...rect("right"), index: "a0", version: 2 }], remove: [] });
    expect(helper.scene.map((x) => x.id)).toEqual(["right", "left"]);
    expect(socket.ops).toEqual([]);
  } finally {
    window.agentBoardSync?.stop();
  }
});
