import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBoardPath } from "../src/sharing/links.ts";
import { boardOrigin, tailnet } from "../src/sidecar/tailnet.ts";
import { parseViewerMessage, stripPaints } from "../src/sidecar/viewer.ts";
import { FIXTURE_BOARD, SCENE_PATH } from "./fixtures/base.ts";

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

test("board paths are stateless same-origin addresses with no token", () => {
  const o = "http://box.tailnet.ts.net:3077";
  expect(parseBoardPath(`${o}/b/my-board`, o)).toEqual({
    board: "my-board",
    token: "",
    url: `${o}/b/my-board`,
    direct: true,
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
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  const proc = Bun.spawn([process.execPath, "src/sidecar/main.ts"], {
    cwd: root,
    env: {
      ...process.env,
      CANVAS_SIDECAR_PORT: String(port),
      AGENT_BOARDS_LISTEN: "127.0.0.1",
      AGENT_BOARDS_STATE_DIR: state,
      AGENT_BOARDS_STORE_DIR: join(state, "store"),
      AGENT_BOARDS_VIEWER_DIR: viewerDir,
      AGENT_BOARDS_LINKS_DB: join(state, "links.sqlite"),
      HERDR_APP_HOME: join(state, "home"),
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`${base}/health`).catch(() => null))?.ok) break;
    await Bun.sleep(50);
  }
  return { proc, base, port };
}

test("browsers get the board list and viewer, API clients keep JSON and REST, viewer socket syncs", async () => {
  const state = join(scratch, "engine");
  mkdirSync(join(state, "boards"), { recursive: true });
  copyFileSync(SCENE_PATH, join(state, "boards", `${FIXTURE_BOARD}.excalidraw`));
  const { proc, base, port } = await engine(state);
  try {
    const html = { accept: "text/html,application/xhtml+xml" };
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
    expect((await fetch(`${base}/viewer.js`)).status).toBe(200);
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
    expect(scene.length).toBe(rest.elements.length);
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
    ws.close();
  } finally {
    proc.kill();
    await proc.exited;
  }
});
