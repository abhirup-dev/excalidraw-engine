#!/usr/bin/env bun
// Browser smoke for the web viewer: headless system Chromium (playwright-core, no browser download) against a real
// engine. Run it with `bun run e2e:smoke` (smoke.test.ts runs it once inside `bun test`). Exit 0 = pass, 1 = fail.
//
//   bun run e2e:smoke                                  self-contained: own engine and direct viewer, fixture board
//   bun run e2e:smoke -- --restart                     also stop + restart the engine; the page must recover
//   bun run e2e:smoke -- --strict                      fail on any console error / failed request (or STRICT=1)
//   bun run e2e:smoke -- --url <viewer> [--rest <board REST base>] [--restart-cmd "<shell>"]
//
// Self-contained mode never touches :3077 or ~/.local/state: the engine runs on a free port with its state in a
// temp dir, seeded with test/fixtures/base.excalidraw, and the viewer is built into a temp dir (or --dist <dir>).
// With --url the REST base is derived from the viewer URL when it is a board URL (`http://host:port/b/<board>`); pass
// --rest otherwise (e.g. `http://127.0.0.1:3077/v2/boards/<board>` for a gateway link). --restart then needs --restart-cmd.
//
// Checks: viewer loads and goes Live; the canvas holds every board element; a REST add and update appear live; a
// mouse drag reaches the server; a second tab stays in sync; (--restart) the page reconnects and the board survives;
// the pushed element is deleted again; screenshot + console log under artifacts/smoke/.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { FIXTURE_BOARD, SCENE_PATH } from "../fixtures/base.ts";
import { chromiumExecutable } from "../support/chromium.ts";
import { type EngineProcess, seedBoard, spawnEngine } from "../support/engine-process.ts";

const ROOT = join(import.meta.dir, "../..");
const argv = Bun.argv.slice(2).filter((a, i) => !(i === 0 && a === "--"));
const { values: opts } = parseArgs({
  args: argv,
  options: {
    url: { type: "string" },
    rest: { type: "string" },
    restart: { type: "boolean", default: false },
    "restart-cmd": { type: "string" },
    strict: { type: "boolean", default: process.env.STRICT === "1" },
    browser: { type: "string" },
    out: { type: "string", default: join(ROOT, "artifacts/smoke") },
    dist: { type: "string", default: process.env.BOARDS_BUILD_DIR },
    headed: { type: "boolean", default: false },
    "scene-global": { type: "string", default: "reviewEditor" },
  },
});
const sceneGlobal = opts["scene-global"];

// ---- reporting -------------------------------------------------------------------------------------------------
const failures: string[] = [];
const consoleErrors: string[] = [];
const log = (m: string) => console.log(`[smoke] ${m}`);
const check = (name: string, ok: boolean, detail = "") => {
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
};
async function eventually<T>(label: string, read: () => Promise<T>, accept: (v: T) => unknown, ms = 10_000) {
  const deadline = Date.now() + ms;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (accept(value)) return value;
      last = value;
    } catch (e) {
      last = String(e);
    }
    await Bun.sleep(100);
  }
  throw new Error(`${label}: timed out, last=${JSON.stringify(last)?.slice(0, 300)}`);
}

// ---- stack -----------------------------------------------------------------------------------------------------
interface Stack {
  viewerUrl: string;
  restBase: string;
  /** Element ids the board must show, beyond what REST lists. */
  expected: readonly string[];
  restart?: () => Promise<void>;
  stop: () => Promise<void>;
}

function buildViewer(dir: string) {
  const build = Bun.spawnSync([process.execPath, "build.ts"], {
    cwd: join(ROOT, "mobile"),
    env: { ...process.env, BOARDS_BUILD_DIR: dir },
    stderr: "pipe",
  });
  if (build.exitCode !== 0) throw new Error(`viewer build failed: ${build.stderr.toString()}`);
}

async function selfContained(): Promise<Stack> {
  const scratch = mkdtempSync(join(tmpdir(), "boards-e2e-smoke-"));
  const dist = opts.dist ?? join(scratch, "dist");
  if (!opts.dist) buildViewer(dist);
  const fixture = (await Bun.file(SCENE_PATH).json()) as { elements: { id: string }[] };

  // Port 0 on the first start (test/support/engine-process.ts); a restart takes the same port back so the open page
  // reconnects to the URL it has.
  let port = 0;
  let child: EngineProcess | undefined;
  const start = async () => {
    child = await spawnEngine(scratch, { port, env: { AGENT_BOARDS_VIEWER_DIR: dist } });
    port = child.port;
  };
  const stopEngine = async () => {
    await child?.stop();
  };
  await start();
  const engine = `http://127.0.0.1:${port}`;
  try {
    await seedBoard(engine, FIXTURE_BOARD, SCENE_PATH);
  } catch (e) {
    await stopEngine();
    throw e;
  }
  const viewerUrl = engine + "/b/" + FIXTURE_BOARD;
  return {
    viewerUrl,
    restBase: `${engine}/v2/boards/${FIXTURE_BOARD}`,
    expected: fixture.elements.map((e) => e.id),
    restart: async () => {
      await stopEngine();
      await start();
    },
    stop: async () => {
      await stopEngine();
      if (process.env.KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
    },
  };
}

function external(url: string): Stack {
  const page = new URL(url);
  page.hash = "";
  const restBase =
    opts.rest ??
    (/^\/b\/[^/]+\/?$/.test(page.pathname) ? page.origin + "/v2/boards/" + page.pathname.split("/")[2] : "");
  if (!restBase) throw new Error("--rest <board REST base> is required when --url is not a /b/<board> URL");
  const cmd = opts["restart-cmd"];
  return {
    viewerUrl: url,
    restBase,
    expected: [],
    ...(cmd && {
      restart: async () => {
        const run = Bun.spawnSync(["sh", "-c", cmd], { stdout: "inherit", stderr: "inherit" });
        if (run.exitCode !== 0) throw new Error(`--restart-cmd exited ${run.exitCode}`);
      },
    }),
    stop: async () => {},
  };
}

// ---- engine REST + page probes -----------------------------------------------------------------------------------
interface Element {
  id: string;
  x: number;
}
interface EditorElement extends Element {
  y: number;
  width: number;
  height: number;
}
interface EditorApi {
  getSceneElements(): EditorElement[];
  getAppState(): {
    collaborators: Map<string, { pointer?: object; selectedElementIds?: Record<string, boolean> }>;
    offsetLeft: number;
    offsetTop: number;
    scrollX: number;
    scrollY: number;
    zoom: { value: number };
  };
  setViewport(opts: { target: EditorElement[]; fit: "scale-down"; animation: false }): void;
}

function restClient(base: string) {
  return async <T>(method: string, path: string, body?: object): Promise<T> => {
    const r = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify({ id: crypto.randomUUID(), ...body }) }),
    });
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  };
}
const box = (id: string, x: number, text: string) => ({
  id,
  type: "rectangle",
  x,
  y: -160,
  width: 160,
  height: 80,
  backgroundColor: "#a5d8ff",
  fillStyle: "solid",
  label: { text },
});

const sceneEls = (p: Page): Promise<EditorElement[]> =>
  p.evaluate((g) => {
    const api = (globalThis as unknown as Record<string, EditorApi | undefined>)[g];
    return (api?.getSceneElements() ?? []).map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));
  }, sceneGlobal);
const hasAll = (els: Element[], ids: readonly string[]) => {
  const have = new Set(els.map((e) => e.id));
  return ids.filter((id) => !have.has(id));
};
const watch = (p: Page, tag: string) => {
  p.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(`[${tag}] console.error: ${m.text()}`);
  });
  p.on("pageerror", (e) => consoleErrors.push(`[${tag}] pageerror: ${e}`));
  p.on("response", (r) => {
    if (r.status() >= 400) consoleErrors.push(`[${tag}] http ${r.status()}: ${r.url()}`);
  });
  p.on("requestfailed", (r) => consoleErrors.push(`[${tag}] requestfailed: ${r.url()} ${r.failure()?.errorText}`));
};
const live = (p: Page) => p.getByRole("status").filter({ hasText: "Live" }).waitFor({ timeout: 15_000 });

/** Scroll an element into view and return its centre on screen, from the editor's camera. */
const centre = async (p: Page, id: string) => {
  await p.evaluate(
    ({ g, id }) => {
      const api = (globalThis as unknown as Record<string, EditorApi>)[g];
      const e = api?.getSceneElements().find((x) => x.id === id);
      if (!api || !e) throw new Error(`no element ${id}`);
      api.setViewport({ target: [e], fit: "scale-down", animation: false });
    },
    { g: sceneGlobal, id },
  );
  await Bun.sleep(300);
  return p.evaluate(
    ({ g, id }) => {
      const api = (globalThis as unknown as Record<string, EditorApi>)[g];
      const e = api?.getSceneElements().find((x) => x.id === id);
      if (!api || !e) throw new Error(`no element ${id}`);
      const s = api.getAppState();
      return {
        x: s.offsetLeft + (e.x + e.width / 2 + s.scrollX) * s.zoom.value,
        y: s.offsetTop + (e.y + e.height / 2 + s.scrollY) * s.zoom.value,
      };
    },
    { g: sceneGlobal, id },
  );
};

// ---- run -------------------------------------------------------------------------------------------------------
const untilScene = (p: Page, label: string, accept: (els: EditorElement[]) => boolean, ms?: number) =>
  eventually(label, () => sceneEls(p), accept, ms);

interface Run {
  stack: Stack;
  rest: ReturnType<typeof restClient>;
  page: Page;
  tab2: Page;
  /** Every element id the board showed at load. */
  want: string[];
  pushed: string;
  afterRestart: string;
}

async function openTab(browser: Browser, stack: Stack, tag: string, viewport: { width: number; height: number }) {
  const ctx: BrowserContext = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  watch(page, tag);
  const direct = new URL(stack.viewerUrl).pathname.startsWith("/b/");
  let v2 = false;
  page.on("websocket", (ws) => {
    if (new URL(ws.url()).pathname === "/v2")
      ws.on("framesent", ({ payload }) => {
        if (typeof payload === "string" && JSON.parse(payload).type === "sub") v2 = true;
      });
  });
  const res = await page.goto(stack.viewerUrl);
  await live(page);
  if (direct) check("direct viewer subscribes on /v2", v2);
  return { page, status: res?.status() };
}

/** Load the viewer and check the canvas holds the board (everything REST lists, plus the fixture in self-contained mode). */
async function load(r: Pick<Run, "stack" | "rest" | "page">, status: number | undefined) {
  check("viewer loads and goes Live", status === 200, `HTTP ${status} ${r.page.url().split("#")[0]}`);
  const board = (await r.rest<{ elements: Element[] }>("GET", "/snapshot")).elements.map((e) => e.id);
  const want = [...new Set([...board, ...r.stack.expected])];
  const els = await untilScene(r.page, "board elements", (v) => !hasAll(v, want).length);
  check("canvas shows the board's elements", !hasAll(els, want).length, `${want.length} elements`);
  const canvas = await r.page.locator("canvas").first().boundingBox();
  check("canvas visible", !!canvas && canvas.width > 0 && canvas.height > 0, JSON.stringify(canvas));
  return want;
}

/** REST add + update appear live; a mouse drag (on the element this run pushed only) reaches the server and tab 2. */
async function liveEdits({ rest, page, tab2, pushed }: Run) {
  await rest("POST", "/add", { element: box(pushed, 0, "smoke") });
  await untilScene(page, "REST add visible", (v) => v.some((e) => e.id === pushed));
  check("REST add appears live", true, pushed);
  if (new URL(page.url()).pathname.startsWith("/b/")) {
    const marked = () => page.evaluate((id) => Boolean(
      (globalThis as unknown as { reviewEditor: EditorApi }).reviewEditor.getAppState()
        .collaborators.get("agent:latest")?.selectedElementIds?.[id],
    ), pushed);
    await eventually("agent selection visible", marked, Boolean);
    await eventually("agent selection cleared", marked, (value) => !value);
    check("agent edits are highlighted briefly", true);
  }
  await rest("POST", "/update", { target: pushed, fields: { x: 200 } });
  await untilScene(page, "REST move visible", (v) => v.find((e) => e.id === pushed)?.x === 200);
  check("REST update appears live", true);
  await untilScene(tab2, "tab2 scene", (v) => v.some((e) => e.id === pushed));
  check("second tab (isolated context) shows the same scene", true);

  const c0 = await centre(page, pushed);
  await page.mouse.move(c0.x, c0.y);
  await page.mouse.down();
  await page.mouse.move(c0.x + 60, c0.y + 30, { steps: 5 });
  await page.mouse.move(c0.x + 120, c0.y + 60, { steps: 5 });
  await page.mouse.up();
  const x = async () => (await rest<{ element: Element }>("GET", `/get?id=${pushed}`)).element.x;
  const moved = await eventually("server sees drag", x, (v) => v !== 200);
  check("browser drag reaches the server", true, `x 200 -> ${moved}`);
  await untilScene(tab2, "tab2 sees drag", (v) => v.find((e) => e.id === pushed)?.x === moved);
  check("tabs stay in sync", true);
  if (new URL(page.url()).pathname.startsWith("/b/")) {
    await tab2.waitForFunction(
      (id) =>
        Array.from(
          (globalThis as unknown as { reviewEditor: EditorApi }).reviewEditor.getAppState().collaborators.values(),
        ).some((peer) => peer.pointer && peer.selectedElementIds?.[id]),
      pushed,
      { timeout: 5000 },
    );
    check("peer sees the cursor and selected shape", true);
    await rest("POST", "/camera", { action: "zoom", zoom: 0.73, duration: 0 });
    for (const tab of [page, tab2])
      await tab.waitForFunction(
        () =>
          Math.abs(
            (globalThis as unknown as { reviewEditor: EditorApi }).reviewEditor.getAppState().zoom.value - 0.73,
          ) < 0.001,
        undefined,
        { timeout: 5000 },
      );
    check("both viewers apply the same camera shot", true);
  }
  return moved;
}

/** Restart the engine: the open page reconnects, and the board (with the dragged element) survives a reload. */
async function restart({ stack, rest, page, tab2, want, pushed, afterRestart }: Run, moved: number) {
  await stack.restart?.();
  check("engine restarted", true);
  await rest("POST", "/add", { element: box(afterRestart, 0, "after restart") });
  await untilScene(page, "page reconnects", (v) => v.some((e) => e.id === afterRestart), 30_000);
  check("page recovers after restart", true);
  const kept = await rest<{ element: Element }>("GET", `/get?id=${pushed}`);
  check("server kept the pushed element", kept.element.x === moved);
  await tab2.reload();
  await live(tab2);
  const all = [...want, pushed, afterRestart];
  const els = await untilScene(tab2, "reloaded scene", (v) => !hasAll(v, all).length);
  const lost = hasAll(els, all);
  check("board state intact after restart (reloaded tab)", !lost.length, lost.join(", "));
}

/** Screenshots of the whole board, then delete what this run added. */
async function finish({ rest, page, tab2, pushed, afterRestart }: Run) {
  await page.evaluate((g) => {
    const api = (globalThis as unknown as Record<string, EditorApi>)[g];
    api?.setViewport({ target: api.getSceneElements(), fit: "scale-down", animation: false });
  }, sceneGlobal);
  await Bun.sleep(300);
  mkdirSync(opts.out, { recursive: true });
  const shot = join(opts.out, "viewer.png");
  await page.screenshot({ path: shot });
  await tab2.screenshot({ path: join(opts.out, "viewer-tab2.png") });
  check("screenshot written", await Bun.file(shot).exists(), shot);
  const added = opts.restart ? [pushed, afterRestart] : [pushed];
  for (const id of added) await rest("POST", "/delete", { target: id });
  await untilScene(page, "delete visible", (v) => !v.some((e) => added.includes(e.id)));
  check("REST delete appears live (cleanup)", true);
}

async function run(stack: Stack, browser: Browser) {
  const rest = restClient(stack.restBase);
  const runId = Date.now().toString(36);
  const a = await openTab(browser, stack, "A", { width: 1280, height: 800 });
  const want = await load({ stack, rest, page: a.page }, a.status);
  const b = await openTab(browser, stack, "B", { width: 900, height: 700 });
  const r: Run = {
    stack,
    rest,
    page: a.page,
    tab2: b.page,
    want,
    pushed: `smoke-${runId}`,
    afterRestart: `smoke-restart-${runId}`,
  };
  const moved = await liveEdits(r);
  if (opts.restart) await restart(r, moved);
  await finish(r);
}

let stack: Stack | undefined;
let browser: Browser | undefined;
try {
  stack = opts.url ? external(opts.url) : await selfContained();
  if (opts.restart && !stack.restart) throw new Error("--restart with --url needs --restart-cmd");
  log(`viewer ${stack.viewerUrl.split("#")[0]}  rest ${stack.restBase}`);
  const executablePath = opts.browser ?? chromiumExecutable();
  browser = await chromium.launch({
    ...(executablePath && { executablePath }),
    headless: !opts.headed,
    args: ["--no-first-run", "--no-default-browser-check"],
  });
  log(`browser ${browser.version()} (${executablePath ?? "playwright default"})`);
  await run(stack, browser);
} catch (e) {
  check("run completed without exception", false, String((e as Error).stack ?? e));
} finally {
  mkdirSync(opts.out, { recursive: true });
  await Bun.write(join(opts.out, "console-errors.txt"), consoleErrors.map((m) => `${m}\n`).join(""));
  const pageErrors = consoleErrors.filter((m) => m.includes("] pageerror:"));
  check("no uncaught page errors", !pageErrors.length, pageErrors.slice(0, 3).join(" | "));
  if (opts.strict)
    check("strict: no console errors / failed requests", !consoleErrors.length, consoleErrors.slice(0, 5).join(" | "));
  log(`${consoleErrors.length} console errors / failed requests (${join(opts.out, "console-errors.txt")})`);
  await browser?.close().catch(() => {});
  await stack?.stop().catch(() => {});
}
log(failures.length ? `FAILED: ${failures.join("; ")}` : "ALL PASSED");
process.exit(failures.length ? 1 : 0);
