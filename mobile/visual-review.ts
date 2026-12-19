import { join } from "node:path";
import type { Page } from "playwright";

// Opt-in captures from the integration fixture. Never load a real board or token.
export async function capture(page: Page, name: string) {
  const folder = process.env.BOARDS_SCREENSHOTS;
  if (!folder) return;
  const theme = process.env.BOARDS_THEME === "dark" ? "dark" : "light";
  await page.screenshot({ path: join(folder, theme, name + ".png"), animations: "disabled" });
}

async function ensureVisible(page: Page, name: string) {
  const control = page.getByRole("button", { name, exact: true });
  const box = await control.boundingBox();
  if (
    !box ||
    box.height < 44 ||
    box.x < 0 ||
    box.y < 0 ||
    box.y + box.height > page.viewportSize()!.height ||
    box.x + box.width > page.viewportSize()!.width
  )
    throw new Error(name + " is clipped or too small: " + JSON.stringify(box));
}

export async function reviewThreads(page: Page) {
  const button = (name: string) => page.getByRole("button", { name, exact: true }).first();
  const snap = (name: string) => capture(page, name);
  await snap("thread");
  await button("Edit comment").tap();
  await snap("edit-comment");
  await button("Cancel").tap();
  await button("Delete comment").tap();
  await snap("delete-confirmation");
  await button("Cancel").tap();
  const reply = page.getByRole("textbox", { name: "Reply…" });
  await reply.fill("Let's check this on the tablet.");
  await snap("reply");
  await page.setViewportSize({ width: 390, height: 444 });
  await page.waitForTimeout(280);
  await snap("reply-keyboard");
  await ensureVisible(page, "Reply");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(280);
  await button("Link a canvas element").tap();
  await snap("link-picker");
  await button("Cancel picking").tap();
  await button("Back in comments").tap();
  if (!(await button("Hide comment pins").isVisible())) await button("Comments").tap();
  await snap("threads");
  await button("Hide comment pins").tap();
  await snap("hidden-pins");
  await button("Show comment pins").tap();
  const search = page.getByLabel("Search comments");
  await search.fill("no such thread");
  await snap("search-empty");
  await search.fill("");
  await button("Open thread").tap();
  await button("Resolve").tap();
  await page.getByLabel("Filter comments").selectOption("Resolved");
  await snap("resolved-list");
  await button("Open thread").tap();
  await snap("resolved");
  await button("Reopen").tap();
  await page.getByLabel("Filter comments").selectOption("Open");
  await button("Open thread").tap();
  await page.setViewportSize({ width: 320, height: 680 });
  await snap("narrow-thread");
  await ensureVisible(page, "Reply");
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Change targets").tap();
  await snap("change-targets");
  await button("Cancel picking").tap();
  await button("Close comments").tap();
  await button("Board options").tap();
  await button("Full Excalidraw tools").tap();
  await snap("full-editor");
  await button("Return to dock").tap();
  await button("Back").tap();
  await snap("launch");
  await page.getByLabel("Board link").fill("incomplete");
  await button("Open board").tap();
  await snap("invalid-link");
}

// The same small sync diagram across themes, using the real editor, gateway and CLI.
export async function reviewExample(page: Page, link: string, origin: string) {
  const box = (id: string, x: number, y: number, text: string, backgroundColor: string) => ({
    id,
    type: "rectangle",
    x,
    y,
    width: 136,
    height: 64,
    backgroundColor,
    fillStyle: "solid",
    roundness: { type: 3 },
    label: { text, fontSize: 20 },
  });
  const arrow = (id: string, startElementId: string, endElementId: string) => ({
    type: "arrow",
    id,
    x: 0,
    y: 0,
    startElementId,
    endElementId,
  });
  const command = Bun.spawn([process.execPath, "src/board/cli.ts", "add"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, EXPRESS_SERVER_URL: origin + "/b/device-sync" },
    stdin: new Blob([
      JSON.stringify([
        box("mac", 92, 0, "Mac", "#d0bfff"),
        box("tablet", 0, 168, "Tablet", "#a5d8ff"),
        box("phone", 184, 168, "Phone", "#96f2d7"),
        arrow("to-tablet", "mac", "tablet"),
        arrow("to-phone", "mac", "phone"),
      ]),
    ]),
    stdout: "ignore",
    stderr: "inherit",
  });
  if (await command.exited) throw Error("Could not seed visual fixture");
  await page.goto(link);
  await page.getByRole("status").filter({ hasText: "Live" }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "Fit drawing" }).tap();
  await page.waitForTimeout(250);
  await capture(page, "example");
  const tap = async (id: string) => {
    const p = await page.evaluate((id) => {
      const api = window.reviewEditor!;
      const item = api.getSceneElements().find((e) => e.id === id)!;
      const { offsetLeft, offsetTop, zoom, scrollX, scrollY } = api.getAppState();
      return [
        offsetLeft + (item.x + item.width / 2 + scrollX) * zoom.value,
        offsetTop + (item.y + item.height / 2 + scrollY) * zoom.value,
      ];
    }, id);
    await page.touchscreen.tap(p[0], p[1]);
  };
  await tap("mac");
  await tap("mac");
  await page
    .getByRole("textbox", { name: "Add a comment…" })
    .fill("Can both devices edit this board at once?");
  await page.getByRole("button", { name: "Comment", exact: true }).tap();
  await page.getByRole("button", { name: "Resolve", exact: true }).waitFor();
  await page.waitForTimeout(300);
  await capture(page, "example-thread");
  await page.getByRole("button", { name: "Close comments" }).tap();
  await page.getByRole("button", { name: "Comments" }).tap();
  await page.waitForTimeout(300);
  await capture(page, "example-list");
  await page.locator(".ab-pin").tap();
  await page.getByRole("button", { name: "Link a canvas element" }).tap();
  await page.waitForTimeout(300);
  await capture(page, "pick-component");
  await tap("tablet");
  await page.getByRole("button", { name: "Unlink Tablet" }).waitFor();
  await page.getByRole("textbox", { name: "Reply…" }).fill("Yes. Try moving this one.");
  await page.waitForTimeout(300);
  await capture(page, "linked-reply");
  await page.getByRole("button", { name: "Reply", exact: true }).tap();
  await page.getByText("Yes. Try moving this one.").waitFor();
  await capture(page, "conversation");
  await ensureVisible(page, "Reply");
  await page.getByRole("button", { name: /Resize sheet/ }).tap();
  await capture(page, "conversation-expanded");
  await page.getByRole("button", { name: "Show Tablet", exact: true }).tap();
  await page.waitForTimeout(320);
  await capture(page, "jump-to-link");
  await page.getByRole("button", { name: "Close comments" }).tap();
}
