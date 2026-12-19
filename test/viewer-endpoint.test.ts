import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBoardPath } from "../client/board-address.ts";
import { sidecarFetch } from "../src/sidecar/http.ts";
import { boardOrigin, probeTailnet, probeTailnetSync, TailscaleMissing, tailnet } from "../src/sidecar/tailnet.ts";
import { parseViewerMessage, stripPaints } from "../src/sidecar/viewer.ts";
import { FIXTURE_BOARD, SCENE_PATH } from "./fixtures/base.ts";
import { healthy, spawnEngine } from "./support/engine-process.ts";

const root = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "viewer-endpoint-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("tailnet identity comes from tailscale status, null unless Running", () => {
  const status = (state: string) => () =>
    JSON.stringify({
      BackendState: state,
      Self: { TailscaleIPs: ["fd7a::1", "100.64.1.2"], DNSName: "box.tailnet.ts.net.", HostName: "Box" },
    });
  expect(tailnet(status("Running"))).toEqual({ ip: "100.64.1.2", dnsName: "box.tailnet.ts.net", hostName: "box" });
  expect(tailnet(status("Stopped"))).toBeNull();
  expect(tailnet(() => null)).toBeNull();
  expect(tailnet(() => "not json")).toBeNull();
  const net = { ip: "100.64.1.2", dnsName: "box.tailnet.ts.net", hostName: "box" };
  expect(boardOrigin(3077, null, net)).toBe("http://box.tailnet.ts.net:3077");
  expect(boardOrigin(3077, null, { ...net, dnsName: null })).toBe("http://100.64.1.2:3077");
  expect(boardOrigin(3077, null, null)).toBe("http://localhost:3077");
  expect(boardOrigin(3077, "http://boards.example:80", net)).toBe("http://boards.example:80");
});

test("a tailnet probe says why there is no listener; the engine's re-check runs off the event loop", async () => {
  const missing = () => {
    throw new TailscaleMissing();
  };
  expect(probeTailnetSync(missing)).toEqual({
    net: null,
    reason: "tailscale is not installed (no `tailscale` on PATH)",
  });
  expect(probeTailnetSync(() => JSON.stringify({ BackendState: "NeedsLogin" })).reason).toBe("tailscale is NeedsLogin");
  // IPv6 only: the engine binds the Tailscale IPv4 and never the IPv6.
  const v6 = JSON.stringify({ BackendState: "Running", Self: { TailscaleIPs: ["fd7a:115c:a1e0::1"] } });
  expect(probeTailnetSync(() => v6)).toEqual({ net: null, reason: "this machine has no Tailscale IPv4 address" });
  expect(probeTailnetSync(() => null).reason).toContain("tailscale status failed");
  const running = JSON.stringify({
    BackendState: "Running",
    Self: { TailscaleIPs: ["100.64.1.2"], DNSName: "box.ts.net." },
  });
  expect(await probeTailnet(async () => running)).toEqual({
    net: { ip: "100.64.1.2", dnsName: "box.ts.net", hostName: "box" },
    reason: null,
  });
  expect((await probeTailnet(async () => missing())).reason).toContain("not installed");
});

test("the same-origin check accepts the page's own host over http and https, nothing else", async () => {
  const fetch = sidecarFetch({} as never, "", () => {}, { hosts: () => ["box.tailnet.ts.net"] });
  const server = { port: 3077, upgrade: () => false } as never;
  const write = (origin: string) =>
    fetch(
      new Request("http://box.tailnet.ts.net:3077/b/x/api/snapshots", {
        method: "POST",
        headers: { host: "box.tailnet.ts.net:3077", origin, "content-type": "application/json" },
        body: "{}",
      }),
      server,
    ) as Promise<Response>;
  for (const ok of ["http://box.tailnet.ts.net:3077", "https://box.tailnet.ts.net:3077"])
    expect((await write(ok)).status).not.toBe(403);
  for (const bad of ["https://box.tailnet.ts.net:4000", "https://evil.example", "ftp://box.tailnet.ts.net:3077"])
    expect((await write(bad)).status).toBe(403);
});

test("board paths are stateless same-origin addresses with no token", () => {
  const o = "http://box.tailnet.ts.net:3077";
  expect(parseBoardPath(`${o}/b/my-board`, o)).toEqual({
    board: "my-board",
    url: `${o}/b/my-board`,
  });
  expect(parseBoardPath(`${o}/b/my-board/`, o)?.board).toBe("my-board");
  expect(parseBoardPath(`${o}/b/my-board`, "http://other:3077")).toBeNull();
  expect(parseBoardPath(`${o}/b/../x`, o)).toBeNull();
  expect(parseBoardPath(`${o}/b/a/api/elements`, o)).toBeNull();
});

test("viewer messages: ops for its board and reviews only; paints never reach the browser", () => {
  const ops = JSON.stringify({ kind: "board", board: "b", msg: { type: "ops", ops: [{ op: "remove", ids: ["x"] }] } });
  expect(parseViewerMessage("b", ops).kind).toBe("ops");
  expect(() => parseViewerMessage("other", ops)).toThrow();
  expect(() => parseViewerMessage("b", JSON.stringify({ kind: "board", board: "b", msg: { type: "undo" } }))).toThrow();
  expect(parseViewerMessage("b", JSON.stringify({ token: "old-link" })).kind).toBe("ignore");
  expect(
    parseViewerMessage("b", JSON.stringify({ version: 0, value: JSON.stringify({ threads: [], labels: {} }) })).kind,
  ).toBe("review");
  expect(() => parseViewerMessage("b", JSON.stringify({ version: 0, value: "{bad" }))).toThrow();
  const scene = JSON.stringify({
    kind: "board",
    board: "b",
    msg: { type: "scene", rev: 1, elements: [{ id: "a", paints: [1] }] },
  });
  expect(JSON.parse(stripPaints(scene)).msg.elements).toEqual([{ id: "a" }]);
});

async function engine(state: string) {
  const viewerDir = join(state, "viewer");
  mkdirSync(viewerDir, { recursive: true });
  writeFileSync(join(viewerDir, "index.html"), "<!doctype html><title>viewer</title>");
  writeFileSync(join(viewerDir, "viewer.js"), "console.log(1)");
  // Port 0 and its own state, loopback only (test/support/engine-process.ts).
  const { proc, base, port } = await spawnEngine(state, {
    env: {
      AGENT_BOARDS_STATE_DIR: state,
      AGENT_BOARDS_VIEWER_DIR: viewerDir,
      HERDR_DRAW_BOARDS: join(state, "boards"),
      HERDR_DRAW_LOGS: join(state, "logs"),
    },
  });
  await healthy(port);
  return { proc, base, port };
}

test("browsers get the board list and viewer, API clients keep JSON and REST, viewer socket syncs", async () => {
  const state = join(scratch, "engine");
  mkdirSync(join(state, "boards"), { recursive: true });
  copyFileSync(SCENE_PATH, join(state, "boards", `${FIXTURE_BOARD}.excalidraw`));
  const { proc, base, port } = await engine(state);
  try {
    const html = { accept: "text/html,application/xhtml+xml" };
    const resource = base + "/v2/boards/lifecycle";
    const pageUrl = base + "/b/lifecycle";
    expect((await fetch(pageUrl, { headers: html })).status).toBe(404);
    expect((await fetch(resource, { method: "POST" })).status).toBe(201);
    expect((await fetch(pageUrl, { headers: html })).status).toBe(200);
    expect((await fetch(resource, { method: "DELETE" })).status).toBe(200);
    expect((await fetch(pageUrl, { headers: html })).status).toBe(404);
    expect((await fetch(resource + "/restore", { method: "POST" })).status).toBe(200);
    const retired = await fetch(`${base}/boards/${FIXTURE_BOARD}#old`, { headers: html });
    expect(retired.status).toBe(200);
    expect(retired.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await retired.text()).toContain(`href="/b/${FIXTURE_BOARD}"`);
    const list = await fetch(`${base}/`, { headers: html });
    expect(list.headers.get("content-type")).toContain("text/html");
    expect(await list.text()).toContain(`href="/b/${FIXTURE_BOARD}"`);
    expect(
      ((await (await fetch(`${base}/`)).json()) as { boards: { id: string }[] }).boards.map((b) => b.id),
    ).toContain(FIXTURE_BOARD);
    const page = await fetch(`${base}/b/${FIXTURE_BOARD}`, { headers: html });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(`ws://127.0.0.1:${port}`);
    expect(await page.text()).toContain("<title>viewer</title>");
    const script = await fetch(`${base}/viewer.js`);
    expect(script.status).toBe(200);
    const headers = { "if-none-match": script.headers.get("etag")! };
    expect((await fetch(`${base}/viewer.js`, { headers })).status).toBe(304);
    writeFileSync(join(state, "viewer", "viewer.js"), "console.log(2)");
    expect(await (await fetch(`${base}/viewer.js`, { headers })).text()).toBe("console.log(2)");
    expect((await fetch(`${base}/b/${FIXTURE_BOARD}/health`)).status).toBe(200);
    const rest = (await (await fetch(`${base}/b/${FIXTURE_BOARD}/api/elements`)).json()) as { elements: unknown[] };
    expect(rest.elements.length).toBeGreaterThan(10);
    expect((await fetch(`${base}/health`, { headers: { host: `evil.example:${port}` } })).status).toBe(403);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/b/${FIXTURE_BOARD}/socket`, {
      headers: { origin: `http://127.0.0.1:${port}` },
    });
    const got: { review?: unknown; msg?: { type: string; elements?: { id: string; paints?: unknown }[] } }[] = [];
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("viewer socket failed"));
    });
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(30);
      expect(ok()).toBe(true);
    };
    await until(() => got.some((m) => m.msg?.type === "scene"));
    expect(got[0]).toHaveProperty("review");
    const scene = got.find((m) => m.msg?.type === "scene")?.msg?.elements ?? [];
    // The socket carries the canonical elements: the saved file's, generated labels included (REST folds those
    // into their container's `label`, so it lists fewer).
    const saved = JSON.parse(readFileSync(SCENE_PATH, "utf8")) as { elements: { isDeleted?: boolean }[] };
    expect(scene.length).toBe(saved.elements.filter((e) => !e.isDeleted).length);
    expect(rest.elements.length).toBeLessThanOrEqual(scene.length);
    expect(scene.some((e) => "paints" in e)).toBe(false);
    ws.send(
      JSON.stringify({
        kind: "board",
        board: FIXTURE_BOARD,
        msg: {
          type: "ops",
          ops: [{ op: "create", element: { id: "from-viewer", type: "rectangle", x: 1, y: 2, width: 30, height: 20 } }],
        },
      }),
    );
    await until(() => got.some((m) => m.msg?.type === "patch"));
    const el = await fetch(`${base}/b/${FIXTURE_BOARD}/api/elements/from-viewer`);
    expect(el.status).toBe(200);
    // A duplicate ID rejects the entire batch. Both legacy transports must signal the refusal.
    for (const socket of [ws, new WebSocket(`ws://127.0.0.1:${port}/`)]) {
      const messages: string[] = [];
      socket.onmessage = (e) => messages.push(JSON.parse(String(e.data)).msg?.type);
      let closed = 0;
      socket.onclose = (e) => {
        closed = e.code;
      };
      await until(() => socket.readyState === 1);
      socket.send(
        JSON.stringify({
          kind: "board",
          board: FIXTURE_BOARD,
          msg: { type: "ops", ops: [{ op: "create", element: { id: "from-viewer", type: "rectangle", x: 99, y: 2 } }] },
        }),
      );
      await until(() => closed !== 0);
      expect(closed).toBe(4409);
      expect(messages).toEqual(["refused"]);
    }
    const after = await fetch(`${base}/b/${FIXTURE_BOARD}/api/elements/from-viewer`);
    expect(await after.json()).toMatchObject({ element: { x: 1 } });
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test("review-only peers close on archive and a queued old-epoch edit conflicts at the same version", async () => {
  const root = mkdtempSync(join(scratch, "reviews-"));
  const engine = await spawnEngine(root);
  const url = engine.base + "/v2/boards/discuss";
  const change = async (method: string, path = "") =>
    expect((await fetch(url + path, { method, headers: { "content-type": "application/json" } })).ok).toBe(true);
  const connect = () => {
    const ws = new WebSocket(engine.socket + "v2/boards/discuss/discussion", { headers: { origin: engine.base } });
    const receive = () =>
      new Promise<{ review: { epoch: string; version: number }; conflict?: boolean }>((resolve, reject) => {
        ws.onmessage = (e) => resolve(JSON.parse(String(e.data)));
        ws.onerror = () => reject(Error("review socket failed"));
      });
    return { ws, receive };
  };
  try {
    await change("POST");
    const a = connect();
    const before = (await a.receive()).review;
    await change("DELETE");
    for (let i = 0; i < 50 && a.ws.readyState !== 3; i++) await Bun.sleep(10);
    expect(a.ws.readyState).toBe(3);
    await change("POST", "/restore");
    const b = connect();
    const current = (await b.receive()).review;
    expect(current.version).toBe(before.version);
    expect(current.epoch).not.toBe(before.epoch);
    const response = b.receive();
    b.ws.send(
      JSON.stringify({ epoch: before.epoch, version: before.version, requestId: "stale", ops: [], labels: {} }),
    );
    expect(await response).toMatchObject({ conflict: true, review: current });
    const closed = new Promise<number>((resolve) => {
      b.ws.onclose = (event) => resolve(event.code);
    });
    b.ws.send(JSON.stringify({ kind: "board", board: "discuss", msg: { type: "subscribe" } }));
    expect(await closed).toBe(4000);
  } finally {
    await engine.stop();
  }
});

test("bundle compression negotiates each representation and revalidates without exposing sidecars", async () => {
  const state = join(scratch, "compressed");
  const { base, proc } = await engine(state);
  try {
    for (const name of ["viewer.js", "viewer.css"]) {
      const path = join(state, "viewer", name);
      const get = (encoding: string, etag = "") => fetch(base + "/" + name, {
        headers: { "accept-encoding": encoding, "if-none-match": etag }, decompress: false,
      });
      const bytes = new TextEncoder().encode("/* original */");
      writeFileSync(path, bytes);
      expect((await get("gzip")).headers.has("content-encoding")).toBe(false);
      writeFileSync(path + ".gz", Bun.gzipSync(bytes));
      const raw = await get("br, gzip;q=0");
      expect(raw.headers.has("content-encoding")).toBe(false);
      expect(await raw.bytes()).toEqual(bytes);
      const zipped = await get("br, GZip;q=0.8", raw.headers.get("etag")!);
      expect(zipped.status).toBe(200);
      expect(zipped.headers.get("content-type")).toBe(raw.headers.get("content-type"));
      expect(zipped.headers.get("content-encoding")).toBe("gzip");
      expect(Bun.gunzipSync(await zipped.arrayBuffer())).toEqual(bytes);
      const cached = await get("gzip", zipped.headers.get("etag")!);
      expect(cached.status).toBe(304);
      for (const res of [raw, zipped, cached]) expect(res.headers.get("vary")).toBe("Accept-Encoding");
      expect((await get("identity", zipped.headers.get("etag")!)).status).toBe(200);
      expect((await fetch(base + "/" + name + ".gz")).status).toBe(404);
      writeFileSync(path, "/* updated */");
      expect(await (await get("gzip")).text()).toBe("/* updated */");
    }
  } finally {
    proc.kill();
    await proc.exited;
  }
});
