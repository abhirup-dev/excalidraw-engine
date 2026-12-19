import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { chromiumExecutable } from "../support/chromium.ts";
import { spawnEngine } from "../support/engine-process.ts";
import { rect } from "../support/v2-engine.ts";

type Viewer = { reviewEditor?: { getSceneElements(): { id: string }[] } };
const host = process.env.CONFORMANCE_HOST || "127.0.0.1";
const root = mkdtempSync(join(tmpdir(), "board-bench-"));
mkdirSync(join(root, "boards"));
copyFileSync("experiments/t3-embed/live/OSI-network-lab.excalidraw", join(root, "boards/large.excalidraw"));
const engine = await spawnEngine(root, {
  env: { AGENT_BOARDS_LISTEN: host === "127.0.0.1" ? host : "127.0.0.1,tailscale" },
});
try {
  const base = "http://" + host + ":" + engine.port;
  const executablePath = chromiumExecutable();
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  try {
    const page = await browser.newPage();
    let wireBytes = 0,
      status = 0,
      resumed = false;
    page.on("response", (r) => {
      if (r.url().endsWith("/large/snapshot")) status = r.status();
    });
    page.on("websocket", (s) =>
      s.on("framesent", (f) => {
        const msg = JSON.parse(String(f.payload));
        if (msg.type === "sub" && msg.since) resumed = true;
      }),
    );
    page.on("websocket", (s) =>
      s.on("framereceived", (f) => {
        wireBytes += Buffer.byteLength(f.payload);
      }),
    );
    async function open() {
      wireBytes = status = 0;
      resumed = false;
      const start = performance.now();
      await page.goto(base + "/b/large", { waitUntil: "commit" });
      await page.waitForFunction(
        () => ((globalThis as unknown as Viewer).reviewEditor?.getSceneElements().length ?? 0) >= 2400,
      );
      await page.waitForSelector('#status[data-live="true"]', { state: "attached" });
      const httpBytes = await page.evaluate(
        () =>
          (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).find((r) =>
            r.name.endsWith("/large/snapshot"),
          )?.encodedBodySize,
      );
      assert.ok(resumed);
      return { httpBytes, status, ms: Math.round(performance.now() - start), socketBytes: wireBytes };
    }
    const cold = await open(),
      warm = await open();
    assert.equal(cold.status, 200);
    assert.ok(cold.httpBytes);
    assert.equal(warm.status, 304);
    assert.equal(warm.httpBytes, 0);
    assert.ok(warm.socketBytes < 10000);
    async function write(path: string, method: string, body: object) {
      const r = await fetch(base + path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await r.text();
      assert.ok(r.ok, data.slice(0, 200));
      return Buffer.byteLength(data);
    }
    async function commit(id: string) {
      const start = performance.now();
      const ackBytes = await write("/v2/boards/large/tx", "POST", { id, ops: [{ op: "create", element: rect(id) }] });
      const ackMs = Math.round(performance.now() - start);
      await page.waitForFunction(
        (key) => (globalThis as unknown as Viewer).reviewEditor?.getSceneElements().some((e) => e.id === key),
        id,
      );
      return { ackBytes, ackMs, peerMs: Math.round(performance.now() - start) };
    }
    const samples = [];
    await page.waitForLoadState("networkidle");
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(100);
      samples.push(await commit("bench-" + i));
    }
    const slow = write("/b/large/api/blocks/flow", "PUT", { source: "flowchart LR\n A[Start] --> B[End]" });
    await Bun.sleep(5);
    const [queued] = await Promise.all([commit("queued"), slow]);
    const rssKiB = Number(
      Bun.spawnSync(["ps", "-o", "rss=", "-p", String(engine.proc.pid)])
        .stdout.toString()
        .trim(),
    );
    assert.ok(rssKiB > 0);
    const peerP95Ms = samples.map((s) => s.peerMs).sort((a, b) => a - b)[18];
    const result = { peerP95Ms, host, cold, warm, samples, queued, rssKiB };
    console.log(JSON.stringify(result, null, 2));
    if (process.argv.includes("--record"))
      await Bun.write("docs/benchmark.json", JSON.stringify(result, null, 2) + "\n");
  } finally {
    await browser.close();
  }
} finally {
  await engine.stop();
  rmSync(root, { recursive: true, force: true });
}
