import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineProcess, engineEnv, spawnEngine } from "./support/engine-process.ts";
import { until } from "./support/v2-engine.ts";

const root = mkdtempSync(join(tmpdir(), "board-cli-compat-"));
const repo = join(import.meta.dir, "..");
const legacy = /^\/b\/[^/]+\/(?:api(?:\/|$)|health$)|^\/(?:boards|health)\/?$/;
const legacyRequests: string[] = [];
const deniedRequests: string[] = [];
let engine: EngineProcess;
let proxy: ReturnType<typeof Bun.serve>;
let target: string;

beforeAll(async () => {
  engine = await spawnEngine(root);
  proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (legacy.test(pathname)) {
        legacyRequests.push(`${req.method} ${pathname}`);
        return Response.json({ error: "Legacy HTTP disabled by CLI test" }, { status: 410 });
      }
      if (/^\/(?:b|v2\/boards)\/denied(?:\/|$)/.test(pathname)) {
        deniedRequests.push(`${req.method} ${pathname}`);
        return Response.json({ code: "forbidden", message: "Forbidden", error: "Forbidden" }, { status: 403 });
      }
      if (req.method === "POST" && pathname === "/v2/boards/race") {
        await fetch(engine.base + pathname, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
      }
      const upstream = new Request(engine.base + pathname + search, req);
      upstream.headers.delete("host");
      upstream.headers.set("accept-encoding", "identity");
      const response = await fetch(upstream, { redirect: "manual" });
      if (pathname === "/v2/boards/lost/patch" && response.ok) return new Response(null, { status: 502 });
      return response;
    },
  });
  target = proxy.url.origin;
}, 20000);

afterAll(async () => {
  proxy?.stop(true);
  await engine?.stop();
  rmSync(root, { recursive: true, force: true });
  expect(legacyRequests).toEqual([]);
});

async function run(entry: string, args: string[], { input = "", board = "compat", origin = target } = {}) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd: root,
    env: engineEnv(root, {
      BOARD: "",
      HC_TERMINAL_ID: "",
      EXCALIDRAW_BOARD: "",
      BOARD_URL: origin,
      CANVAS_SIDECAR_PORT: new URL(origin).port,
      EXPRESS_SERVER_URL: `${origin}/b/${board}`,
      NO_PROXY: "*",
    }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input) proc.stdin.write(input);
  proc.stdin.end();
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

const modern = (board: string, ...args: string[]) =>
  run(join(repo, "cli/board.ts"), [...args, "--board", board, "--json"]);
const old = (board: string, args: string[], input = "", prefix = ["canvas"]) =>
  run(join(repo, "cli/excalidraw.ts"), [...prefix, ...args, "--board", board], { input });
const upstream = (board: string, args: string[], input = "", origin = target) =>
  run(join(repo, "src/board/cli.ts"), args, { input, board, origin });

function output(result: Awaited<ReturnType<typeof run>>) {
  expect(result.code, result.err || result.out).toBe(0);
  expect(result.err).toBe("");
  return result.out;
}

const json = (result: Awaited<ReturnType<typeof run>>) => JSON.parse(output(result));
const box = { id: "card", type: "rectangle", x: 1, y: 2, width: 100, height: 60, locked: true };

test("legacy reads never create boards and a concurrent creator can win", async () => {
  for (const args of [
    ["status"],
    ["query"],
    ["get", "card"],
    ["describe"],
    ["export"],
    ["snapshot", "list"],
    ["block", "list"],
  ]) {
    expect((await old("readtypo", args)).code).not.toBe(0);
    expect((await fetch(engine.base + "/v2/boards/readtypo/status")).status).toBe(404);
  }
  expect((await old("readtypo", ["apply", "-"], JSON.stringify({ delete: ["card"] }))).code).toBe(1);
  expect((await fetch(engine.base + "/v2/boards/readtypo/status")).status).toBe(404);
  expect(json(await old("race", ["add", "--one", JSON.stringify(box)]))).toMatchObject({ count: 1 });
  expect(json(await modern("race", "get", "card"))).toMatchObject({ rev: 1, element: box });
}, 15000);

test("a lost write response warns the caller without retrying", async () => {
  const result = await old("lost", ["add", "--one", JSON.stringify(box)]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("Outcome unknown");
  expect(json(await modern("lost", "get", "card"))).toMatchObject({ rev: 1, element: box });
});

test("explicit and implicit creation stay scoped to their CLI grammars", async () => {
  expect((await modern("typo", "add", JSON.stringify(box))).code).toBe(1);
  expect((await old("typo", ["add", "--one", JSON.stringify(box)], "", ["board", "canvas"])).code).toBe(2);
  expect((await fetch(`${engine.base}/v2/boards/typo/status`)).status).toBe(404);

  for (const [board, prefix] of [
    ["bare", []],
    ["compat", ["canvas"]],
  ] as const) {
    expect((await fetch(`${engine.base}/v2/boards/${board}/status`)).status).toBe(404);
    expect(json(await old(board, ["add", "--one", JSON.stringify(box)], "", [...prefix]))).toMatchObject({
      success: true,
      count: 1,
      elements: [box],
    });
    expect(json(await modern(board, "get", "card"))).toMatchObject({ rev: 1, element: box });
  }

  expect(json(await old("compat", ["status"]))).toMatchObject({
    board: "compat",
    status: "healthy",
    elements_count: 1,
    websocket_clients: 0,
    url: `${target}/b/compat`,
  });
  const listOutput = json(await run(join(repo, "cli/excalidraw.ts"), ["canvas", "list"]));
  expect(listOutput).toMatchObject({
    success: true,
    boards: expect.arrayContaining([{ id: "compat", elements: 1, viewers: 0 }]),
  });

  json(await modern("bare", "archive"));
  const archived = await old("bare", ["add", "--one", JSON.stringify(box)], "", []);
  expect(archived).toMatchObject({ code: 1, out: "" });
  expect(archived.err).toContain("Board archived");
  const list = await fetch(`${engine.base}/v2/boards`);
  expect(await list.json()).toMatchObject({ archived: expect.arrayContaining(["bare"]) });

  const denied = await old("denied", ["add", "--one", JSON.stringify(box)]);
  expect(denied).toEqual({ code: 1, out: "", err: "Error: Forbidden\n" });
  expect(deniedRequests).not.toContain("POST /v2/boards/denied");
  expect((await fetch(`${engine.base}/v2/boards/denied/status`)).status).toBe(404);
}, 15000);

test("old block verbs and named snapshots preserve payloads, source bytes and members", async () => {
  json(await modern("blocks", "create"));
  const call = (args: string[], input = "") => old("blocks", args, input);
  const source = "flowchart LR\nA[API] --> B[Cache]\n";
  const { block } = json(await call(["block", "put", "flow", "-", "--at", "40,-20"], source));
  expect(output(await call(["block", "source", "flow"]))).toBe(source);

  const saved = json(await call(["snapshot", "save", "before move"]));
  expect(saved).toEqual({
    success: true,
    name: "before move",
    elements: expect.any(Number),
    createdAt: expect.any(String),
  });
  // Save reports the shorthand scene. Listing reports persisted metadata (including derived labels).
  const snapshots = json(await call(["snapshot", "list"]));
  expect(snapshots).toEqual([{ name: saved.name, elementCount: expect.any(Number), createdAt: expect.any(String) }]);
  expect(json(await call(["block", "move", "flow", "--at=-15,50"]))).toEqual({
    success: true,
    block: { ...block, x: -15, y: 50 },
  });
  expect(json(await call(["block", "detach", "flow"]))).toEqual({ success: true, id: "flow", detached: true });
  expect(json(await call(["block", "list"]))).toEqual([]);
  expect(json(await call(["get", block.members[0]]))).toMatchObject({ id: block.members[0] });

  expect(json(await call(["snapshot", "restore", saved.name]))).toEqual({
    success: true,
    name: saved.name,
    restored: snapshots[0].elementCount,
  });
  expect(json(await call(["block", "get", "flow"]))).toEqual(block);
  expect(json(await call(["block", "remove", "flow"]))).toEqual({ success: true, id: "flow", detached: false });
  expect(json(await call(["block", "list"]))).toEqual([]);
  expect(await call(["get", block.members[0]])).toEqual({
    code: 1,
    out: "",
    err: `Error: Element with ID ${block.members[0]} not found\n`,
  });
  expect(await call(["snapshot", "restore", "missing"])).toEqual({
    code: 1,
    out: "",
    err: 'Error: Snapshot "missing" not found\n',
  });
}, 20000);

test("direct upstream CLI keeps its environment, query flags, camera and exit codes", async () => {
  const board = "upstream";
  json(await modern(board, "create"));
  const call = (args: string[], input = "") => upstream(board, args, input);
  expect(json(await call(["add"], JSON.stringify([box, { ...box, id: "far", x: 700 }])))).toMatchObject({
    success: true,
    count: 2,
  });
  expect(
    json(await call(["query", "--type", "rectangle", "--bbox", "1,2,1,2", "--filter", "locked=true"])),
  ).toMatchObject([box]);
  expect(await call(["get"])).toEqual({
    code: 2,
    out: "",
    err: "Error: Usage: get <id>\nUsage: get <id>\n",
  });
  const attempt = await call(
    ["apply", "-"],
    JSON.stringify({
      create: [{ ...box, id: "partial" }],
      update: [{ id: "missing", set: { x: 10 } }],
      delete: ["far"],
    }),
  );
  expect(attempt).toEqual({ code: 1, out: "", err: "Error: Element with ID missing not found\n" });
  expect(json(await modern(board, "status")).rev).toBe(1);
  expect(json(await call(["get", "far"]))).toMatchObject({ id: "far" });

  const svg = output(
    await call(["screenshot", "--format=svg", "--ids", "card", "--no-background", "--no-embed-fonts"]),
  );
  expect(svg).toMatch(/<svg\b/);
  expect(svg).toEndWith("</svg>\n");

  const pan = ["camera", "pan", "-25", "16", "--viewer", "mac", "--duration", "25", "--padding", "12", "--zoom", "2"];
  expect(await call(pan)).toEqual({ code: 1, out: "", err: "Error: Open the board in a viewer first\n" });
  const before = json(await modern(board, "status")).rev;
  const ws = new WebSocket(`${engine.base.replace(/^http:/, "ws:")}/v2`);
  const messages: Record<string, unknown>[] = [];
  ws.onmessage = ({ data }) => messages.push(JSON.parse(String(data)));
  try {
    await until(() => ws.readyState === WebSocket.OPEN, "viewer connection");
    ws.send(JSON.stringify({ type: "hello", protocol: 2, client: { id: "cli-viewer", kind: "web" } }));
    await until(() => messages.some((m) => m.type === "welcome"), "viewer welcome");
    ws.send(JSON.stringify({ type: "sub", board }));
    await until(() => messages.some((m) => m.type === "snapshot"), "viewer subscription");
    const shot = { type: "camera", action: "pan", viewer: "mac", duration: 25, padding: 12, x: -25, y: 16, zoom: 2 };
    expect(json(await call(pan))).toEqual({ success: true, subscribers: 1, shot });
    expect(await until(() => messages.find((m) => m.type === "camera"), "camera broadcast")).toEqual({
      ...shot,
      board,
    });
    expect(json(await modern(board, "status")).rev).toBe(before);
  } finally {
    ws.close();
  }

  const closed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const unreachable = `http://127.0.0.1:${closed.port}`;
  closed.stop();
  const result = await upstream("offline", ["get", "card"], "", unreachable);
  expect(result).toMatchObject({ code: 3, out: "" });
  expect(result.err).toContain("is unreachable");
}, 20000);
