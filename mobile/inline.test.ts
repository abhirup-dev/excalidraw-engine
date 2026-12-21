import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumExecutable } from "../test/support/chromium";
import { spawnEngine } from "../test/support/engine-process";
import { editableBoard } from "./build-inline";

test("opaque inline editor follows host theme in place and persists edits across reload", async () => {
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
    await frame.locator('[data-testid="toolbar-rectangle"]').click();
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
    await page.reload();
    await page.frames()[1]!.getByText("Live · r1").waitFor();
    const snapshot = await (await fetch(url + "/snapshot")).json();
    expect(snapshot.elements[0].type).toBe("rectangle");
  } finally {
    host.stop(true);
    await browser.close();
    await engine.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
