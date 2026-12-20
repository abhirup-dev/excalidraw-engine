import { afterAll, describe, expect, test } from "bun:test";
import { compileMermaidBlock } from "../src/board/mermaid-block.ts";
import { prepare, render, setRenderPool } from "../src/board/render.ts";
import { RenderPool, RenderQueueFullError, RenderTimeoutError, RenderWorkerError } from "../src/board/render-pool.ts";
import { BoardError } from "../src/board/store.ts";
import { prepareScene } from "../src/board/upstream/core/render/excalidraw-node/index.js";
import { RenderError, renderScene } from "../src/board/upstream/core/render/index.js";
import type { CanvasElement } from "../src/canvas/types.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { sidecarFetch } from "../src/sidecar/http.ts";
import { SCENE_PATH } from "./fixtures/base.ts";

const fixture = (await Bun.file(SCENE_PATH).json()) as { elements: Record<string, never>[] };
const pools: RenderPool[] = [];
const testPool = (options: ConstructorParameters<typeof RenderPool>[0] = {}) => {
  const pool = new RenderPool({ testHooks: true, ...options });
  pools.push(pool);
  return pool;
};
afterAll(() => {
  for (const pool of pools) pool.close();
});

test("worker accepts only registered job names", async () => {
  const pool = testPool();
  await expect(pool.run("toString")).rejects.toThrow("Unknown render job");
  expect(await pool.run("__sleep", 0, "alive")).toBe("alive");
});

/** Settles with the error (or the value) and how long it took. */
async function timed<T>(promise: Promise<T>): Promise<{ ms: number; value?: T; error?: unknown }> {
  const start = performance.now();
  try {
    return { ms: performance.now() - start, value: await promise };
  } catch (error) {
    return { ms: performance.now() - start, error };
  }
}

describe("render worker parity", () => {
  test("prepare matches the in-process SDK", async () => {
    const viaWorker = await prepare(fixture.elements);
    expect(viaWorker.length).toBe(fixture.elements.length);
    // `updated` is the wall clock at preparation time.
    const stable = (elements: Record<string, unknown>[]) => elements.map(({ updated: _, ...rest }) => rest);
    expect(stable(viaWorker)).toEqual(stable(await prepareScene(structuredClone(fixture.elements))));
  });

  test("svg and png screenshots match the in-process renderer", async () => {
    for (const format of ["svg", "png"] as const) {
      const viaWorker = await render(fixture.elements, { format });
      const direct = await renderScene({ elements: structuredClone(fixture.elements), files: {} }, { format });
      expect(viaWorker).toEqual(direct);
    }
    const svg = await render(fixture.elements, { format: "svg" });
    expect(svg.data.startsWith("<svg")).toBe(true);
    expect(svg.width).toBeGreaterThan(0);
  });

  test("errors keep their class across the thread boundary", async () => {
    const missing = await timed(render(fixture.elements, { format: "svg", elementIds: ["nope"] }));
    expect(missing.error).toBeInstanceOf(RenderError);
    expect((missing.error as RenderError).status).toBe(404);
    const empty = await timed(compileMermaidBlock("pie\n", "pie"));
    expect(empty.error).toBeInstanceOf(BoardError);
  });

  test("mermaid conversion runs as a named worker job", async () => {
    const elements = await compileMermaidBlock("flowchart LR\nA[API] --> B[DB]", "flow");
    expect(elements.filter((e) => e.type === "rectangle").map((e) => e.id)).toEqual([
      "flow:anchor:flowchart:A",
      "flow:anchor:flowchart:B",
    ]);
  });
});

describe("render worker queue", () => {
  test("runs jobs one at a time in FIFO order", async () => {
    const pool = testPool();
    const order: number[] = [];
    const jobs = [60, 5, 30, 0, 10].map((ms, i) =>
      pool.run<number>("__sleep", ms, i).then((value) => {
        order.push(value);
      }),
    );
    expect(pool.pending).toBe(5);
    await Promise.all(jobs);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(pool.starts).toBe(1);
  });

  test("rejects jobs beyond the queue cap", async () => {
    const pool = testPool({ maxQueue: 2 });
    await pool.run("__sleep", 0, "warm");
    // "a" runs; "b" and "c" wait.
    const accepted = [pool.run("__sleep", 20, "a"), pool.run("__sleep", 0, "b"), pool.run("__sleep", 0, "c")];
    const overflow = await timed(pool.run("__sleep", 0, "d"));
    expect(overflow.error).toBeInstanceOf(RenderQueueFullError);
    expect(await Promise.all(accepted)).toEqual(["a", "b", "c"]);
  });

  test("test-only jobs are refused without test hooks", async () => {
    const pool = new RenderPool();
    pools.push(pool);
    expect((await timed(pool.run("__hang"))).error).toBeInstanceOf(Error);
    expect(pool.starts).toBe(0);
  });

  test("a crashed worker rejects the in-flight job and the next job runs on a fresh worker", async () => {
    const pool = testPool();
    expect(await pool.run("__sleep", 0, "warm")).toBe("warm");
    const queued = pool.run("prepare", fixture.elements);
    const [exited, thrown] = await Promise.all([timed(pool.run("__crash")), timed(pool.run("__throw"))]);
    expect(exited.error).toBeInstanceOf(RenderWorkerError);
    expect(thrown.error).toBeInstanceOf(RenderWorkerError);
    expect(String((thrown.error as Error).message)).toContain("uncaught in render worker");
    expect(await pool.run("__sleep", 0, "after")).toBe("after");
    expect(((await queued) as unknown[]).length).toBe(fixture.elements.length);
    expect(pool.starts).toBe(3);
  });
});

describe("hung render", () => {
  const TIMEOUT = 1_500;
  const pool = testPool({ timeoutMs: TIMEOUT });
  afterAll(() => setRenderPool(new RenderPool()));

  const boards = new Registry(async (raw) => (await prepare(raw)) as unknown as CanvasElement[]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: sidecarFetch(boards, "", () => {}),
    websocket: { message() {} },
  });
  afterAll(() => server.stop(true));
  const api = (path: string, init?: RequestInit) =>
    fetch(new URL(`/v2/boards/hung/${path}`, server.url), {
      ...init,
      headers: { "content-type": "application/json" },
    });

  test("times out and restarts while the engine keeps serving", async () => {
    // The engine's own prepare/render calls go through this pool.
    setRenderPool(pool);
    await boards.lifecycle("hung", "create");
    const seeded = await api("append", {
      method: "POST",
      body: JSON.stringify({
        id: "seed",
        elements: [{ id: "box", type: "rectangle", x: 0, y: 0, width: 80, height: 40 }],
      }),
    });
    expect(seeded.status).toBe(200);
    // Let the seeded board's derivation (a prepare job) finish before the hang is queued.
    for (let i = 0; i < 200 && boards.revision("hung")!.rev < 1; i++) await Bun.sleep(25);
    expect(boards.revision("hung")!.rev).toBe(1);
    const startsBefore = pool.starts;

    const hung = timed(pool.run("__hang"));
    // Queued behind the hang: a real screenshot over HTTP.
    const shot = timed(api("screenshot", { method: "POST", body: JSON.stringify({ format: "svg" }) }));

    // While the worker spins, the main thread answers HTTP promptly.
    await Bun.sleep(100);
    const latencies: number[] = [];
    for (let i = 0; i < 5; i++) {
      const health = await timed(fetch(new URL("/v2/health", server.url)));
      expect((health.value as Response).ok).toBe(true);
      latencies.push(health.ms);
      await Bun.sleep(100);
    }
    expect(pool.pending).toBe(2);
    expect(Math.max(...latencies)).toBeLessThan(250);

    const result = await hung;
    expect(result.error).toBeInstanceOf(RenderTimeoutError);
    expect(result.ms).toBeGreaterThanOrEqual(TIMEOUT - 50);
    expect(result.ms).toBeLessThan(TIMEOUT + 1_000);

    const image = await shot;
    const body = (await (image.value as Response).json()) as { success: boolean; data: string };
    expect(body.success).toBe(true);
    expect(body.data).toContain("<svg");
    expect(pool.starts).toBe(startsBefore + 1);
    expect((await prepare(fixture.elements)).length).toBe(fixture.elements.length);
  }, 15_000);
});
