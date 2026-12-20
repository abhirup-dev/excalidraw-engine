import { afterAll, describe, expect, test } from "bun:test";
import type { CanvasElement } from "../src/canvas/types.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { sidecarFetch } from "../src/sidecar/http.ts";
import { stableSeed, withSeeds } from "../src/sidecar/seeds.ts";
import { rect } from "./support/v2-engine.ts";

describe("sidecar access", () => {
  const boards = new Registry(async (raw) => raw as unknown as CanvasElement[]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: sidecarFetch(boards, " https://viewer.example.com:8443 , https://draw.example.com ", () => {}),
    websocket: { message() {} },
  });
  afterAll(() => server.stop(true));

  test.each([undefined, "http://127.0.0.1:8486", "https://localhost", "https://viewer.example.com:8443"])(
    "upgrades a WebSocket with Origin %s",
    async (origin) => {
      const ws = new WebSocket(`ws://${server.url.host}/v2`, { headers: origin ? { origin } : {} });
      try {
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = () => reject(new Error("WebSocket upgrade failed"));
        });
      } finally {
        ws.close();
      }
    },
  );

  const upgrade = (path: string, origin: string) =>
    fetch(new URL(path, server.url), {
      headers: {
        origin,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64"),
      },
    });

  test.each(["https://example.com", "null", "https://viewer.example.com", "http://localhost.example.com"])(
    "rejects a V2 WebSocket with Origin %s",
    async (origin) => {
      expect((await upgrade("/v2", origin)).status).toBe(403);
    },
  );

  test.each(["/", "/b/writes/socket", "/b/writes/socket?reviews"])("rejects a legacy WebSocket at %s", async (path) => {
    expect((await upgrade(path, server.url.origin)).status).toBe(404);
  });

  const write = (headers: Record<string, string>, board: string) =>
    fetch(new URL(`/v2/boards/${board}/add`, server.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "write", element: rect("example") }),
    });

  test("accepts JSON writes with a local, configured or missing Origin", async () => {
    const json = { "content-type": "application/json; charset=utf-8" };
    for (const [board, origin] of [
      ["local", "http://localhost:8487"],
      ["configured", "https://draw.example.com"],
      ["native", undefined],
    ] as const) {
      await boards.lifecycle(board, "create");
      expect((await write({ ...json, ...(origin ? { origin } : {}) }, board)).status).toBe(200);
    }
  });

  test("rejects a foreign Origin on writes, including bodyless deletes", async () => {
    const origin = "https://example.com";
    await boards.lifecycle("foreign", "create");
    expect((await write({ "content-type": "application/json", origin }, "foreign")).status).toBe(403);
    const board = new URL("/v2/boards/foreign", server.url);
    expect((await fetch(board, { method: "DELETE", headers: { origin } })).status).toBe(403);
    expect((await fetch(board, { method: "DELETE" })).status).toBe(200);
  });

  test("enforces the loopback Host even on reads", async () => {
    const health = new URL("/health", server.url);
    expect((await fetch(health, { headers: { host: `localhost:${server.port}` } })).status).toBe(200);
    expect((await fetch(health, { headers: { host: `[::1]:${server.port}` } })).status).toBe(200);
    expect((await fetch(health, { headers: { host: `example.com:${server.port}` } })).status).toBe(403);
    expect((await fetch(health, { headers: { host: "127.0.0.1" } })).status).toBe(403);
  });

  test("rejects a text/plain write even without Origin", async () => {
    expect((await write({ "content-type": "text/plain" }, "plain")).status).toBe(415);
  });
});

describe("seeds", () => {
  test("missing seeds are filled from the id, existing seeds kept", () => {
    expect(stableSeed("probe")).toBe(stableSeed("probe"));
    expect(stableSeed("probe")).not.toBe(stableSeed("probe2"));
    expect(stableSeed("probe")).toBeGreaterThan(0);
    const [a, b] = withSeeds([{ id: "a" }, { id: "b", seed: 7 }]);
    expect(a?.seed).toBe(stableSeed("a"));
    expect(b?.seed).toBe(7);
  });
});

describe("build identity", () => {
  const boards = new Registry(async (raw) => raw as unknown as CanvasElement[]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: sidecarFetch(boards, "", () => {}),
    websocket: { message() {} },
  });
  afterAll(() => server.stop(true));

  test("/health and /v2/health report version, git sha and start time", async () => {
    const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version: string };
    expect(pkg.version).not.toBe("0.1.0");
    for (const path of ["/health", "/v2/health"]) {
      const body = (await (await fetch(new URL(path, server.url))).json()) as Record<string, string>;
      expect(body.version).toBe(pkg.version);
      expect(body.git).toMatch(/^([0-9a-f]{7,}(-dirty)?|unknown)$/);
      expect(Number.isNaN(Date.parse(body.startedAt ?? ""))).toBe(false);
    }
  });
});
