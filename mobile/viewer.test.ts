import { boardEmbed } from "../client/embed";
import { capture, reviewThreads, reviewExample } from "./visual-review";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page, type WebSocketRoute } from "playwright";
import { spawnEngine } from "../test/support/engine-process";
import { chromiumExecutable } from "../test/support/chromium";

const root = join(import.meta.dir, "..");
let browser: Browser;
// The viewer is built fresh for every run, into a temp dir, so a clean clone needs no manual build and a stale
// mobile/dist can't hide a regression. BOARDS_BUILD_DIR still points the test at a prebuilt bundle.
let buildDir = process.env.BOARDS_BUILD_DIR;
beforeAll(async () => {
  if (!buildDir) {
    buildDir = await mkdtemp(join(tmpdir(), "mobile-viewer-build-"));
    const build = Bun.spawnSync([process.execPath, "build.ts"], {
      cwd: import.meta.dir,
      env: { ...process.env, BOARDS_BUILD_DIR: buildDir },
      stderr: "pipe",
    });
    if (build.exitCode !== 0) throw new Error(`viewer build failed: ${build.stderr.toString()}`);
  }
  browser = await chromium.launch({ headless: true, executablePath: chromiumExecutable() });
}, 120_000);
afterAll(async () => {
  await browser?.close();
  if (buildDir && !process.env.BOARDS_BUILD_DIR) await rm(buildDir, { recursive: true, force: true });
});

async function eventually<T>(label: string, read: () => Promise<T>, accept: (v: T) => unknown) {
  let value: T | undefined;
  const deadline = Date.now() + 8000;
  do {
    value = await read();
    if (accept(value)) return value;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}

test("phone and tablet sync drawing, edits, comments and reload through the direct engine listener", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "mobile-viewer-test-"));
  const engine = await spawnEngine(scratch,{env:{AGENT_BOARDS_VIEWER_DIR:buildDir!}});
  const origin=engine.base;
  const board=origin+"/b/mobile-test";
  const child=engine.proc;
  const pages: Page[] = [];
  try {
    await eventually(
      "sidecar health",
      async () => {
        try {
          return await (await fetch(`${origin}/v2/health`)).json();
        } catch {
          return null;
        }
      },
      (v) => v?.pid === child.pid && v.service === "herdr-draw-sidecar",
    );
    await fetch(origin+"/v2/boards/mobile-test",{method:"POST"});
    const url = board;
    const errors: string[] = [];
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 820, height: 1180 },
    ]) {
      const page = await browser.newPage({
        colorScheme: process.env.BOARDS_THEME === "dark" ? "dark" : "light",
        viewport,
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 1,
      });
      pages.push(page);
      page.on("pageerror", (error) => errors.push(String(error)));
      expect((await page.goto(url))?.status()).toBe(200);
      await page.getByRole("status").filter({ hasText: "Live" }).waitFor({ timeout: 15000 });
    }
    const [phone, tablet] = pages;
    const command = Bun.spawn([process.execPath, "cli/board.ts", "add", "-", "--target", board], {
      cwd: root,
      stdin: new Blob([
        JSON.stringify([
          {
            id: "shape",
            type: "rectangle",
            x: 180,
            y: 180,
            width: 110,
            height: 80,
            backgroundColor: "#a5d8ff",
            fillStyle: "solid",
          },
          { id: "text", type: "text", x: 320, y: 180, fontSize: 24, text: "original" },
        ]),
      ]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(command.stdout).text(),
      new Response(command.stderr).text(),
      command.exited,
    ]);
    if (code !== 0) throw new Error(`CLI add failed: ${err} ${out}`);
    const element = (page: Page, id: string) =>
      page.evaluate(
        (id) =>
          (window as any).reviewEditor?.getSceneElementsIncludingDeleted().find((e: any) => e.id === id),
        id,
      );
    const remote = async (id: string) => {
      const res = await fetch(`${origin}/v2/boards/mobile-test/get?id=${encodeURIComponent(id)}`);
      return res.ok ? (await res.json()).element : null;
    };
    for (const page of pages)
      await eventually(
        "remote add reaches viewer",
        () => element(page, "shape"),
        (e) => e?.x === 180,
      );
    const center = (page: Page, id: string) =>
      page.evaluate((id) => {
        const api = (window as any).reviewEditor;
        const e = api.getSceneElements().find((x: any) => x.id === id);
        const s = api.getAppState();
        return {
          x: s.offsetLeft + (e.x + e.width / 2 + s.scrollX) * s.zoom.value,
          y: s.offsetTop + (e.y + e.height / 2 + s.scrollY) * s.zoom.value,
          zoom: s.zoom.value,
        };
      }, id);
    await phone.getByRole("button", { name: "Fit drawing" }).click();
    phone.setDefaultTimeout(3000);
    const tap = async (id: string) => {
      const { x, y } = await center(phone, id);
      await phone.touchscreen.tap(x, y);
    };
    const control = (name: string) => phone.getByRole("button", { name, exact: true });
    const snap = (name: string) => capture(phone, name);
    await snap("dock");
    await capture(tablet, "tablet");
    await control("Draw").tap();
    await control("Box").waitFor();
    await phone.waitForTimeout(210);
    await snap("palette");
    await control("Close tools").tap();
    await phone.evaluate(() => {
      const w = window as any;
      const api = w.reviewEditor;
      const e = api.getSceneElements().find((e: any) => e.id === "shape");
      const a = api.getAppState();
      api.updateScene({
        appState: { scrollY: (590 - a.offsetTop) / a.zoom.value - e.y - e.height / 2 },
        captureUpdate: "NEVER",
      });
      const original = api.updateScene;
      w.cameraWrites = 0;
      api.updateScene = (next: any) => {
        if (next.appState?.scrollY !== undefined) w.cameraWrites++;
        return original(next);
      };
    });
    const shapePoint = await eventually(
      "camera reposition applied",
      () => center(phone, "shape"),
      (p) => Math.abs(p.y - 590) < 2,
    );
    await phone.touchscreen.tap(shapePoint.x, shapePoint.y);
    expect(await phone.evaluate(() => (window as any).reviewEditor.getAppState().selectedElementIds)).toEqual(
      {},
    );
    await phone.touchscreen.tap(shapePoint.x, shapePoint.y);
    const composer = phone.getByRole("textbox", { name: "Add a comment…" });
    await phone.waitForTimeout(350);
    await snap("double");
    await composer.waitFor();
    if (process.env.BOARDS_SCREENSHOTS) {
      await phone.evaluate(() => {
        window.reviewConnecting = true;
        window.dispatchEvent(new Event("review-connection"));
      });
      await snap("reconnecting");
      await phone.evaluate(() => {
        window.reviewConnecting = false;
        window.dispatchEvent(new Event("review-connection"));
      });
    }
    expect(await phone.locator(".excalidraw-wysiwyg").count()).toBe(0);
    expect(await phone.evaluate(() => (window as any).cameraWrites)).toBe(1);
    await control("Close comments").tap();
    const textTarget = await center(phone, "text");
    await phone.mouse.dblclick(textTarget.x, textTarget.y);
    await composer.waitFor();
    expect(await phone.locator(".excalidraw-wysiwyg").count()).toBe(0);
    await control("Close comments").tap();
    const pinch = await phone.context().newCDPSession(phone);
    const pinchTarget = await center(phone, "shape");
    const surfaceY = pinchTarget.y;
    await pinch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: pinchTarget.x, y: surfaceY, id: 1 }],
    });
    await pinch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: pinchTarget.x, y: surfaceY, id: 1 },
        { x: pinchTarget.x + 60, y: surfaceY, id: 2 },
      ],
    });
    await pinch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { x: pinchTarget.x - 35, y: surfaceY, id: 1 },
        { x: pinchTarget.x + 95, y: surfaceY, id: 2 },
      ],
    });
    await pinch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await eventually(
      "pinch changes zoom",
      () => center(phone, "shape"),
      (p) => p.zoom > pinchTarget.zoom * 1.1,
    );
    await control("Fit drawing").tap();
    const clear = async () => {
      if (await control("Close").isVisible()) await control("Close").tap();
    };
    await clear();
    const dock = phone.locator(".phone-dock");
    const box = (await dock.boundingBox())!;
    await phone.mouse.move(box.x + 100, box.y + 30);
    await phone.mouse.down();
    await phone.mouse.move(box.x + 100, box.y - 65, { steps: 6 });
    await phone.mouse.up();
    const grip = phone.getByRole("button", { name: /Resize sheet/ });
    await grip.waitFor();
    await snap("empty-comments");
    if (process.env.BOARDS_SCREENSHOTS) {
      await grip.press("ArrowDown");
      await snap("peek");
      await grip.press("ArrowUp");
    }
    await grip.tap();
    await phone.waitForTimeout(320);
    expect((await grip.boundingBox())!.y).toBeLessThan(120);
    await snap("expanded");
    await control("Close comments").tap();
    await phone.waitForTimeout(100);
    await tap("text");
    await control("Edit text").waitFor();
    await snap("text-selected");
    await control("Edit text").tap();
    const area = phone.locator("textarea.excalidraw-wysiwyg");
    await area.waitFor();
    await phone.setViewportSize({ width: 390, height: 484 });
    await phone.waitForTimeout(200);
    await snap("editing");
    const rect = (await area.boundingBox())!;
    expect(rect.y).toBeGreaterThan(48);
    expect(rect.y + rect.height).toBeLessThan(418);
    await area.fill("Discard me");
    await control("Cancel").tap();
    await area.waitFor({ state: "hidden" });
    await phone.setViewportSize({ width: 390, height: 844 });
    await eventually(
      "cancel restores original",
      () => element(phone, "text"),
      (e) => e?.text === "original",
    );
    await clear();
    await control("Fit drawing").tap();
    await phone.waitForTimeout(380);
    await tap("text");
    await control("Edit text").tap();
    await area.fill("mobile");
    await control("Done").tap();
    await eventually(
      "Done reaches tablet",
      () => element(tablet, "text"),
      (e) => e?.text === "mobile",
    );
    await clear();
    await control("Fit drawing").tap();
    await tap("text");
    await control("Edit text").tap();
    await area.fill("Back commits");
    await control("Back").tap();
    await area.waitFor({ state: "hidden" });
    await eventually(
      "Back commits text without closing the board",
      () => element(tablet, "text"),
      (e) => e?.text === "Back commits",
    );
    await clear();
    await control("Fit drawing").tap();
    const point = await center(phone, "shape");
    await phone.touchscreen.tap(point.x, point.y);
    await phone.getByRole("button", { name: "Edit text" }).waitFor({ timeout: 1800 });
    await snap("selection");
    if (process.env.BOARDS_SCREENSHOTS) {
      await control("Style").tap();
      await snap("style");
      await control("Close tools").tap();
    }
    const cdp = await phone.context().newCDPSession(phone);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: point.x, y: point.y }],
    });
    for (const dx of [5, 10, 15, 30, 50]) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: point.x + dx, y: point.y }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await eventually(
      "drag persists",
      () => remote("shape"),
      (e) => e && Math.abs(e.x - 180) > 10,
    );
    const moved = await remote("shape");
    await eventually(
      "drag reaches tablet",
      () => element(tablet, "shape"),
      (e) => Math.abs(e?.x - moved.x) < 0.1,
    );
    await control("Board options").tap();
    await snap("options");
    await phone.locator(".phone-palette").getByRole("button", { name: "Undo" }).tap();
    await eventually(
      "Undo reaches tablet",
      () => element(tablet, "shape"),
      (e) => Math.abs(e?.x - 180) < 1,
    );
    await phone.locator(".phone-palette").getByRole("button", { name: "Redo" }).tap();
    await eventually(
      "Redo reaches tablet",
      () => element(tablet, "shape"),
      (e) => Math.abs(e?.x - moved.x) < 1,
    );
    await control("Close tools").tap();
    await tablet.getByRole("button", { name: "Fit drawing" }).click();
    const textPoint = await center(tablet, "text");
    await tablet.mouse.dblclick(textPoint.x, textPoint.y);
    const editor = tablet.locator("textarea.excalidraw-wysiwyg");
    await editor.waitFor({ timeout: 5000 });
    await editor.fill("edited on tablet");
    await tablet.keyboard.press("Escape");
    await eventually(
      "text edit persists after Escape",
      () => remote("text"),
      (e) => e?.text === "edited on tablet",
    );
    await eventually(
      "text edit reaches phone",
      () => element(phone, "text"),
      (e) => e?.text === "edited on tablet",
    );
    await phone.getByRole("button", { name: "Comments" }).click();
    const p = await center(phone, "shape");
    await phone.touchscreen.tap(p.x, p.y);
    await phone.getByRole("textbox", { name: "Add a comment…" }).fill("Review from phone");
    await phone.getByRole("button", { name: "Comment", exact: true }).click();
    await eventually("comment committed by the daemon",async()=> (await (await fetch(origin+"/v2/boards/mobile-test/log")).json() as any).entries,
      entries=>entries.some((r:any)=>r.summary.comments?.includes("comment.put")));
    await tablet.getByRole("button", { name: "Comments" }).click();
    await tablet.getByText("Review from phone").waitFor();
    await capture(tablet, "tablet-comments");
    await eventually(
      "text confirmation despite browser font metrics",
      () => tablet.evaluate(() => (window as any).agentBoardSync.status.pending),
      (count) => count === 0,
    );
    await tablet.reload();
    try {
      await tablet.getByRole("status").filter({ hasText: "Live" }).waitFor({ timeout: 15000 });
    } catch (error) {
      console.log("reload diagnostics", {
        body: (await tablet.locator("body").innerText()).slice(0, 1000),
        errors,
      });
      await tablet.screenshot({ path: "/tmp/agent-boards-reload-failure.png" });
      throw error;
    }
    await eventually(
      "reload restores shape",
      () => element(tablet, "shape"),
      (e) => Math.abs(e?.x - moved.x) < 0.1,
    );
    await tablet.getByRole("button", { name: "Comments" }).click();
    await tablet.getByText("Review from phone").waitFor();
    await control("Close comments").tap();
    await phone.locator(".ab-pin").tap();
    await control("Resolve").waitFor();
    expect(await phone.getByText("Review from phone").isVisible()).toBe(true);
    const urlBefore = phone.url();
    const lengthBefore = await phone.evaluate(() => history.length);
    async function browserBack() {
      await phone.goBack({ timeout: 3000 });
      await phone.waitForURL(urlBefore, { timeout: 1500 });
      expect(await phone.evaluate(() => history.length)).toBe(lengthBefore);
    }
    // A pin is a shortcut. Return directly to the selection beneath the sheet.
    await browserBack();
    await control("Edit text").waitFor();
    await control("Style").tap();
    await browserBack();
    expect(await control("Yellow").isVisible()).toBe(false);
    await control("Back").tap();
    await control("Canvas").waitFor();
    await control("Comments").tap();
    await control("Open thread").tap();
    const reply = phone.getByRole("textbox", { name: "Reply…" });
    await reply.fill("draft");
    await control("Link a canvas element").tap();
    await browserBack();
    expect(await reply.inputValue()).toBe("draft");
    await control("Delete comment").tap();
    await browserBack();
    expect(await control("Confirm deletion").isVisible()).toBe(false);
    await control("Edit comment").tap();
    await phone.getByRole("textbox", { name: "Edit comment" }).fill("unsaved edit");
    await control("Back in comments").tap();
    expect(await phone.getByText("Review from phone").isVisible()).toBe(true);
    await control("Edit comment").tap();
    expect(await phone.getByRole("textbox", { name: "Edit comment" }).inputValue()).toBe("unsaved edit");
    await control("Cancel").tap();
    await control("Change targets").tap();
    await control("Back").tap();
    await control("Resolve").waitFor();
    const beforeJump = await center(phone, "shape");
    await phone.locator(".targets .chip").tap();
    await eventually(
      "link focuses component",
      () => center(phone, "shape"),
      (v) => v.zoom > beforeJump.zoom,
    );
    await browserBack();
    await eventually(
      "Back restores previous camera",
      () => center(phone, "shape"),
      (v) => Math.abs(v.zoom - beforeJump.zoom) < 0.001,
    );
    await control("Resolve").waitFor();
    await browserBack();
    await control("Open thread").waitFor();
    await control("Open thread").tap();
    expect(await reply.inputValue()).toBe("draft");
    await reply.fill("");
    await control("Back in comments").tap();
    await phone.getByLabel("Search comments").fill("absent");
    await browserBack();
    await control("Open thread").waitFor();
    await grip.tap();
    await browserBack();
    expect(await grip.getAttribute("aria-label")).toContain("Expand");
    await browserBack();
    await control("Canvas").waitFor();
    await control("Board options").tap();
    await control("Full Excalidraw tools").tap();
    await browserBack();
    await control("Canvas").waitFor();
    await control("Draw").tap();
    await control("Box").tap();
    await browserBack();
    expect(await control("Canvas").getAttribute("class")).toBe("active");
    await phone.locator(".ab-pin").tap();
    await control("Resolve").waitFor();
    if (process.env.BOARDS_SCREENSHOTS) {
      await reviewThreads(phone);
      await reviewExample(phone, origin+"/b/device-sync", origin);
    }
    if (!process.env.BOARDS_SCREENSHOTS) {
      await browserBack();
      await phone.goBack();
      await phone.getByLabel("Board link").waitFor();
      await phone.goForward();
      await phone.locator("#status[data-live=true]").waitFor();
      expect(phone.url()).toBe(urlBefore);
    }
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(pages.map((p) => p.close()));
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 60000);

for (const host of ["browser", "Mac embed"]) test(host + " replays a disconnected comment and preserves drafts across stale rejections", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "mobile-discussion-limit-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage();
  try {
    if (host === "Mac embed") {
      await page.addInitScript(() => {
        Object.assign(window, { boardNativeToolbar: true, webkit: { messageHandlers: { boardComments: { postMessage() {} } } } });
      });
    }
    const url = `${engine.base}/b/discussion-limit`;
    expect((await fetch(`${engine.base}/v2/boards/discussion-limit`, { method: "POST" })).status).toBe(201);
    const key = `agentboards:drafts:${url}`;
    const review = { version: 4, value: null, epoch: "epoch" };
    const connections: WebSocketRoute[] = [];
    const attempts: string[] = [];
    await page.routeWebSocket("**/v2/boards/discussion-limit/discussion", (route) => {
      route.onMessage((frame) => attempts.push(String(frame)));
      route.send(JSON.stringify({ review }));
      connections.push(route);
    });
    await page.goto(url);

    await page.waitForFunction(() => window.reviewConnecting === false);

    const submit = (text: string) =>
      page.evaluate(({ key, text }) => {
        const value = JSON.stringify({ threads: [{ id: "t", ids: [], resolved: false, created: 1,
          messages: [{ id: "m", text, created: 1, links: [] }] }], labels: {} });
        if (!window.submitReview?.(value)) throw new Error("Discussion submission failed");
        if (localStorage.getItem(key)) throw Error("Unexpected discussion mirror");
        return value;
      }, { key, text });
    const storage = () => page.evaluate((key) => ({
      review: window.currentReview?.(),
      pending: localStorage.getItem(`${key}:pending`),
      recovered: Object.keys(localStorage).filter((k) => k.startsWith(`${key}:conflict:`)).map((k) => localStorage.getItem(k)),
    }), key);
    await submit("first draft");
    const first = await eventually("first draft sent", async () => attempts[0], Boolean);
    await connections[0].close();
    await eventually("reconnected discussion", async () => connections.length, count => count === 2);
    const route = connections[1];
    expect(await eventually("unchanged request replayed", async () => attempts[1], Boolean)).toBe(first);
    expect((await storage()).pending).toBe(first);
    const rejected = JSON.parse(first).requestId;
    const refusal = { review, rejected, error: "Change exceeds the v2 message limit" };
    route.send(JSON.stringify(refusal));
    await page
      .getByRole("alert")
      .filter({ hasText: `${refusal.error} Your draft was saved locally.` })
      .waitFor({ timeout: 3_000 });
    expect(await storage()).toEqual({ review: null, pending: null, recovered: [first] });

    const value = await submit("next draft");
    const next = await eventually("next draft sent", async () => attempts[2], Boolean);
    const accepted = JSON.parse(next).requestId;
    expect(accepted).not.toBe(rejected);
    route.send(JSON.stringify({ ...refusal, review: { ...review, version: 1 } }));
    // An unchanged authoritative review triggers replay of only the request that is still pending.
    route.send(JSON.stringify({ review }));
    expect(await eventually("newer draft still pending", async () => attempts[3], Boolean)).toBe(next);
    expect(await storage()).toEqual({ review: value, pending: next, recovered: [first] });
    route.send(JSON.stringify({ review: { ...review, version: 5, value }, accepted }));
    await eventually("new draft acknowledged", storage, (state) => state.pending === null);
    expect(await storage()).toEqual({ review: value, pending: null, recovered: [first] });
    expect(attempts).toEqual([first, first, next, next]);
    expect(await page.evaluate(() => Object.values(localStorage).includes(window.currentReview?.()))).toBe(false);
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30_000);

test("Capacitor cold start, warm board switch and invalid links use the same isolated editor", async () => {
  const scratch=await mkdtemp(join(tmpdir(),"native-viewer-"));
  const engine=await spawnEngine(scratch,{env:{AGENT_BOARDS_VIEWER_DIR:buildDir!}});
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const links = [engine.base+"/b/first",engine.base+"/b/second"];
  const opened: string[] = [];
  try {
    // Emulate the Capacitor plugin contract, never contact the real tailnet.
    await page.addInitScript((url) => {
      const w = window as any;
      w.androidBridge = {};
      w.Capacitor = {
        PluginHeaders: [
          {
            name: "App",
            methods: [
              { name: "minimizeApp", rtype: "promise" },
              { name: "getLaunchUrl", rtype: "promise" },
              { name: "addListener", rtype: "callback" },
            ],
          },
        ],
        nativeCallback(_plugin: string, _name: string, options: any, cb: any) {
          w[options.eventName] = cb;
          return "123";
        },
        nativePromise: async (_plugin: string, name: string) => {
          if (name === "minimizeApp") w.minimized = true;
          return { url };
        },
      };
    }, links[0]);
    page.on("websocket",ws=>{
      const board=/^\/v2\/boards\/([^/]+)\/discussion$/.exec(new URL(ws.url()).pathname)?.[1];
      if(board) opened.push(board);
    });
    for(const id of ["first","second"]) await fetch(engine.base+"/v2/boards/"+id,{method:"POST"});
    // Editor liveness and the discussion socket are independent signals.
    const discussion = (id:string) => page.waitForEvent("websocket", {
      predicate: ws => new URL(ws.url()).pathname === "/v2/boards/"+id+"/discussion",
      timeout: 4000,
    });
    await Promise.all([discussion("first"), page.goto(links[0])]);
    await page.locator("#status[data-live=true]").waitFor({ timeout: 4000 });
    expect(await page.locator("header strong").innerText()).toBe("first");
    await page.evaluate(() =>
      (window as any).appUrlOpen({ url: "https://untrusted.invalid/boards/first#invalid" }),
    );
    expect(await page.locator("header strong").innerText()).toBe("first");
    await page.getByRole("button", { name: "Comments" }).click();
    await Promise.all([discussion("second"), page.evaluate((url) => (window as any).appUrlOpen({ url }), links[1])]);
    await page.locator("header strong").filter({ hasText: "second" }).waitFor({ timeout: 4000 });
    await page.locator("#status[data-live=true]").waitFor({ timeout: 4000 });
    expect(await page.evaluate(() => !!(window as any).agentComments)).toBe(false);
    expect(opened).toEqual(["first", "second"]);
    const headerHeight = () => page.locator("#app > header").evaluate(el => el.getBoundingClientRect().height);
    expect(await headerHeight()).toBe(40);
    const portrait = page.viewportSize()!;
    await page.setViewportSize({ width: 844, height: 390 });
    await page.locator(".phone-dock").waitFor({ timeout: 2000 });
    expect(await headerHeight()).toBe(40);
    const sync = (await page.locator("header .sync-trigger").boundingBox())!;
    expect(Math.min(sync.width, sync.height)).toBeGreaterThanOrEqual(48);
    await page.setViewportSize(portrait);
    const hardwareBack = () => page.evaluate(() => (window as any).backButton({ canGoBack: false }));
    const btn = (name: string) => page.getByRole("button", { name, exact: true });
    await page.locator(".phone-dock").getByLabel("Draw", { exact: true }).tap();
    await hardwareBack();
    expect(await btn("Close tools").isVisible()).toBe(false);
    await btn("Comments").tap();
    await btn("New comment").tap();
    await btn("Link a canvas element").tap();
    await hardwareBack();
    await page.getByRole("textbox", { name: "Add a comment…" }).waitFor();
    await hardwareBack();
    await btn("New comment").waitFor();
    await hardwareBack();
    await btn("Canvas").waitFor();
    await hardwareBack();
    await page.getByLabel("Board link").waitFor();
    expect(await page.locator(".recents strong").allTextContents()).toEqual(["second", "first"]);
    await page.getByRole("button", { name: /Remove second on/ }).tap();
    expect(await page.locator(".recents strong").allTextContents()).toEqual(["first"]);
    await hardwareBack();
    expect(await page.evaluate(() => (window as any).minimized)).toBe(true);
    await page.getByRole("textbox", { name: "Board link" }).fill(links[0]);
    await Promise.all([discussion("first"), page.getByRole("button", { name: "Open board" }).click()]);
    await page.locator("header strong").filter({hasText:/^first$/}).waitFor({timeout:4000});
    await page.locator("#status[data-live=true]").waitFor({ timeout: 4000 });
    expect(opened).toEqual(["first", "second", "first"]);
    await page.context().setOffline(true);
    await page.evaluate((url) => (window as any).appUrlOpen({ url }), links[1]);
    await page.locator("#notice").filter({ hasText: "Board unavailable offline" }).waitFor({ timeout: 6500 });
    expect(await page.locator("#editor").evaluate(el => el.hasAttribute("inert"))).toBe(true);
    expect(await page.locator(".board-loading").isVisible()).toBe(true);
    expect(await page.locator(".phone-dock").isVisible()).toBe(false);
    await page.context().setOffline(false);
    await page.locator("#status[data-live=true]").waitFor({ timeout: 6500 });
    expect(await page.locator(".board-loading").count()).toBe(0);
    await page.locator(".phone-dock").waitFor({ timeout: 2000 });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch,{recursive:true,force:true});
  }
}, 25000);

test("sync details export only this board's recovered edits after a reload", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "mobile-sync-"));
  const engine = await spawnEngine(scratch,{env:{AGENT_BOARDS_VIEWER_DIR:buildDir!,AGENT_BOARDS_PUBLIC_ORIGIN:"http://box.test:3077"}});
  const page = await browser.newPage({ viewport:{width:390,height:844},colorScheme:"dark" });
  try {
    await fetch(engine.base+"/v2/boards/sync",{method:"POST"});
    await page.goto(engine.base+"/b/sync");
    const live = page.locator("#status[data-live=true]");
    await live.waitFor({timeout:10000});
    await page.evaluate(async () => {
      const key = location.origin.replace(/^http/,"ws") + "/v2#sync";
      await new Promise<void>((resolve,reject)=>{
        const request=indexedDB.open("agent-boards-outbox");
        request.onerror=()=>reject(request.error);
        request.onsuccess=()=>{
          const db=request.result;
          const t=db.transaction("recovery","readwrite");
          for(const suffix of ["#2","-other"]) t.objectStore("recovery").add({
            key:key+suffix,epoch:"before",newEpoch:"after",savedAt:new Date().toISOString(),txs:[{id:"offline"+suffix,ops:[]}]
          });
          t.oncomplete=()=>{db.close();resolve();};
          t.onabort=()=>reject(t.error);
        };
      });
    });
    await page.reload();
    await live.waitFor({timeout:10000});
    await page.getByRole("button",{name:"Share board"}).click();
    expect(await page.getByLabel("Board address").inputValue()).toBe("http://box.test:3077/b/sync");
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:/Sync details/}).click();
    const panel=page.getByRole("dialog",{name:"Board sync"});
    await panel.getByText("Pending changes").waitFor();
    const button=panel.getByRole("button",{name:"Download JSON"});
    await button.waitFor({timeout:5000});
    expect(await button.count()).toBe(1);
    const [download]=await Promise.all([page.waitForEvent("download"),button.click()]);
    const record=await Bun.file(await download.path()).json();
    expect(record.txs[0].id).toBe("offline#2");
    await panel.getByRole("button",{name:"Close"}).click();
    expect(await panel.isVisible()).toBe(false);
  } finally {
    await page.close();
    engine.proc.kill();
    await engine.proc.exited;
    await rm(scratch,{recursive:true,force:true});
  }
},30000);

test("the local board list opens an editor whose section follows the viewport", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "viewer-sections-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage();
  try {
    await fetch(engine.base + "/v2/boards/sections", { method: "POST" });
    await page.goto(engine.base);
    await page.locator('a[href="/b/sections"]').click({ timeout: 5000 });
    await page.locator("#status[data-live=true]").waitFor({ timeout: 8000 });
    await page.evaluate(() => {
      const api = (window as any).reviewEditor;
      api.updateScene({ elements: ["First", "Second"].map((name, i) => ({
        id: name, type: "frame", name, x: i * 4000, y: 0, width: 800, height: 600,
        version: 1, versionNonce: i + 1, angle: 0, groupIds: [], frameId: null, isDeleted: false,
        locked: false, opacity: 100, boundElements: null, seed: 1, updated: Date.now(),
      })) });
    });
    const menu = page.getByLabel("Table of contents");
    await menu.waitFor({ timeout: 4000 });
    for (const id of ["Second", "First"]) {
      await page.evaluate((target) => (window as any).reviewEditor.setViewport({
        target, fit: "scale-down", animation: false,
      }), id);
      await eventually("section after viewport change", () => menu.inputValue(), (value) => value === id);
    }
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("desktop menu, Help, Library and untargeted comments expose usable controls", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "viewer-controls-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    await fetch(engine.base + "/v2/boards/desktop", { method: "POST" });
    const url = engine.base + "/b/desktop";
    const drawing = JSON.stringify({ id: "flow:anchor:sankey:API%20server", type: "rectangle", x: 0, y: 0, width: 1200, height: 4200 });
    const seed = Bun.spawn([process.execPath, "cli/board.ts", "add", drawing, "--target", url], { cwd: root });
    expect(await seed.exited).toBe(0);
    await page.goto(url);
    await page.locator("#status[data-live=true]").waitFor();
    const headerBox = (await page.locator("#app > header").boundingBox())!;
    expect(headerBox.height).toBeGreaterThanOrEqual(36);
    expect(headerBox.height).toBeLessThanOrEqual(44);
    const camera = () => page.evaluate(() => {
      const s = (window as any).reviewEditor.getAppState();
      return { x: s.offsetLeft + (s.scrollX + 600) * s.zoom.value,
        y: s.offsetTop + s.scrollY * s.zoom.value, zoom: s.zoom.value };
    });
    const toolbar = await page.locator(".App-toolbar").first().boundingBox();
    const fitted = await eventually("drawing below toolbar", camera,
      v => v.zoom < 1 && v.y > toolbar!.y + toolbar!.height);
    const sync = page.getByRole("button", { name: /Sync details/ });
    await sync.click();
    const details = page.getByRole("dialog", { name: "Board sync" });
    await details.waitFor();
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });
    await button("Canvas menu").click();
    for (const mode of ["Dark", "Light", "System"]) {
      const radio = page.getByRole("radio", { name: new RegExp("^" + mode + " mode") });
      await radio.click();
      await eventually("canvas theme " + mode, () => page.evaluate(() => (window as any).reviewEditor.getAppState().theme), value => value === (mode === "Dark" ? "dark" : "light"));
    }
    await page.getByRole("menuitem", { name: "Help" }).click();
    const close = page.getByRole("dialog", { name: "Help" }).getByRole("button", { name: "Close" });
    await close.waitFor();
    await eventually("Help focus", () => close.evaluate(e => e === document.activeElement), Boolean);
    await close.click();
    await close.waitFor({ state: "hidden" });
    const library = button("Library");
    await library.click();
    await button("Library actions").waitFor();
    await eventually("fitted drawing shifts left of Library", camera, v => v.x < fitted.x - 80);
    // macOS accessibility targets the outer button instead of its nested icon.
    await library.dispatchEvent("pointerdown", { bubbles: true });
    await library.evaluate(el => (el as HTMLButtonElement).click());
    await button("Library actions").waitFor({ state: "hidden" });
    await eventually("recenter after Library closes", camera, v => Math.abs(v.x - fitted.x) < 2);
    await button("Zoom in").click();
    const manual = await eventually("manual zoom", camera, v => v.zoom > fitted.zoom + 0.05);
    await library.click();
    await button("Library actions").waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await camera()).toEqual(manual);
    await page.locator(".sidebar").getByRole("button", { name: "Close", exact: true }).click();
    await button("Comments").click();
    await button("New comment").click();
    await page.getByText(/Click a shape on the canvas to attach/).waitFor();
    expect(await button("Link a canvas element").count()).toBe(0);
    expect(await button("Comment").isDisabled()).toBe(true);
    const name = "agent-" + crypto.randomUUID();
    await page.evaluate(() => {
      const value = JSON.stringify({ threads: [{ id: "t", ids: ["flow:anchor:sankey:API%20server"], resolved: false, created: 1,
        messages: [{ id: "m", text: "Review", created: 1, links: [] }] }], labels: {} });
      if (!window.submitReview?.(value)) throw new Error("Discussion submission failed");
    });
    await page.waitForFunction(() => !Object.keys(localStorage).some(key => key.endsWith(":pending")));
    const { epoch } = await (await fetch(engine.base + "/v2/boards/desktop/comments")).json() as { epoch: string };
    const reply = Bun.spawn([process.execPath, "cli/board.ts", "reply", "t", "Done", "--if-epoch", epoch, "--target", engine.base + "/b/desktop", "--json"], {
      cwd: root, env: { ...process.env, AGENT_BOARDS_ACTOR: name }, stdout: "pipe", stderr: "pipe",
    });
    if (await reply.exited) throw new Error(await new Response(reply.stdout).text() + await new Response(reply.stderr).text());
    await page.reload();
    await page.locator("#status[data-live=true]").waitFor();
    const pin = button("Open thread 1 on API server");
    await pin.waitFor();
    await button("Canvas menu").click();
    await page.getByRole("menuitem", { name: "Help" }).click();
    await close.waitFor();
    await pin.waitFor({ state: "hidden" });
    expect(await page.locator(".HelpDialog a:visible").count()).toBe(0);
    await close.click();
    await pin.waitFor();
    await button("Comments").click();
    await button("Open thread").first().click();
    const author = page.locator(".comments .meta strong").last();
    expect(await author.getAttribute("title")).toBe(name);
    expect(await author.evaluate(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await page.locator(".comments .meta .time").last().evaluate(el =>
      el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right)).toBe(true);
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("embedded Mac board keeps its URL and routes native menu toggles to the live editor", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "embedded-board-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  try {
    await page.addInitScript(() => {
      Object.assign(window, { boardNativeToolbar: true, webkit: { messageHandlers: { boardComments: { postMessage(data: any) {
        if (data.sections) (window as any).sections = data.sections;
      } } } } });
    });
    await fetch(engine.base + "/v2/boards/embedded", { method: "POST" });
    const url = engine.base + "/b/embedded";
    const heading = { type: "text", id: "intro", x: 100, y: 100, fontSize: 36, text: "1. Intro" };
    const seed = Bun.spawn([process.execPath, "cli/board.ts", "add", JSON.stringify(heading), "--target", url], { cwd: root });
    expect(await seed.exited).toBe(0);
    await page.goto(url);
    await page.locator(".native-toolbar #status[data-live=true]").waitFor({ state: "attached" });
    expect(await page.locator("#app > header").evaluate(el => el.getBoundingClientRect().height)).toBe(0);
    await page.waitForFunction(() => (window as any).sections?.some((s: any) => s.id === "intro"));
    expect(await page.evaluate(() => (window as any).goToBoardSection("intro"))).toBe(true);
    expect(await page.locator("header .contents").count()).toBe(0);
    expect(await page.locator("#editor").evaluate(el => el.getBoundingClientRect().top)).toBe(0);
    const status = page.locator("#status");
    await status.evaluate(el => Object.assign(el.dataset, { live: "false", saving: "true" }));
    await status.waitFor({ state: "visible" });
    expect(await page.locator("#app > header").evaluate(el => el.getBoundingClientRect().height)).toBe(0);
    await status.evaluate(el => el.dataset.saving = "false");
    expect(await page.locator("#app > header").evaluate(el => el.getBoundingClientRect().height)).toBe(0);
    await status.evaluate(el => el.dataset.live = "true");
    expect(await page.evaluate(() => (window as any).fitBoard())).toBe(true);
    expect(await page.evaluate(() => (window as any).showBoardSync())).toBe(true);
    await page.getByRole("dialog", { name: "Board sync" }).waitFor();
    await page.keyboard.press("Escape");
    expect(await page.getByRole("button", { name: "Back", exact: true }).count()).toBe(0);
    expect(await page.locator("header strong:visible").count()).toBe(0);
    expect(await page.evaluate(() => history.state?.board)).toBeUndefined();
    const library = page.getByRole("button", { name: "Library actions" });
    const share = page.getByRole("dialog", { name: "Share board" });
    for (const state of ["visible", "hidden"] as const) {
      expect(await page.evaluate(() => (window as any).toggleBoardLibrary())).toBe(true);
      await library.waitFor({ state });
    }
    for (const state of ["visible", "hidden"] as const) {
      expect(await page.evaluate(() => (window as any).toggleBoardShare())).toBe(true);
      await share.waitFor({ state });
    }
    await page.setViewportSize({ width: 680, height: 900 });
    expect(await page.locator(".phone-ui:visible").count()).toBe(0);
    expect(await page.locator("#editor").evaluate(el => el.getBoundingClientRect().top)).toBe(0);
    await page.getByTestId("toolbar-lock").waitFor({ state: "visible" });
    expect(page.url()).toBe(url);
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 20000);

test("desktop load, reload, toolbar/CLI fit, Library and Comments keep drawings and More tools clear", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "viewer-fit-occlusion-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage({ viewport: { width: 1309, height: 1055 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    await fetch(engine.base + "/v2/boards/fit-layout", { method: "POST" });
    const url = engine.base + "/b/fit-layout";
    const seed = Bun.spawn(
      [
        process.execPath,
        "cli/board.ts",
        "add",
        JSON.stringify([
          { id: "banner", type: "rectangle", x: 0, y: 0, width: 1200, height: 90, text: "Top banner" },
          { id: "client", type: "rectangle", x: 0, y: 940, width: 250, height: 60, text: "Client" },
          { id: "gateway", type: "rectangle", x: 450, y: 940, width: 250, height: 60, text: "Gateway" },
        ]),
        "--target",
        url,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(await seed.exited).toBe(0);

    const bounds = () =>
      page.evaluate(() => {
        const s = (window as any).reviewEditor.getAppState();
        const x = (p: number) => s.offsetLeft + (p + s.scrollX) * s.zoom.value;
        const y = (p: number) => s.offsetTop + (p + s.scrollY) * s.zoom.value;
        const rects = (selector: string) =>
          [...document.querySelectorAll(selector)].map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
        const top = Math.max(...rects(".App-toolbar, .HintViewer, .HintViewer *").map((r) => r.bottom));
        const bottom = Math.min(...rects('.zoom-actions, .undo-redo-buttons, [aria-label="Zoom out"]').map((r) => r.top));
        const sidebar = rects(".sidebar")[0];
        const shadow = [...document.body.children].map((c) => c.shadowRoot?.querySelector(".comments")).find((el) => el && el.getClientRects().length);
        const comments = shadow?.getBoundingClientRect();
        return {
          top,
          bottom,
          start: y(0),
          end: y(1000),
          left: x(0),
          right: x(1200),
          sidebarLeft: sidebar?.left ?? null,
          commentsLeft: comments?.left ?? null,
          zoom: s.zoom.value,
        };
      });

    const expectClear = async (label: string, extra?: (b: Awaited<ReturnType<typeof bounds>>) => boolean) => {
      await eventually(
        label,
        bounds,
        (b) =>
          b.zoom < 1 &&
          Number.isFinite(b.top) &&
          Number.isFinite(b.bottom) &&
          b.start >= b.top &&
          b.end <= b.bottom &&
          (!extra || extra(b)),
      );
    };

    await page.goto(url);
    await page.locator("#status[data-live=true]").waitFor();
    await expectClear("initial load clears hint and zoom controls");

    await page.reload();
    await page.locator("#status[data-live=true]").waitFor();
    await expectClear("reload clears hint and zoom controls");

    await button("Fit drawing").click();
    await expectClear("toolbar fit clears hint and zoom controls");

    await button("Library").click();
    await button("Library actions").waitFor();
    await expectClear("Library fit clears hint, zoom controls and sidebar", (b) => b.sidebarLeft !== null && b.right <= b.sidebarLeft);
    await page.locator(".sidebar").getByRole("button", { name: "Close", exact: true }).click();
    await button("Library actions").waitFor({ state: "hidden" });

    const cliFit = Bun.spawn(
      [process.execPath, "cli/board.ts", "camera", JSON.stringify({ action: "fit", padding: 84, duration: 0 }), "--target", url],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(await cliFit.exited).toBe(0);
    await expectClear("CLI camera fit clears hint and zoom controls");

    await button("Comments").click();
    await page.getByText("No comments yet").waitFor();
    await page.locator(".App-toolbar__extra-tools-trigger").click();
    await page.getByText("Frame tool", { exact: false }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("Frame tool", { exact: false }).waitFor({ state: "hidden" });
    await page.getByText("No comments yet").waitFor();

    await button("Fit drawing").click();
    await expectClear("fit with Comments open clears drawer, hint and zoom controls", (b) => b.commentsLeft !== null && b.right <= b.commentsLeft);
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("embedded Mac mode without native toolbar keeps header slim with compact controls and dialogs", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "embedded-slim-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  try {
    await page.addInitScript(() => {
      Object.assign(window, { webkit: { messageHandlers: { boardComments: { postMessage() {} } } } });
    });
    await fetch(engine.base + "/v2/boards/embedded-slim", { method: "POST" });
    await page.goto(engine.base + "/b/embedded-slim");
    await page.locator("#status[data-live=true]").waitFor();
    const header = (await page.locator("#app > header.embedded").boundingBox())!;
    expect(header.height).toBeGreaterThanOrEqual(30);
    expect(header.height).toBeLessThanOrEqual(34);
    expect(await page.getByRole("button", { name: "Back", exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Comments", exact: true }).count()).toBe(0);
    expect(await page.locator("header strong:visible").count()).toBe(0);
    for (const name of ["Fit drawing", "Share board"]) {
      const box = (await page.getByRole("button", { name, exact: true }).boundingBox())!;
      expect(box.height).toBeLessThanOrEqual(26);
      expect(box.y).toBeGreaterThanOrEqual(header.y);
      expect(box.y + box.height).toBeLessThanOrEqual(header.y + header.height);
    }
    await page.getByRole("button", { name: "Share board", exact: true }).click();
    const shareDialog = page.getByRole("dialog", { name: "Share board" });
    await shareDialog.waitFor();
    await shareDialog.getByRole("button", { name: "Close" }).click();
    await shareDialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /Sync details/ }).click();
    const syncDialog = page.getByRole("dialog", { name: "Board sync" });
    await syncDialog.waitFor();
    await syncDialog.getByRole("button", { name: "Close" }).click();
    await syncDialog.waitFor({ state: "hidden" });
  } finally {
    await page.close();
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 20000);

test("Hand double-click targets a comment in the browser and native Mac inspector", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "hand-comment-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  try {
    const url = engine.base + "/b/navigation";
    await fetch(engine.base + "/v2/boards/navigation", { method: "POST" });
    const shape = { id: "target", type: "rectangle", x: 0, y: 0, width: 240, height: 160, backgroundColor: "#faa" };
    const seed = Bun.spawn([process.execPath, "cli/board.ts", "add", JSON.stringify(shape), "--target", url], { cwd: root });
    expect(await seed.exited).toBe(0);
    for (const native of [false, true]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(4000);
      try {
        if (native) await page.addInitScript(() => {
          Object.assign(window, {
            boardNativeToolbar: true,
            webkit: { messageHandlers: { boardComments: { postMessage(state: any) {
              if (state.visible) (window as any).inspector = state;
            } } } },
          });
        });
        await page.goto(url);
        await page.locator("#status[data-live=true]").waitFor({ state: "attached" });
        await page.getByTestId("toolbar-lock").click();
        await page.getByRole("button", { name: "Unlock to edit" }).waitFor();
        const { x, y } = await page.evaluate(() => {
          const api = (window as any).reviewEditor;
          if (!api.getAppState().viewModeEnabled || api.getAppState().activeTool.type !== "hand") throw Error("Lock did not enter pan mode");
          const s = api.getAppState();
          return { x: s.offsetLeft + (120 + s.scrollX) * s.zoom.value, y: s.offsetTop + (80 + s.scrollY) * s.zoom.value };
        });
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 30, y, { steps: 5 });
        await page.mouse.up();
        await page.mouse.dblclick(100, 200);
        await page.keyboard.down("Meta");
        await page.mouse.dblclick(x, y);
        await page.keyboard.up("Meta");
        expect(await page.evaluate(() => !!window.agentComments?.visible)).toBe(false);
        await page.mouse.dblclick(x, y);
        if (native) {
          await page.waitForFunction(() => (window as any).inspector?.composing);
          expect(await page.evaluate(() => (window as any).inspector.targets[0].id)).toBe("target");
        } else {
          const input = page.getByPlaceholder("Add a comment…");
          await input.waitFor();
          expect(await input.evaluate(el => el.matches(":focus"))).toBe(true);
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await engine.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

test("iframe follows editor changes without sharing drafts or exposing editing by default", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "boards-embed-"));
  const engine = await spawnEngine(scratch, { env: { AGENT_BOARDS_VIEWER_DIR: buildDir! } });
  const page = await browser.newPage();
  try {
    const base = engine.base;
    expect((await fetch(base + "/v2/boards/sample", { method: "POST" })).status).toBe(201);
    const html = (path: string) => fetch(base + path, { headers: { Accept: "text/html" } });
    expect((await html("/b/sample")).headers.get("x-frame-options")).toBe("DENY");
    expect((await html("/embed/sample?mode=view&mode=edit")).status).toBe(400);
    expect((await html("/embed/sample?mode=edit")).headers.get("content-security-policy"))
      .toContain("frame-ancestors 'self'");
    const poster = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const htmlPage = boardEmbed(base + "/b/sample", poster);
    await page.setContent(htmlPage);
    await page.locator("main.live iframe").waitFor({ timeout: 8000 });
    const view = page.frames()[1]!;
    await view.getByText("Live · View only").waitFor({ timeout: 8000 });
    expect(await view.evaluate(() => (window as any).reviewEditor.getAppState().viewModeEnabled)).toBe(true);
    expect(await view.evaluate(() => localStorage.getItem("agentboards:install"))).toBeNull();
    const host = await browser.newPage({ viewport: { width: 900, height: 620 } });
    try {
      await host.goto(base + "/");
      await host.setContent('<iframe width="840" height="560" src="' + base + '/embed/sample?mode=edit"></iframe>');
      const edit = host.frames()[1]!;
      await edit.getByRole("status").filter({ hasText: "Live" }).waitFor({ timeout: 8000 });
      await edit.getByRole("button", { name: "Unlock to edit" }).click();
      await edit.locator('[data-testid="toolbar-rectangle"]').click({ timeout: 2500 });
      const box = (await edit.locator("#editor").boundingBox())!;
      await host.mouse.move(box.x + 410, box.y + 245);
      await host.mouse.down();
      await host.mouse.move(box.x + 470, box.y + 295, { steps: 5 });
      await host.mouse.up();
      await view.waitForFunction(() => (window as any).reviewEditor.getSceneElements()[0]?.type === "rectangle",
        undefined, { timeout: 5000 });
    } finally {
      await host.close();
    }
    await page.goto("about:blank");
    await page.setContent('<meta http-equiv="Content-Security-Policy" content="frame-src https:">' + htmlPage);
    await page.getByRole("button", { name: "Zoom in" }).click({ timeout: 2500 });
    expect(await page.locator("img.zoom").isVisible()).toBe(true);
    expect(await page.locator("iframe").isVisible()).toBe(false);
  } finally {
    await page.close();
    engine.proc.kill();
    await engine.proc.exited;
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);
