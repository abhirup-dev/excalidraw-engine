import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { chromiumExecutable } from "../support/chromium.ts";
import { seedBoard, spawnEngine } from "../support/engine-process.ts";
import { rect } from "../support/v2-engine.ts";

type Viewer = { reviewEditor?: { getSceneElements(): { id: string; x: number }[] } };
const host = process.env.CONFORMANCE_HOST || "127.0.0.1";
const root = mkdtempSync(join(tmpdir(), "board-bench-"));
const trace = join(root, "queue");
const engine = await spawnEngine(root, {
  argv: ["test/e2e/benchmark-engine.ts"],
  env: { BENCH_TRACE: trace, AGENT_BOARDS_LISTEN: host === "127.0.0.1" ? host : "127.0.0.1,tailscale" },
});
try {
  await seedBoard(engine.base, "large", "experiments/t3-embed/live/OSI-network-lab.excalidraw");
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
    // Timestamp the first live animation frame in the browser. Keep the
    // original Playwright round-trip duration alongside it for comparison.
    await page.addInitScript(`(() => {
      function frame(){
        if(document.querySelector('#status[data-live="true"]') &&
           window.reviewEditor?.getSceneElements().length >= 2400 &&
           (!window.expectEditedBoard || window.reviewEditor.getSceneElements().some(e => e.id==="while-away" && e.x===137))) {
          performance.mark("board-live-frame");
          return;
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    })()`);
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
      const harnessMs = Math.round(performance.now() - start);
      const mark = await page.waitForFunction(() => performance.getEntriesByName("board-live-frame")[0]?.startTime);
      const ms = Math.round((await mark.jsonValue()) ?? 0);
      assert.ok(ms > 0);
      const jsBytes = await page.evaluate(() =>
        (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
          .filter((r) => new URL(r.name).pathname.endsWith(".js"))
          .reduce((bytes, r) => bytes + r.encodedBodySize, 0),
      );
      return { httpBytes, jsBytes, status, ms, harnessMs, socketBytes: wireBytes };
    }
    const cold = await open(),
      warm = await open();
    assert.equal(cold.status, 200);
    assert.ok(cold.httpBytes);
    assert.ok(cold.jsBytes > 0 && cold.jsBytes < 1_000_000, `Cold JavaScript transfer: ${cold.jsBytes} bytes`);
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
    // Disconnect before editing so the next navigation must catch up.
    await page.goto("about:blank");
    await write("/v2/boards/large/tx", "POST", {
      id: "while-away",
      ops: [{ op: "create", element: { ...rect("while-away", 137), index: "bZZ" } }],
    });
    await page.addInitScript("window.expectEditedBoard = true");
    const editedWarm = await open();
    assert.ok(
      await page.evaluate(() =>
        (globalThis as unknown as Viewer).reviewEditor
          ?.getSceneElements()
          .some((e) => e.id === "while-away" && e.x === 137),
      ),
    );
    assert.equal(editedWarm.status, 200);
    assert.ok(editedWarm.httpBytes);
    // Place a solid marker in an independent viewport cell for each edit.
    await page.waitForLoadState("networkidle");
    const view = (await page.evaluate(`(() => {
      const {scrollX, scrollY, zoom} = window.reviewEditor.getAppState();
      return {scrollX, scrollY, scale:zoom.value};
    })()`)) as { scrollX: number; scrollY: number; scale: number };
    let serial = 0;
    async function commit(id: string) {
      const x = 300 + (serial % 10) * 45,
        y = 220 + Math.floor(serial++ / 10) * 45;
      const element = {
        ...rect(id),
        index: "c" + String(serial).padStart(3, "0"),
        x: x / view.scale - view.scrollX,
        y: y / view.scale - view.scrollY,
        width: 32 / view.scale,
        height: 32 / view.scale,
        backgroundColor: "#ff00ff",
        fillStyle: "solid",
        roughness: 0,
      };
      const start = performance.now();
      const ackBytes = await write("/v2/boards/large/tx", "POST", { id, ops: [{ op: "create", element }] });
      const ackMs = Math.round(performance.now() - start);
      // Sample the rendered canvas, then allow the compositor a frame to present it.
      await page.evaluate(`(async () => {
        const deadline = performance.now()+3000;
        while (performance.now()<deadline) {
        await new Promise(requestAnimationFrame);
        const canvas = document.querySelector("canvas.excalidraw__canvas.static");
        if (!canvas) continue;
        const [r,g,b] = canvas.getContext("2d").getImageData(${x + 16}*devicePixelRatio,${y + 16}*devicePixelRatio,1,1).data;
        if (r>245 && g<10 && b>245) return new Promise(resolve=>requestAnimationFrame(()=>resolve(true)));
        }
        throw Error("marker not painted: ${id}");
      })()`);
      return { ackBytes, ackMs, peerMs: Math.round(performance.now() - start) };
    }
    const samples = [];
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(100);
      samples.push(await commit("bench-" + i));
    }
    const queued = [];
    const events = () => readFileSync(trace, "utf8");
    for (let i = 0; i < 40 && queued.length < 20; i++) {
      const offset = events().length;
      const slow = write("/v2/boards/large/block", "POST", {
        id: "flow-" + i,
        target: "flow",
        source: "flowchart LR\n A[Start] --> B[End " + i + "]",
      });
      const deadline = performance.now() + 3000;
      while (!events().slice(offset).includes("start")) {
        assert.ok(performance.now() < deadline, "no queue start");
        await Bun.sleep(1);
      }
      const [sample] = await Promise.all([commit("queued-" + i), slow]);
      if (events().slice(offset).trim() === "enqueue\nstart\nenqueue\nend\nstart\nend") queued.push(sample);
    }
    assert.equal(queued.length, 20);
    const queuedP95Ms = queued.map((s) => s.peerMs).sort((a, b) => a - b)[18];
    const rssKiB = Number(
      Bun.spawnSync(["ps", "-o", "rss=", "-p", String(engine.proc.pid)])
        .stdout.toString()
        .trim(),
    );
    assert.ok(rssKiB > 0);
    const peerP95Ms = samples.map((s) => s.peerMs).sort((a, b) => a - b)[18];
    const result = {
      queuedP95Ms,
      peerP95Ms,
      host,
      cold,
      warm,
      editedWarm,
      counts: { ordinary: samples.length, contended: queued.length },
      samples,
      queued,
      rssKiB,
    };
    console.log(JSON.stringify(result, null, 2));
    if (process.argv.includes("--check")) {
      const measurements = { cold: cold.ms, warm: warm.ms, editedWarm: editedWarm.ms, peerP95Ms, queuedP95Ms };
      const limits = { cold: 4000, warm: 1000, editedWarm: 1000, peerP95Ms: 150, queuedP95Ms: 150 };
      const failures = Object.entries(limits).filter(
        ([key, limit]) => (measurements[key as keyof typeof limits] ?? Infinity) > limit,
      );
      assert.equal(failures.length, 0, JSON.stringify({ measurements, limits }));
    }
    if (process.argv.includes("--record"))
      await Bun.write("docs/benchmark.json", JSON.stringify(result, null, 2) + "\n");
  } finally {
    await browser.close();
  }
} finally {
  await engine.stop();
  rmSync(root, { recursive: true, force: true });
}
