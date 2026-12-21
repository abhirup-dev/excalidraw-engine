import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBoardPath } from "../client/board-address.ts";
import type { ServerMessage } from "../src/protocol/index.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { sidecarFetch } from "../src/sidecar/http.ts";
import { boardOrigin, probeTailnet, probeTailnetSync, TailscaleMissing, tailnet } from "../src/sidecar/tailnet.ts";
import { parseDiscussion, viewerAsset } from "../src/sidecar/viewer.ts";
import { healthy, spawnEngine } from "./support/engine-process.ts";
import { rect, until } from "./support/v2-engine.ts";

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
  const fetch = sidecarFetch(new Registry(async () => []), "", () => {}, { hosts: () => ["box.tailnet.ts.net"] });
  const server = { port: 3077, upgrade: () => false } as never;
  const write = (origin: string, id = "blocked") =>
    fetch(
      new Request(`http://box.tailnet.ts.net:3077/v2/boards/${id}`, {
        method: "POST",
        headers: { host: "box.tailnet.ts.net:3077", origin, "content-type": "application/json" },
        body: "{}",
      }),
      server,
    ) as Promise<Response>;
  expect((await write("http://box.tailnet.ts.net:3077", "http")).status).toBe(201);
  expect((await write("https://box.tailnet.ts.net:3077", "https")).status).toBe(201);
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

test("discussion messages accept review changes and reject legacy scene frames or handshakes", () => {
  const change = { epoch: "current", version: 0, requestId: "review", ops: [], labels: {} };
  expect(parseDiscussion(JSON.stringify(change))).toEqual(change);
  expect(() => parseDiscussion(JSON.stringify({ kind: "board", board: "b", msg: { type: "subscribe" } }))).toThrow();
  expect(() => parseDiscussion(JSON.stringify({ token: "old-link" }))).toThrow();
  const legacy = { version: 0, value: JSON.stringify({ threads: [], labels: {} }) };
  expect(() => parseDiscussion(JSON.stringify(legacy))).toThrow();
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
      AGENT_BOARDS_LOGS_DIR: join(state, "logs"),
    },
  });
  await healthy(port);
  return { proc, base, port };
}

test("browser pages and V2 sessions open the same board", async () => {
  const state = join(scratch, "engine");
  const board = "web-viewer";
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
    const viewerBoard = `${base}/v2/boards/${board}`;
    expect((await fetch(viewerBoard, { method: "POST" })).status).toBe(201);
    const seed = await fetch(viewerBoard + "/tx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "seed", ops: [{ op: "create", element: rect("seed-box") }] }),
    });
    expect(seed.status).toBe(200);
    const retired = await fetch(`${base}/boards/${board}`, { headers: html, redirect: "manual" });
    expect(retired.status).toBe(404);
    expect(retired.headers.has("location")).toBe(false);
    const list = await fetch(`${base}/`, { headers: html });
    expect(list.headers.get("content-type")).toContain("text/html");
    expect(await list.text()).toContain(`href="/b/${board}"`);
    expect(await (await fetch(`${base}/v2/boards`)).json()).toMatchObject({
      boards: expect.arrayContaining([expect.objectContaining({ id: board })]),
    });
    const page = await fetch(`${base}/b/${board}`, { headers: html });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(`ws://127.0.0.1:${port}`);
    expect(await page.text()).toContain("<title>viewer</title>");
    const script = await fetch(`${base}/viewer.js`);
    expect(script.status).toBe(200);
    const headers = { "if-none-match": script.headers.get("etag")! };
    expect((await fetch(`${base}/viewer.js`, { headers })).status).toBe(304);
    writeFileSync(join(state, "viewer", "viewer.js"), "console.log(2)");
    expect(await (await fetch(`${base}/viewer.js`, { headers })).text()).toBe("console.log(2)");
    expect((await fetch(`${base}/v2/health`, { headers: { host: `evil.example:${port}` } })).status).toBe(403);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/v2`, { headers: { origin: base } });
    const received: ServerMessage[] = [];
    ws.onmessage = (event) => received.push(JSON.parse(String(event.data)));
    try {
      await until(() => ws.readyState === WebSocket.OPEN, "v2 open");
      const send = (message: unknown) => ws.send(JSON.stringify(message));
      send({ type: "hello", protocol: 2, client: { id: "viewer", kind: "web" } });
      await until(() => received.some((m) => m.type === "welcome"), "welcome");
      send({ type: "sub", board });
      const snapshots = () => received.filter((m) => m.type === "snapshot");
      const parts = await until(() => snapshots()[0]?.parts, "snapshot");
      await until(() => snapshots().length === parts, "all snapshot parts");
      const scene = snapshots().flatMap((m) => m.elements);
      expect(scene).toMatchObject([{ id: "seed-box" }]);
      expect(scene.some((e) => "paints" in e)).toBe(false);
      send({
        type: "tx",
        board,
        id: "draw",
        ops: [{ op: "create", element: rect("from-viewer", 1) }],
      });
      const ack = await until(() => received.find((m) => m.type === "ack" && m.id === "draw"), "draw ack");
      expect(ack).toMatchObject({ board, rev: snapshots()[0]!.rev + 1 });
      const element = await fetch(`${base}/v2/boards/${board}/get?id=from-viewer`);
      expect(await element.json()).toMatchObject({ element: { id: "from-viewer", x: 1 } });
    } finally {
      ws.close();
    }
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test("V2 discussion edits survive archive and old-epoch writes conflict after restore", async () => {
  const root = mkdtempSync(join(scratch, "reviews-"));
  const engine = await spawnEngine(root);
  const url = engine.base + "/v2/boards/discuss";
  const change = async (method: string, path = "") =>
    expect((await fetch(url + path, { method, headers: { "content-type": "application/json" } })).ok).toBe(true);
  const connect = () => {
    const ws = new WebSocket(engine.socket + "v2/boards/discuss/discussion", { headers: { origin: engine.base } });
    const receive = () =>
      new Promise<{
        review: { epoch: string; version: number; value: string | null };
        conflict?: boolean;
        accepted?: string;
      }>((resolve, reject) => {
        ws.onmessage = (e) => resolve(JSON.parse(String(e.data)));
        ws.onerror = () => reject(Error("review socket failed"));
      });
    return { ws, receive };
  };
  try {
    await change("POST");
    const a = connect();
    const initial = (await a.receive()).review;
    const committed = a.receive();
    const thread = {
      id: "note",
      ids: [],
      messages: [{ id: "first", text: "Check this board", created: 1, links: [] }],
      resolved: false,
      created: 1,
    };
    a.ws.send(
      JSON.stringify({
        epoch: initial.epoch,
        version: initial.version,
        requestId: "save-note",
        ops: [{ op: "comment.put", thread }],
        labels: {},
      }),
    );
    const saved = await committed;
    expect(saved).toMatchObject({
      accepted: "save-note",
      conflict: false,
      review: { version: initial.version + 1, epoch: initial.epoch },
    });
    const before = saved.review;
    expect(JSON.parse(before.value ?? "")).toMatchObject({ threads: [thread] });
    await change("DELETE");
    for (let i = 0; i < 50 && a.ws.readyState !== 3; i++) await Bun.sleep(10);
    expect(a.ws.readyState).toBe(3);
    await change("POST", "/restore");
    const b = connect();
    const current = (await b.receive()).review;
    expect(current.version).toBe(before.version);
    expect(current.value).toBe(before.value);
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
    const chunk = "chunk-a1b2c3d4.js";
    for (const name of ["viewer.js", "viewer.css", chunk]) {
      const path = join(state, "viewer", name);
      const get = (encoding: string, etag = "") =>
        fetch(base + "/" + name, {
          headers: { "accept-encoding": encoding, "if-none-match": etag },
          decompress: false,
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
      const expectedCache = name === chunk ? "public, max-age=31536000, immutable" : "private, no-cache";
      for (const res of [raw, zipped, cached]) {
        expect(res.headers.get("vary")).toBe("Accept-Encoding");
        expect(res.headers.get("cache-control")).toBe(expectedCache);
      }
      expect((await get("identity", zipped.headers.get("etag")!)).status).toBe(200);
      expect((await fetch(base + "/" + name + ".gz")).status).toBe(404);
      writeFileSync(path, "/* updated */");
      expect(await (await get("gzip")).text()).toBe("/* updated */");
    }

    // Fonts remain non-immutable because some font filenames are unhashed.
    const fontPath = join(state, "viewer", "fonts", "Excalifont", "Regular.woff2");
    mkdirSync(join(state, "viewer", "fonts", "Excalifont"), { recursive: true });
    writeFileSync(fontPath, "font");
    const font = await fetch(`${base}/fonts/Excalifont/Regular.woff2`);
    expect(font.status).toBe(200);
    expect(font.headers.get("cache-control")).toBe("private, no-cache");

    // Narrow asset routes: reject direct .gz, non-content-hashed chunk paths, and traversal.
    for (const bad of [
      "/viewer.js.gz",
      "/viewer.css.gz",
      "/chunk-a1b2c3d4.js.gz",
      "/chunk-short.js",
      "/chunk-123456789.js",
      "/chunk-ABCD1234.js",
      "/chunk-a1b2c3d4.css",
      "/chunk-a1b2c3d4.js.map",
      "/other-a1b2c3d4.js",
      "/sub/chunk-a1b2c3d4.js",
      "/fonts/a//b.woff2",
      "/fonts/a%2fb.woff2",
    ]) {
      expect((await fetch(base + bad)).status, bad).toBe(404);
    }
    // Raw unnormalized paths (fetch normalizes dot-segments before sending).
    for (const bad of [
      "viewer.js",
      "/../viewer.js",
      "/fonts/../viewer.js",
      "/fonts/a/./b.woff2",
      "/fonts/a//b.woff2",
      "/%2e%2e/viewer.js",
      "/chunk-a1b2c3d4.js/../viewer.js",
      "/fonts\\viewer.js",
      "/chunk-a1b2c3d4.js.gz",
    ]) {
      expect(await viewerAsset(join(state, "viewer"), bad, "127.0.0.1", new Headers()), bad).toBeNull();
    }
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test("mobile build splits web chunks with gzip, cleans stale outputs, and keeps native single-file", () => {
  const out = mkdtempSync(join(scratch, "build-"));
  const run = (args: string[]) =>
    Bun.spawnSync([process.execPath, "build.ts", ...args], {
      cwd: join(import.meta.dir, "..", "mobile"),
      env: { ...process.env, BOARDS_BUILD_DIR: out },
      stderr: "pipe",
    });

  const stale = ["chunk-stale123.js", "chunk-stale123.js.gz", "viewer.js.gz.tmp", "viewer.css.gz.tmp"];
  const keep = "chunk-keep-me.js";
  for (const name of [...stale, keep]) writeFileSync(join(out, name), "stale");

  const web = run([]);
  expect(web.exitCode, web.stderr.toString()).toBe(0);
  const webFiles = readdirSync(out);
  for (const name of stale) expect(webFiles).not.toContain(name);
  expect(webFiles).toContain(keep);
  expect(webFiles).toContain("viewer.js");
  expect(webFiles).toContain("viewer.js.gz");
  expect(webFiles).toContain("viewer.css");
  expect(webFiles).toContain("viewer.css.gz");
  expect(webFiles.some((name) => name.endsWith(".gz.tmp"))).toBe(false);
  const chunks = webFiles.filter((name) => /^chunk-[0-9a-z]{8}\.js$/.test(name));
  expect(chunks.length).toBeGreaterThan(0);
  for (const name of chunks) expect(existsSync(join(out, name + ".gz"))).toBe(true);

  const native = run(["--native"]);
  expect(native.exitCode, native.stderr.toString()).toBe(0);
  const nativeFiles = readdirSync(out);
  expect(nativeFiles).toContain("viewer.js");
  expect(nativeFiles).toContain("viewer.css");
  expect(nativeFiles.some((name) => /^chunk-[0-9a-z]{8}\.js$/.test(name))).toBe(false);
  expect(nativeFiles).toContain(keep);
  expect(nativeFiles.some((name) => name.endsWith(".gz") || name.endsWith(".gz.tmp"))).toBe(false);
});
