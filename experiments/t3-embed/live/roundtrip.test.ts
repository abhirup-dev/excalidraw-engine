import { test, expect } from "bun:test";
import { chromium } from "playwright-core";
import { chromiumExecutable } from "../../../test/support/chromium";
import { spawnEngine } from "../../../test/support/engine-process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("same-origin embed syncs edits and a sandbox offers the direct board link", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "embed-v2-"));
  const engine = await spawnEngine(tmp);
  const browser = await chromium.launch({ executablePath: chromiumExecutable() });
  try {
    const base = engine.base + "/v2/boards/lab";
    const post = (path: string, body: object) =>
      fetch(base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("", {})).ok).toBe(true);
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const link = engine.base + "/b/lab";
    const html = (await Bun.file(join(import.meta.dir, "board.html")).text()).replace(
      /(<script type="application\/json" id="scene">).*?(<\/script>)/,
      "$1" + JSON.stringify(link) + "$2",
    );
    await page.goto(engine.base + "/v2/health");
    await page.setContent(html);
    await page.waitForFunction(() => window.lastStatus?.state === "live");
    expect(
      (
        await post("/add", {
          id: "seed",
          element: { type: "rectangle", id: "card", x: 4, y: 5, width: 30, height: 50 },
        })
      ).ok,
    ).toBe(true);
    await page.waitForFunction(() => window.reviewEditor.getSceneElements().some((e) => e.id === "card"));
    await page.evaluate(() => window.reviewEditor.mutateElement(window.reviewEditor.getSceneElements()[0], { x: 44 }));
    await page.waitForFunction(() => window.lastStatus.rev === 2);
    expect((await (await fetch(base + "/snapshot")).json()).elements[0].x).toBe(44);
    expect((await post("/camera", { action: "zoom", zoom: 1.25, duration: 0 })).ok).toBe(true);
    await page.waitForFunction(() => window.reviewEditor.getAppState().zoom.value === 1.25);
    await page.setContent('<iframe sandbox="allow-scripts allow-popups"></iframe>');
    await page.evaluate((value) => (document.querySelector("iframe").srcdoc = value), html);
    const frame = page.frameLocator("iframe");
    expect(await frame.locator("#state a").getAttribute("href")).toBe(link);
  } finally {
    await browser.close();
    await engine.stop();
    await rm(tmp, { recursive: true, force: true });
  }
}, 45000);
