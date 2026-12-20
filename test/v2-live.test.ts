import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import type { ServerMessage } from "../src/protocol/index.ts";
import { agentApi } from "../src/sidecar/agent-api.ts";
import { Registry, type V2Sub } from "../src/sidecar/boards.ts";
import { spawnEngine } from "./support/engine-process.ts";
import { rect } from "./support/v2-engine.ts";

const board = "live";
const agent = { client: "cli", actor: { kind: "agent" } };

function setup() {
  const boards = new Registry(prepareElements);
  const frames: ServerMessage[] = [];
  const viewer: V2Sub = {
    client: { id: "web", kind: "web" },
    actor: { kind: "human" },
    send: (wire) => frames.push(JSON.parse(wire)),
  };
  const call = (route: string, body?: object) =>
    agentApi(
      boards,
      new Request(`http://localhost/v2/boards/${board}/${route}`, {
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }),
      board,
      route.split("?")[0]!,
    );
  return { boards, frames, viewer, call };
}

test("agent-only reads, long polls, previews, edits, and replays leave no Live board", async () => {
  const { boards, viewer, call } = setup();
  const { epoch } = await boards.lifecycle(board, "create");
  const waiting = call("wait?since=0&timeout=1000");
  expect(boards.status()).toEqual([]);

  const tx = { id: "put", ops: [{ op: "create", element: rect("card") }] };
  expect(await (await call("tx", { ...tx, dryRun: true })).json()).toMatchObject({ rev: 0, dryRun: true });
  expect(boards.status()).toEqual([]);
  expect(await (await call("tx", tx)).json()).toMatchObject({ rev: 1 });
  expect(boards.status()).toEqual([]);
  expect(await (await waiting).json()).toMatchObject({ rev: 1, timedOut: false, elements: [{ id: "card" }] });
  expect(await (await call("tx", tx)).json()).toMatchObject({ rev: 1, duplicate: true });
  const stale = await call("tx", { ...tx, id: "stale", ifEpoch: epoch, ifRev: 0 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "precondition_failed" });
  expect((await call("camera", { action: "fit" })).status).toBe(409);

  for (const path of ["status", "snapshot", "export", "get?id=card", "describe", "search", "blocks", "snapshots"])
    expect((await call(path)).status).toBe(200);
  expect((await call("screenshot", { format: "svg" })).status).toBe(200);
  expect(boards.info(board)).toMatchObject({ elements: 1, viewers: 0 });
  expect(boards.v2History(viewer, board)).toMatchObject({ canUndo: false, canRedo: false });
  expect(boards.status()).toEqual([]);
});

test("a failed snapshot subscription releases the board and a stale drain cannot retire its replacement", async () => {
  const { boards, viewer } = setup();
  await boards.lifecycle(board, "create");
  const bad = {
    ...viewer,
    send: () => {
      throw Error("send failed");
    },
  };
  await expect(boards.v2Subscribe(bad, board)).rejects.toThrow("send failed");
  expect(boards.status()).toEqual([]);

  const drain = Promise.withResolvers<void>();
  const old = { ...viewer, sendSnapshot: () => drain.promise };
  const pending = boards.v2Subscribe(old, board);
  boards.v2Unsubscribe(old, board);
  expect(boards.status()).toEqual([]);
  await boards.v2Subscribe(viewer, board);
  const failed = expect(pending).rejects.toThrow("drain failed");
  drain.reject(Error("drain failed"));
  await failed;
  expect(boards.v2Subscribed(viewer, board)).toBe(true);
  boards.v2Unsubscribe(viewer, board);
  expect(boards.status()).toEqual([]);
});

test("camera waits behind queued work and refuses when every viewer leaves", async () => {
  const { boards, viewer, frames, call } = setup();
  await boards.v2Subscribe(viewer, board, undefined, true);
  const gate = Promise.withResolvers<void>();
  const queued = boards.agentTx(agent, { type: "tx", id: "add", board, ops: [] }, false, async (draft) => {
    await gate.promise;
    draft.create({ id: "new", type: "rectangle", x: 100, y: 200, width: 30, height: 40 });
  });
  const shot = boards.camera(board, { action: "focus", ids: ["new"] });
  expect(frames).toHaveLength(1);
  gate.resolve();
  expect(await queued).toMatchObject({ rev: 1 });
  expect(await shot).toMatchObject({ success: true, subscribers: 1 });
  expect(frames.map((frame) => frame.type)).toEqual(["snapshot", "delta", "camera"]);

  const finish = Promise.withResolvers<void>();
  const busy = boards.agentTx(agent, { type: "tx", id: "preview", board, ops: [] }, true, () => finish.promise);
  const pending = boards.camera(board, { action: "fit" });
  boards.v2Unsubscribe(viewer, board);
  expect(boards.status()).toMatchObject([{ id: board, viewers: 0 }]);
  const refused = expect(pending).rejects.toThrow("Open the board in a viewer first");
  finish.resolve();
  await busy;
  await refused;
  expect(boards.status()).toEqual([]);
  expect((await call("camera", { action: "fit" })).status).toBe(409);
  expect(boards.status()).toEqual([]);
});

test("archive waits for a running write and refuses jobs queued behind it", async () => {
  const { boards, viewer } = setup();
  await boards.v2Subscribe(viewer, board, undefined, true);
  const gate = Promise.withResolvers<void>();
  const first = boards.agentTx(agent, { type: "tx", id: "first", board, ops: [] }, false, async (draft) => {
    await gate.promise;
    draft.create({ id: "first", type: "rectangle", x: 0, y: 0 });
  });
  const archive = boards.lifecycle(board, "archive");
  const stale = boards.agentTx(
    agent,
    { type: "tx", id: "stale", board, ops: [{ op: "create", element: rect("stale") }] },
    false,
  );
  const refused = expect(stale).rejects.toThrow("Board archived");
  gate.resolve();
  expect(await first).toMatchObject({ rev: 1 });
  expect(await archive).toEqual({ id: board, archived: true });
  await refused;
  await boards.lifecycle(board, "restore");
  expect(boards.status()).toEqual([]);
  await boards.v2Subscribe(viewer, board);
  expect(
    boards
      .read(board)
      .shorthandElements()
      .map((element) => element.id),
  ).toEqual(["first"]);
});

test("closing the last discussion socket retires the board through the engine's websocket handler", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v2-discussion-live-"));
  try {
    const engine = await spawnEngine(dir);
    try {
      expect((await fetch(engine.base + "/v2/boards/live", { method: "POST" })).status).toBe(201);
      const status = async () =>
        ((await (await fetch(engine.base + "/v2/status")).json()) as { boards: unknown[] }).boards;
      const reviewer = new WebSocket(engine.socket + "v2/boards/live/discussion");
      try {
        const initial = await new Promise<string>((resolve, reject) => {
          reviewer.onmessage = (event) => resolve(String(event.data));
          reviewer.onerror = () => reject(Error("Discussion socket could not open"));
        });
        expect(JSON.parse(initial)).toMatchObject({ review: { version: 0 } });
        expect(await status()).toMatchObject([{ id: board, viewers: 0 }]);
        reviewer.close();
        const end = performance.now() + 1000;
        while ((await status()).length && performance.now() < end) await Bun.sleep(5);
        expect(await status()).toEqual([]);
      } finally {
        reviewer.close();
      }
    } finally {
      await engine.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
