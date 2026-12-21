import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumExecutable } from "../test/support/chromium";
import { spawnEngine } from "../test/support/engine-process";
import { editableBoard } from "./build-inline";

test("inline editor opens in pan mode, requires unlock, follows theme and relocks on reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inline-board-"));
  const key = crypto.randomUUID();
  const engine = await spawnEngine(dir, { env: { AGENT_BOARDS_INLINE: "sample:" + key } });
  const browser = await chromium.launch({ executablePath: chromiumExecutable() });
  const html = await editableBoard("sample", { elements: [] }, { socketUrl: engine.socket, key });
  const host = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const parent = '<style>body{margin:0}</style><iframe sandbox="allow-scripts allow-forms allow-popups allow-downloads" width="728" height="640" src="/inline"></iframe>';
      return new Response(req.url.endsWith("/inline") ? html : parent, { headers: { "Content-Type": "text/html" } });
    },
  });
  try {
    const url = engine.base + "/v2/boards/sample";
    expect((await fetch(url, { method: "POST" })).status).toBe(201);
    const page = await browser.newPage({ colorScheme: "light" });
    page.setDefaultTimeout(5000);
    await page.goto(host.url.href);
    const frame = page.frames()[1]!;
    expect(await frame.evaluate(() => window.origin)).toBe("null");
    await frame.getByText("Live · r0").waitFor();
    const unlock = frame.getByRole("button", { name: "Unlock to edit" });
    const rectangle = frame.locator('[data-testid="toolbar-rectangle"]');
    await unlock.waitFor();
    expect(await rectangle.isVisible()).toBe(false);
    await unlock.click();
    await rectangle.click();
    await page.mouse.move(555, 245);
    await page.mouse.down();
    await page.mouse.move(630, 312, { steps: 5 });
    await page.mouse.up();
    await frame.getByText("Live · r1").waitFor();
    await frame.locator(".zoom-in-button").click();
    const zoom = frame.locator(".zoom-actions");
    const before = await zoom.innerText();
    expect(before).toContain("%");
    const canvas = await frame.locator("canvas.interactive").elementHandle();
    const style = await frame.addStyleTag({ content: ":root{color-scheme:dark}" });
    await frame.locator(".excalidraw.theme--dark").waitFor();
    await style.evaluate(node => { node.textContent = ":root{color-scheme:light}"; });
    await frame.locator(".excalidraw:not(.theme--dark)").waitFor();
    expect(await canvas!.evaluate(node => node.isConnected)).toBe(true);
    expect(await zoom.innerText()).toBe(before);
    await frame.getByRole("button", { name: "Lock", exact: true }).click();
    await unlock.waitFor();
    expect(await rectangle.isVisible()).toBe(false);
    await unlock.click();
    const padlock = frame.getByTestId("toolbar-lock");
    await rectangle.click();
    await padlock.click();
    await unlock.waitFor({ timeout: 1500 });
    expect(await rectangle.isVisible()).toBe(false);
    await page.mouse.dblclick(365, 330);
    await page.keyboard.press("f");
    expect(await frame.locator("textarea:visible").count()).toBe(0);
    await unlock.click();
    await frame.locator("canvas.interactive").click({ position: { x: 200, y: 160 } });
    await page.keyboard.press("q");
    await unlock.waitFor({ timeout: 1500 });
    await unlock.click();
    await rectangle.waitFor();
    await page.reload();
    const reopened = page.frames()[1]!;
    await reopened.getByText("Live · r1").waitFor();
    await reopened.getByRole("button", { name: "Unlock to edit" }).waitFor();
    const surface = reopened.locator("canvas.interactive");
    await page.mouse.move(364, 330);
    expect(await surface.evaluate(node => getComputedStyle(node).cursor)).toBe("grab");
    await page.mouse.dblclick(364, 330);
    await page.keyboard.press("f");
    expect(await reopened.locator("textarea:visible").count()).toBe(0);
    expect(await reopened.locator('[data-testid="toolbar-rectangle"]').isVisible()).toBe(false);
    const pixels = () => reopened.locator("canvas.static").evaluate(node => (node as HTMLCanvasElement).toDataURL());
    const original = await pixels();
    await page.mouse.down();
    await page.mouse.move(480, 400, { steps: 8 });
    await page.mouse.up();
    expect((await pixels()) !== original).toBe(true);
    await reopened.getByText("Live · r1").waitFor();
    const snapshot = await (await fetch(url + "/snapshot")).json();
    expect(snapshot.rev).toBe(1);
    expect(snapshot.elements[0].type).toBe("rectangle");
  } finally {
    host.stop(true);
    await browser.close();
    await engine.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
