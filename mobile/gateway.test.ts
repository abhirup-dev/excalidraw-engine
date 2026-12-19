import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateway } from "../src/sharing/gateway";
import { openStore } from "../src/sharing/store";
import { origin, parseLink } from "../src/sharing/links";

const review = (text = "hi") =>
  JSON.stringify({
    threads: [
      {
        id: "t1",
        ids: [],
        resolved: false,
        created: 1,
        messages: [{ id: "m", text, created: 1, links: [] }],
      },
    ],
    labels: {},
  });
const opsFrame = (board: string, ops: unknown = [{ op: "remove", ids: ["x"] }]) =>
  JSON.stringify({ kind: "board", board, msg: { type: "ops", ops } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir: string,
  store: ReturnType<typeof openStore>,
  engine: ReturnType<typeof Bun.serve>,
  up: any[],
  engineWs: any[],
  gw: ReturnType<typeof gateway>,
  base: string;
function startEngine(port = 0) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req, s) {
      return s.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        engineWs.push(ws);
      },
      message(_, m) {
        up.push(String(m));
      },
    },
  });
}
const start = (opts = {}) => {
  gw = gateway(store, 0, "ws://127.0.0.1:" + engine.port + "/", {
    root: join(dir, "dist"),
    sweepMs: 30,
    authMs: 300,
    ...opts,
  });
  base = "http://127.0.0.1:" + gw.port;
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-"));
  mkdirSync(join(dir, "dist/fonts/Sub"), { recursive: true });
  for (const [f, c] of [
    ["index.html", "<html/>"],
    ["viewer.js", "js"],
    ["viewer.css", "css"],
    ["fonts/Sub/a.woff2", "font"],
  ])
    writeFileSync(join(dir, "dist", f), c);
  writeFileSync(join(dir, "secret.txt"), "secret");
  store = openStore(join(dir, "links.sqlite"));
  up = [];
  engineWs = [];
  engine = startEngine();
  start();
});
afterEach(() => {
  gw.stop(true);
  engine.stop(true);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const tokenOf = (url: string) => url.split("#")[1];
type Client = {
  ws: WebSocket;
  msgs: any[];
  closed: Promise<number>;
  open: Promise<void>;
  code: () => number | undefined;
};
function connect(board: string, auth?: string | null, sendRaw?: boolean): Client {
  const ws = new WebSocket("ws://127.0.0.1:" + gw.port + "/socket/" + board, {
    headers: { origin: "http://127.0.0.1:" + gw.port },
  } as any);
  const msgs: any[] = [];
  let code: number | undefined;
  ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
  const closed = new Promise<number>((r) =>
    ws.addEventListener("close", (e) => {
      code = e.code;
      r(e.code);
    }),
  );
  const open = new Promise<void>((r) =>
    ws.addEventListener("open", () => {
      if (auth != null) ws.send(sendRaw ? auth : JSON.stringify({ token: auth }));
      r();
    }),
  );
  return { ws, msgs, closed, open, code: () => code };
}
const until = async (f: () => boolean, ms = 2000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw Error("timeout");
    await sleep(10);
  }
};
const authed = async (board: string) => {
  const c = connect(board, tokenOf(store.grant(board)));
  await until(() => c.msgs.length > 0 && engineWs.length > 0);
  await until(() => up.some((m) => m.includes("subscribe")));
  return c;
};

describe("links", () => {
  test("grant mints a board-scoped link at the fixed origin", () => {
    const url = store.grant("b1");
    expect(origin).toBe("https://mtpl-10440.tail5d69e.ts.net:9443");
    expect(parseLink(url)?.board).toBe("b1");
    expect(parseLink(url.replace("/b1", "/b2") + "")?.board).toBe("b2");
    expect(parseLink(url.replace("https", "http"))).toBeNull();
    expect(parseLink(url + "?x=1")).toBeNull();
    expect(() => store.grant("../x")).toThrow();
  });
  test("tokens are stored hashed and scoped to their board", () => {
    const t = tokenOf(store.grant("a"));
    expect(store.allowed("a", t)).toBe(true);
    expect(store.allowed("b", t)).toBe(false);
    expect(store.allowed("a", t + "x")).toBe(false);
    expect(JSON.stringify(store.db.query("SELECT * FROM links").all())).not.toContain(t);
  });
  test("revoke is per board", () => {
    const a = tokenOf(store.grant("a")),
      b = tokenOf(store.grant("b"));
    store.revoke("a");
    expect(store.allowed("a", a)).toBe(false);
    expect(store.allowed("b", b)).toBe(true);
  });
  test("expired tokens are rejected and pruned on grant", () => {
    const t = tokenOf(store.grant("a", origin, -1));
    expect(store.allowed("a", t)).toBe(false);
    store.grant("a");
    expect(store.db.query("SELECT count(*) c FROM links").get()).toEqual({ c: 1 });
  });
  test("review writes are compare-and-swap and validate input", () => {
    expect(store.read("a")).toEqual({ version: 0, value: null as any });
    expect(store.write("a", 0, "v1")).toBe(true);
    expect(store.write("a", 0, "v2")).toBe(false);
    expect(store.write("a", 1, "v2")).toBe(true);
    expect(store.read("a")).toEqual({ version: 2, value: "v2" });
    for (const bad of [-1, 1.5, NaN, "1" as any]) expect(store.write("a", bad, "x")).toBe(false);
    expect(store.write("../a", 0, "x")).toBe(false);
    expect(store.read("a").version).toBe(2);
  });
});

describe("isolation", () => {
  test("a token for one board is refused on another", async () => {
    const c = connect("b", tokenOf(store.grant("a")));
    expect(await c.closed).toBe(4003);
    expect(up).toEqual([]);
  });
  test("missing/invalid auth frame closes", async () => {
    expect(await connect("a", "nope").closed).toBe(4003);
    expect(await connect("a", "{}", true).closed).toBe(4003);
    expect(await connect("a", "not json", true).closed).toBe(4000);
    expect(await connect("a", JSON.stringify({ token: 5 }), true).closed).toBe(4003);
  });
  test("unauthenticated socket times out", async () => {
    const c = connect("a", null);
    expect(await c.closed).toBe(4003);
  });
  test("oversized auth frame is rejected", async () => {
    expect(await connect("a", JSON.stringify({ token: "x".repeat(2000) }), true).closed).toBe(4000);
  });
  test("bad websocket paths and origins are refused", async () => {
    expect(
      (await fetch(base + "/socket/..%2fx", { headers: { origin: "http://127.0.0.1:" + gw.port } })).status,
    ).toBe(403);
    expect((await fetch(base + "/socket/a")).status).toBe(403);
    const evil = new WebSocket("ws://127.0.0.1:" + gw.port + "/socket/a", {
      headers: { origin: "https://evil.example" },
    } as any);
    const failed = await new Promise<boolean>((r) => {
      evil.onerror = () => r(true);
      evil.onopen = () => r(false);
    });
    expect(failed).toBe(true);
  });
  test("ops for another board are never forwarded", async () => {
    const c = await authed("a");
    const n = up.length;
    c.ws.send(opsFrame("other"));
    expect(await c.closed).toBe(4000);
    expect(up.length).toBe(n);
  });
  test("engine frames for other boards are dropped", async () => {
    const c = await authed("a");
    const f = (board: string, t: string) =>
      JSON.stringify({ kind: "board", board, msg: { type: "status", upstream: "connected", detail: t } });
    engineWs[0].send(f("other", "leak"));
    engineWs[0].send("garbage");
    engineWs[0].send(f("a", "ok"));
    await until(() => c.msgs.some((m) => m.msg?.detail === "ok"));
    expect(JSON.stringify(c.msgs)).not.toContain("leak");
  });
  test("review publish reaches only that board", async () => {
    const a1 = await authed("a"),
      a2 = await authed("a"),
      b = await authed("b");
    a1.ws.send(JSON.stringify({ version: 0, value: review() }));
    await until(() => a2.msgs.some((m) => m.review?.version === 1));
    await sleep(50);
    expect(b.msgs.some((m) => m.review?.version === 1)).toBe(false);
  });
});

describe("revocation and expiry", () => {
  test("revoke closes active connections of that board only", async () => {
    const a = await authed("a"),
      b = await authed("b");
    store.revoke("a");
    expect(await a.closed).toBe(4003);
    await sleep(100);
    expect(b.code()).toBeUndefined();
    expect(b.ws.readyState).toBe(1);
  });
  test("expiry closes an idle active connection", async () => {
    const c = connect("a", tokenOf(store.grant("a", origin, 250)));
    await until(() => c.msgs.length > 0);
    expect(await c.closed).toBe(4003);
  });
  test("revoked token cannot send", async () => {
    start({ sweepMs: 100000 });
    const c = await authed("a");
    store.revoke("a");
    c.ws.send(JSON.stringify({ version: 0, value: review() }));
    expect(await c.closed).toBe(4003);
    expect(store.read("a").version).toBe(0);
  });
  test("revoked token cannot reconnect", async () => {
    const t = tokenOf(store.grant("a"));
    store.revoke("a");
    expect(await connect("a", t).closed).toBe(4003);
  });
});

describe("review conflicts and validation", () => {
  test("stale write conflicts, answers sender only, keeps stored value", async () => {
    const a = await authed("a"),
      b = await authed("a");
    a.ws.send(JSON.stringify({ version: 0, value: review("one") }));
    await until(() => b.msgs.some((m) => m.review?.version === 1));
    expect(a.msgs.at(-1).conflict).toBe(false);
    const before = b.msgs.length;
    b.ws.send(JSON.stringify({ version: 0, value: review("two") }));
    await until(() => b.msgs.length > before);
    const r = b.msgs.at(-1);
    expect(r.conflict).toBe(true);
    expect(JSON.parse(r.review.value).threads[0].messages[0].text).toBe("one");
    await sleep(50);
    expect(a.msgs.filter((m) => m.conflict).length).toBe(0);
    expect(store.read("a").version).toBe(1);
  });
  test("initial frame carries the stored review", async () => {
    store.write("a", 0, review("seed"));
    const c = connect("a", tokenOf(store.grant("a")));
    await until(() => c.msgs.length > 0);
    expect(c.msgs[0].review.version).toBe(1);
  });
  for (const [name, payload] of Object.entries({
    "non-string value": { version: 0, value: 5 },
    "bad version": { version: "0", value: "{}" },
    "fractional version": { version: 0.5, value: "{}" },
    "malformed review": { version: 0, value: '{"threads":1}' },
    "invalid json review": { version: 0, value: "nope" },
    oversized: { version: 0, value: "x".repeat(500001) },
  }))
    test("rejects " + name, async () => {
      const c = await authed("a");
      c.ws.send(JSON.stringify(payload));
      expect(await c.closed).toBe(4000);
      expect(store.read("a").version).toBe(0);
    });
  test("rejects binary frames", async () => {
    const c = await authed("a");
    c.ws.send(new Uint8Array([1, 2, 3]));
    expect(await c.closed).toBe(4000);
  });
});

describe("ops forwarding and transport", () => {
  test("valid ops are forwarded verbatim; bad ops are not", async () => {
    const c = await authed("a");
    const good = opsFrame("a");
    c.ws.send(good);
    await until(() => up.includes(good));
    const n = up.length;
    for (const bad of [
      opsFrame("a", "x"),
      opsFrame("a", [{ op: "evil" }]),
      opsFrame("a", [1]),
      opsFrame("a", Array(2001).fill({ op: "remove", ids: [] })),
      JSON.stringify({ kind: "board", board: "a", msg: { type: "undo" } }),
      JSON.stringify({ kind: "board", board: "a", msg: { type: "subscribe" } }),
    ]) {
      const x = await authed("a");
      x.ws.send(bad);
      expect(await x.closed).toBe(4000);
    }
    expect(up.length - n).toBe(6 * 1); // only the six fresh clients' own subscribe frames
    expect(up.slice(n).every((m) => m.includes("subscribe"))).toBe(true);
  });
  test("scene and patch omit only renderer strokes, keeping media and custom fields", async () => {
    const c = await authed("a");
    const element = { id: "img", customData: { paints: "keep", agentFile: { id: "file" } } };
    for (const [type, field] of [["scene", "elements"], ["patch", "upsert"]] as const) {
      const msg = { type, [field]: [{ ...element, paints: [{ ops: [1, 2, 3] }] }] };
      engineWs[0].send(JSON.stringify({ kind: "board", board: "a", msg }));
      await until(() => c.msgs.some((x) => x.msg?.type === type));
      expect(c.msgs.find((x) => x.msg?.type === type)?.msg[field]).toEqual([element]);
    }
  });
  test("engine frames reach the client", async () => {
    const c = await authed("a");
    const m = JSON.stringify({
      kind: "board",
      board: "a",
      msg: { type: "history", canUndo: true, canRedo: false },
    });
    engineWs[0].send(m);
    await until(() => c.msgs.some((x) => x.msg?.type === "history"));
  });
  test("engine going away closes clients with 4010", async () => {
    const c = await authed("a");
    engineWs[0].close();
    expect(await c.closed).toBe(4010);
  });
  test("engine down at connect closes with 4010 and gateway survives", async () => {
    const port = engine.port;
    engine.stop(true);
    const c = connect("a", tokenOf(store.grant("a")));
    expect(await c.closed).toBe(4010);
    engine = startEngine(port);
    const d = await authed("a");
    expect(d.ws.readyState).toBe(1);
  });
  test("client disconnect closes the upstream socket", async () => {
    const c = await authed("a");
    c.ws.close();
    await until(() => engineWs[0].readyState >= 2);
  });
});

describe("static UI", () => {
  test("serves built UI with security headers", async () => {
    for (const [p, body] of [
      ["/", "<html/>"],
      ["/boards/abc", "<html/>"],
      ["/viewer.js", "js"],
      ["/viewer.css", "css"],
      ["/fonts/Sub/a.woff2", "font"],
    ]) {
      const r = await fetch(base + p);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe(body);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("content-security-policy")).toContain("default-src 'self'");
    }
  });
  test("refuses traversal, unknown files, bad boards and non-GET", async () => {
    for (const p of [
      "/secret.txt",
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/fonts/../../secret.txt",
      "/fonts/%2e%2e/x.woff2",
      "/boards/a/b",
      "/nope.js",
      "/fonts/Sub/missing.woff2",
    ])
      expect((await fetch(base + p)).status).toBe(404);
    expect((await fetch(base + "/", { method: "POST" })).status).toBe(405);
  });
  test("refuses unknown Host headers", async () => {
    expect((await fetch(base + "/", { headers: { host: "evil.example" } })).status).toBe(403);
  });
});
