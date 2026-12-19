// The section 3.2 reference sequence. Each run owns a fresh engine, board and browser profiles.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page, type WebSocketRoute } from "playwright-core";
import { FIXTURE_BOARD, SCENE_PATH } from "../fixtures/base.ts";
import { engineEnv, spawnEngine } from "../support/engine-process.ts";
import { chromiumExecutable } from "../support/chromium.ts";

type Shape = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  index: string;
  text?: string;
  strokeColor: string;
  version: number;
};
type Host = {
  reviewEditor: {
    getSceneElements(): Shape[];
    getSceneElementsIncludingDeleted(): Shape[];
    updateScene(s: object): void;
    setViewport(s: object): void;
    getAppState(): { zoom: { value: number }; scrollX: number; scrollY: number; offsetLeft: number; offsetTop: number };
  };
  agentBoardSync: { status: { state: string; pending: number; rev: number } };
};
const scene = (p: Page) => p.evaluate(() => (globalThis as unknown as Host).reviewEditor.getSceneElements());
async function wait(p: Page, label: string, check: (es: Shape[]) => boolean) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (check(await scene(p))) return;
    await Bun.sleep(40);
  }
  throw Error(
    label +
      " timed out: " +
      JSON.stringify(
        await p.evaluate(() => {
          const w = globalThis as unknown as Host;
          return [
            w.agentBoardSync.status,
            w.reviewEditor.getSceneElements().map((e) => [e.id, e.x, e.y, e.index, e.text, e.strokeColor]),
          ];
        }),
      ),
  );
}
const shape = "conformance-box";
export const reference = { id: shape, x: 1120, y: 260, strokeColor: "#e03131", backgroundColor: "#b2f2bb" };
async function change(p: Page, id: string, fields: object) {
  await p.evaluate(
    ({ id, fields }) => {
      const api = (globalThis as unknown as Host).reviewEditor;
      const elements = api
        .getSceneElementsIncludingDeleted()
        .map((e) =>
          e.id === id ? { ...e, ...fields, version: e.version + 1, versionNonce: Math.floor(Math.random() * 1e9) } : e,
        );
      api.updateScene({ elements, captureUpdate: "IMMEDIATELY" });
    },
    { id, fields },
  );
}
export async function conformance(host = "127.0.0.1") {
  const root = mkdtempSync(join(tmpdir(), "boards-conformance-"));
  mkdirSync(join(root, "boards"));
  copyFileSync(SCENE_PATH, join(root, "boards", FIXTURE_BOARD + ".excalidraw"));
  const engine = await spawnEngine(root, {
    env: { AGENT_BOARDS_LISTEN: host === "127.0.0.1" ? host : "127.0.0.1,tailscale" },
  });
  try {
    const executablePath = chromiumExecutable();
    const launch = () => chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
    const browser = await launch();
    let peer: typeof browser | undefined;
    try {
      const url = "http://" + host + ":" + engine.port + "/b/" + FIXTURE_BOARD;
      function agent(...args: string[]) {
        const r = Bun.spawnSync([process.execPath, "cli/excalidraw.ts", "canvas", "--board", FIXTURE_BOARD, ...args], {
          env: engineEnv(root, { CANVAS_SIDECAR_PORT: String(engine.port) }),
        });
        assert.equal(r.exitCode, 0, r.stderr.toString() + r.stdout.toString());
      }
      peer = await launch();
      const a = await browser.newPage(),
        b = await peer.newPage();
      let disconnected = false,
        wire: WebSocketRoute | undefined;
      await a.routeWebSocket("**/v2", (route) => {
        if (disconnected) {
          void route.close();
          return;
        }
        wire = route.connectToServer();
      });
      const errors: string[] = [];
      for (const p of [a, b]) {
        p.on("pageerror", (e) => errors.push(e.message));
        await p.goto(url);
        await p.locator('[data-live="true"]').first().waitFor({ timeout: 15000 });
      }
      await a.waitForFunction(() => performance.getEntriesByType("resource").some((r) => r.name.includes("/files/")));
      const image = await a.evaluate(() => {
        const resource = performance.getEntriesByType("resource").find((r) => r.name.includes("/files/"))!;
        return {
          url: resource.name,
          start: resource.startTime,
          paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
        };
      });
      assert.ok(image.paint && image.start >= image.paint, JSON.stringify(image));
      assert.ok(new URL(image.url).searchParams.has("v"));
      const headers = await a.request.head(image.url);
      assert.match(headers.headers()["cache-control"] ?? "", /immutable/);
      const initial = await scene(a);
      function board(...args: string[]) {
        const r = Bun.spawnSync([
          process.execPath,
          "cli/board.ts",
          ...args,
          "--json",
          "--target",
          new URL(url).origin,
          "--board",
          FIXTURE_BOARD,
        ]);
        assert.equal(r.exitCode, 0, r.stderr.toString() + r.stdout.toString());
        return JSON.parse(r.stdout.toString());
      }
      const created = board(
        "add",
        JSON.stringify({
          id: shape,
          type: "rectangle",
          x: 1000,
          y: 200,
          width: 160,
          height: 80,
          backgroundColor: "#a5d8ff",
          fillStyle: "solid",
        }),
      );
      await wait(a, "create", (es) => es.some((e) => e.id === shape));
      assert.equal(created.rev, board("status").rev);
      for (const page of [a, b])
        await page.waitForFunction(
          (rev) => (globalThis as unknown as Host).agentBoardSync.status.rev === rev,
          created.rev,
        );
      await a.evaluate((id) => {
        const api = (globalThis as unknown as Host).reviewEditor;
        api.setViewport({
          target: api.getSceneElements().filter((e) => e.id === id),
          fit: "scale-down",
          animation: false,
        });
      }, shape);
      await Bun.sleep(250);
      const pos = await a.evaluate((id) => {
        const api = (globalThis as unknown as Host).reviewEditor;
        const s = api.getAppState(),
          e = api.getSceneElements().find((e) => e.id === id);
        if (!e) throw Error(id);
        return {
          x: s.offsetLeft + (e.x + e.width / 2 + s.scrollX) * s.zoom.value,
          y: s.offsetTop + (e.y + e.height / 2 + s.scrollY) * s.zoom.value,
          z: s.zoom.value,
        };
      }, shape);
      await a.mouse.move(pos.x, pos.y);
      await a.mouse.down();
      await a.mouse.move(pos.x + 120 * pos.z, pos.y + 60 * pos.z, { steps: 8 });
      await a.mouse.up();
      await wait(b, "drag", (es) => es.some((e) => e.id === shape && e.x === reference.x));
      await change(b, "text-title", { text: "Conformance", originalText: "Conformance" });
      await wait(a, "type", (es) => es.some((e) => e.id === "text-title" && e.text === "Conformance"));
      await a.keyboard.press("Control+[");
      await wait(b, "reorder", (es) => es.findIndex((e) => e.id === shape) === es.length - 2);
      const order = initial.map((e) => e.id);
      order.splice(order.length - 1, 0, shape);
      await a.keyboard.press("Delete");
      await wait(b, "delete", (es) => !es.some((e) => e.id === shape));
      await a.keyboard.press("Control+z");
      await wait(b, "undo", (es) => es.some((e) => e.id === shape));
      disconnected = true;
      assert.ok(wire);
      await wire.close();
      await a.waitForFunction(
        () => (globalThis as unknown as Host).agentBoardSync.status.state === "offline",
        undefined,
        { timeout: 5000 },
      );
      await change(a, shape, { backgroundColor: reference.backgroundColor });
      await a.waitForFunction(() => (globalThis as unknown as Host).agentBoardSync.status.pending > 0, undefined, {
        timeout: 5000,
      });
      agent("update", shape, "--set", JSON.stringify({ strokeColor: reference.strokeColor }));
      await wait(b, "agent", (es) => es.some((e) => e.id === shape && e.strokeColor === reference.strokeColor));
      disconnected = false;
      for (const p of [a, b]) {
        await wait(p, "reconnect", (es) =>
          es.some((e) => Object.entries(reference).every(([k, v]) => Reflect.get(e, k) === v)),
        );
        const end = await scene(p);
        assert.deepEqual(
          end.map((e) => e.id),
          order,
        );
        assert.deepEqual(end.map((e) => e.id).sort(), [...initial.map((e) => e.id), shape].sort());
        assert.equal(end.find((e) => e.id === "text-title")?.text, "Conformance");
        await p.locator('[data-live="true"]').first().waitFor({ timeout: 10000 });
      }
      const res = await fetch(url + "/api/elements/" + shape);
      const { element } = (await res.json()) as { element: Shape };
      for (const [k, v] of Object.entries(reference)) assert.equal(Reflect.get(element, k), v, k);
      const ids = ["order-box", "order-a", "order-b", "order-label"];
      for (const [i, id] of ids.entries()) {
        board(
          "add",
          JSON.stringify({
            id,
            type: i === 3 ? "text" : "rectangle",
            ...(i === 3 ? { text: "Label" } : {}),
            x: 1500 + 100 * i,
            y: 400,
            width: 90,
            height: 60,
            index: ["aV", "aW", "aX", "aY"][i],
          }),
        );
      }
      await wait(a, "order fixture", (es) => ids.every((id) => es.some((e) => e.id === id)));
      const sequence = async (p: Page) => (await scene(p)).map((e) => e.id).filter((id) => ids.includes(id));
      assert.deepEqual(await sequence(a), ids);
      board(
        "apply",
        JSON.stringify({
          id: "bind-order",
          ops: [
            { op: "set", id: "order-box", fields: { boundElements: [{ id: "order-label", type: "text" }] } },
            { op: "set", id: "order-label", fields: { containerId: "order-box" } },
          ],
        }),
      );
      await wait(a, "label binding", (es) =>
        es.some((e) => e.id === "order-label" && Reflect.get(e, "containerId") === "order-box"),
      );
      const incremental = await sequence(a);
      await a.reload();
      await a.locator('[data-live="true"]').first().waitFor({ timeout: 10000 });
      assert.deepEqual(await sequence(a), ["order-box", "order-label", "order-a", "order-b"]);
      assert.deepEqual(incremental, await sequence(a));
      const stale = await browser.newPage();
      await stale.route("**/v2/boards/*/snapshot", async (route) => {
        const response = await route.fetch();
        assert.ok(response.ok());
        const archived = await stale.request.delete(new URL("/v2/boards/" + FIXTURE_BOARD, url).href);
        assert.ok(archived.ok());
        await route.fulfill({ response });
      });
      await stale.goto(url);
      await stale.locator('#status[title*="not_found"]').waitFor({
        timeout: 10000,
      });
      assert.ok((await scene(stale)).length > 0);
      assert.ok(
        await stale.locator("#editor").evaluate((el) => el.inert),
        "terminal rejection must disable stale scene",
      );
      assert.match(await stale.locator("#notice").innerText(), /unavailable|archived/i);
      await stale.close();
      assert.deepEqual(errors, []);
      console.log(
        "PASS",
        url,
        "two browsers + CLI: create, drag, text, reorder, delete, undo, offline edit, concurrent agent edit, reconnect",
      );
    } finally {
      await Promise.all([browser.close(), peer?.close()]);
    }
  } finally {
    await engine.stop();
    rmSync(root, { recursive: true, force: true });
  }
}
if (import.meta.main) await conformance(process.env.CONFORMANCE_HOST);
