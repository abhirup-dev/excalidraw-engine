import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { frame, parseServerFrame, type ServerMessage } from "../src/canvas/protocol.ts";
import { spawnEngine } from "./support/engine-process.ts";

async function until<T>(read: () => T | undefined, description: string): Promise<T> {
  const deadline = performance.now() + 4000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function start(root: string) {
  // Its own state under root, loopback only, no user config, a stub hc (test/support/engine-process.ts).
  const engine = await spawnEngine(root, { env: { AGENT_BOARDS_EXPORT_DIR: path.join(root, "export") } });
  return { stop: engine.stop, url: engine.base, socket: engine.socket };
}

async function connect(url: string) {
  const ws = new WebSocket(url, { headers: { origin: "http://127.0.0.1:8486" } });
  const messages: Array<{ board: string; msg: ServerMessage }> = [];
  ws.addEventListener("message", ({ data }) => {
    const message = parseServerFrame(String(data));
    if (message) messages.push(message);
  });
  try {
    await until(() => ws.readyState === WebSocket.OPEN || undefined, "WebSocket connection");
  } catch (error) {
    ws.close();
    throw error;
  }
  return { ws, messages };
}

function request(url: string, route: string, method = "GET", body?: unknown) {
  return fetch(url + route, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
}

async function json<T>(url: string, route: string): Promise<T> {
  const res = await request(url, route);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

const native = {
  angle: 0,
  seed: 123,
  version: 14,
  versionNonce: 42,
  updated: 456,
  isDeleted: false,
  groupIds: ["group-one"],
  roundness: null,
  strokeColor: "#a11234",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeStyle: "solid",
  strokeWidth: 2,
  roughness: 1,
  opacity: 100,
  locked: false,
  link: null,
  customData: { owner: "editor" },
};

const front = { ...native, id: "front", type: "rectangle", x: 300, y: 40, width: 100, height: 60, index: "a2V" };
const back = { ...native, id: "back", type: "rectangle", x: 10, y: 0, width: 100, height: 80, index: "a0" };
const route = {
  ...native,
  id: "route",
  type: "arrow",
  x: 120,
  y: 53,
  width: 173,
  height: 74,
  index: "a1V",
  points: [
    [0, 0],
    [60, 0],
    [60, 74],
    [173, 74],
  ],
  elbowed: true,
  startBinding: { elementId: "back", focus: 0.3, gap: 10, fixedPoint: [1, 0.63] },
  endBinding: { elementId: "front", focus: 0.2, gap: 7, fixedPoint: [0, 0.5] },
  fixedSegments: [{ index: 2, start: [60, 0], end: [60, 74] }],
  startArrowhead: "diamond",
  endArrowhead: null,
};

test("a restarted sidecar lists and serves a shared board before accepting new edits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-board-"));
  let service: Awaited<ReturnType<typeof start>> | undefined;
  let socket: WebSocket | undefined;
  try {
    service = await start(root);
    const { ws, messages } = await connect(service.socket);
    socket = ws;
    ws.send(frame("session", { type: "subscribe" }));
    await until(() => messages.find(({ msg }) => msg.type === "scene"), "empty scene");
    ws.send(
      frame("session", {
        type: "ops",
        ops: [front, route, back].map((element) => ({ op: "create", element })),
      }),
    );
    const patch = await until(
      () => messages.flatMap(({ msg }) => (msg.type === "patch" ? msg.upsert : [])).find(({ id }) => id === route.id),
      "editor route echo",
    );
    expect(patch).toMatchObject(route);

    const rawRoute = await json<{ element: unknown }>(service.url, "/b/session/api/elements/route");
    expect(rawRoute.element).toMatchObject(route);
    const block = { id: "scope", source: "flowchart LR\nA", x: 50, y: 60, members: ["scope:node"] };
    const blockNode = { id: "scope:node", type: "rectangle", x: 50, y: 60, label: { text: "Agent label" } };
    expect(
      (
        await request(service.url, "/b/session/api/elements/batch", "POST", {
          elements: [blockNode],
          blocks: [block],
        })
      ).status,
    ).toBe(200);

    ws.send(
      frame("session", {
        type: "ops",
        ops: [
          { op: "update", id: front.id, fields: { x: 310, index: "a8" } },
          {
            op: "update",
            id: route.id,
            fields: {
              points: [
                [0, 0],
                [60, 0],
                [60, 74],
                [183, 74],
              ],
              width: 183,
            },
          },
        ],
      }),
    );
    const moved = {
      ...route,
      points: [
        [0, 0],
        [60, 0],
        [60, 74],
        [183, 74],
      ],
      width: 183,
      version: 15,
    };
    const updated = await until(
      () =>
        messages
          .flatMap(({ msg }) => (msg.type === "patch" ? msg.upsert : []))
          .find(({ id, version }) => id === route.id && version === 15),
      "batched route edit",
    );
    // The clock rule (docs/PLATFORM-PROPOSAL.md 2.2): every change bumps version and picks a new nonce.
    const { updated: _timestamp, versionNonce: _nonce, ...movedFields } = moved;
    expect(updated).toMatchObject(movedFields);
    expect(updated.versionNonce).not.toBe(route.versionNonce);
    expect((await request(service.url, "/b/session/api/snapshots", "POST", { name: "before restart" })).status).toBe(
      200,
    );
    const lastRev = await until(
      () =>
        messages
          .flatMap(({ msg }) => (msg.type === "patch" && !msg.upsert.length && !msg.remove.length ? [msg.rev] : []))
          .at(-1),
      "snapshot revision",
    );
    expect(await service.stop()).toBe(143);
    ws.close();

    // The store is where the board persists; the legacy boards folder is never written. Shutdown flushed the
    // export mirror: canonical elements in z-order.
    expect(fs.existsSync(path.join(root, "boards/session.excalidraw"))).toBe(false);
    expect(fs.existsSync(path.join(root, "store/boards.db"))).toBe(true);
    const saved = path.join(root, "export/session.excalidraw");
    const before = fs.readFileSync(saved, "utf8");
    const exported = JSON.parse(before).elements as { id: string; index: string }[];
    expect(exported.map(({ id }) => id)).toEqual(["back", "route", "scope:node", "scope:node-label", "front"]);
    expect(exported.find(({ id }) => id === route.id)).toMatchObject(movedFields);

    service = await start(root);
    const listing = await json<{ boards: unknown }>(service.url, "/boards");
    expect(listing.boards).toEqual([{ id: "session", elements: 5, viewers: 0 }]);
    const second = await connect(service.socket);
    socket = second.ws;
    second.ws.send(frame("session", { type: "subscribe" }));
    const scene = await until(
      () => second.messages.map(({ msg }) => msg).find((msg) => msg.type === "scene"),
      "restored scene",
    );
    expect(scene.elements.map(({ id }) => id)).toEqual(["back", "route", "scope:node", "scope:node-label", "front"]);
    expect(scene.elements.find(({ id }) => id === route.id)).toMatchObject(movedFields);
    // rev survives the restart (including the metadata-only snapshot patch).
    expect(scene.rev).toBe(lastRev);
    const state = await json<{ blocks: unknown; elements: Record<string, unknown>[] }>(
      service.url,
      "/b/session/api/scene",
    );
    expect(state.blocks).toEqual([block]);
    // The store holds complete elements (the viewer scene above has the label's own text); v1 REST reads are a
    // projection of them that folds the generated label back into the node's `label`, as before the restart.
    const { label: _label, ...nodeFields } = blockNode;
    expect(state.elements.find(({ id }) => id === blockNode.id)).toMatchObject({
      ...nodeFields,
      label: { text: "Agent label" },
    });
    expect(state.elements.some(({ id }) => id === "scope:node-label")).toBe(false);
    const snapshots = await json<{ snapshots: unknown }>(service.url, "/b/session/api/snapshots");
    expect(snapshots.snapshots).toMatchObject([{ name: "before restart", elementCount: 5 }]);
    expect(fs.readFileSync(saved, "utf8")).toBe(before);

    expect((await request(service.url, "/b/session/api/elements/clear", "DELETE")).status).toBe(200);
    const cleared = await until(
      () => second.messages.map(({ msg }) => msg).find((msg) => msg.type === "patch"),
      "patch after restore",
    );
    expect(cleared.rev).toBe(scene.rev + 1);
    expect(cleared.remove).toContain(route.id);
    await service.stop();
    service = await start(root);
    expect(await json<{ boards: unknown }>(service.url, "/boards")).toMatchObject({
      boards: [{ id: "session", elements: 0, viewers: 0 }],
    });
    const empty = await json<{ blocks: unknown; elements: { id: string }[] }>(service.url, "/b/session/api/scene");
    expect(empty).toEqual({ elements: [], blocks: [] });
  } finally {
    socket?.close();
    await service?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("legacy scenes restore lazily while a malformed saved board stays protected", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-board-"));
  let service: Awaited<ReturnType<typeof start>> | undefined;
  let socket: WebSocket | undefined;
  try {
    const boards = path.join(root, "boards");
    fs.mkdirSync(boards);
    const image = {
      ...native,
      id: "image",
      type: "image",
      fileId: "asset",
      status: "saved",
      x: 140,
      y: 180,
      width: 100,
      height: 100,
      index: "a4",
      scale: [1, 1],
    };
    const appState = { viewBackgroundColor: "#edf3ff", gridSize: 20 };
    const files = { asset: { id: "asset", mimeType: "image/png", dataURL: "data:image/png;base64,eA==", created: 1 } };
    const legacy = JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "herdr-draw",
      elements: [front, route, back, image],
      appState,
      files,
    });
    const legacyFile = path.join(boards, "legacy.excalidraw");
    const damaged = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [front],
      herdrDraw: { rawElements: [front, front] },
    });
    const damagedFile = path.join(boards, "damaged.excalidraw");
    fs.writeFileSync(legacyFile, legacy);
    fs.writeFileSync(damagedFile, damaged);

    service = await start(root);
    const health = await json<{ boards: unknown }>(service.url, "/health");
    expect(health.boards).toEqual([{ id: "legacy", elements: 4, viewers: 0 }]);
    const { ws, messages } = await connect(service.socket);
    socket = ws;
    ws.send(frame("legacy", { type: "subscribe" }));
    const scene = await until(() => messages.map(({ msg }) => msg).find((msg) => msg.type === "scene"), "legacy scene");
    expect(scene.elements.map(({ id }) => id)).toEqual(["back", "route", "front", "image"]);
    expect(scene.elements.at(-1)).toMatchObject({ customData: { agentFile: files.asset } });
    expect(scene.elements.find(({ id }) => id === route.id)).toMatchObject(route);

    ws.send(frame("damaged", { type: "subscribe" }));
    const failed = await until(() => messages.find(({ board }) => board === "damaged"), "restore failure");
    expect(failed.msg).toMatchObject({ type: "status", upstream: "disconnected" });
    expect(await json(service.url, "/health")).toMatchObject({
      importFailures: [{ board: "damaged", reason: expect.stringContaining("Duplicate") }],
    });
    expect(await json(service.url, "/b/damaged/api/scene")).toMatchObject({ elements: [{ id: front.id }] });
    expect((await request(service.url, "/b/damaged/api/elements/clear", "DELETE")).status).toBe(409);
    expect((await request(service.url, "/b/damaged/api/elements", "POST", front)).status).toBe(409);
    ws.send(frame("damaged", { type: "ops", ops: [{ op: "create", element: front }] }));
    await service.stop();
    expect(fs.readFileSync(damagedFile, "utf8")).toBe(damaged);
    expect(fs.readFileSync(legacyFile, "utf8")).toBe(legacy);

    // The first derivation committed the legacy board to the store: a restart loads it from there.
    service = await start(root);
    expect(await json<{ boards: unknown }>(service.url, "/boards")).toMatchObject({
      boards: [{ id: "legacy", elements: 4, viewers: 0 }],
    });
    expect((await request(service.url, "/b/legacy/api/elements/back", "PUT", { strokeColor: "#123456" })).status).toBe(
      200,
    );
    await service.stop();
    expect(fs.readFileSync(legacyFile, "utf8")).toBe(legacy);
    service = await start(root);
    const restored = await json<{ element: unknown }>(service.url, "/b/legacy/api/elements/back");
    expect(restored.element).toMatchObject({ strokeColor: "#123456" });
    const again = await connect(service.socket);
    socket = again.ws;
    again.ws.send(frame("legacy", { type: "subscribe" }));
    const reloaded = await until(
      () => again.messages.map(({ msg }) => msg).find((msg) => msg.type === "scene"),
      "stored legacy scene",
    );
    expect(reloaded.elements.map(({ id }) => id)).toEqual(["back", "route", "front", "image"]);
    expect(reloaded.elements.find(({ id }) => id === route.id)).toMatchObject(route);
    // The image's bytes moved to the blob store and come back inline on the v1 wire.
    expect(reloaded.elements.at(-1)).toMatchObject({ ...image, customData: { agentFile: files.asset } });
    expect(fs.readdirSync(path.join(root, "store/blobs")).length).toBe(1);
  } finally {
    socket?.close();
    await service?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 10000);
