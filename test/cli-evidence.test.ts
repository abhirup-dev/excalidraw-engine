import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnEngine } from "./support/engine-process.ts";

test("offline rendering and guarded screenshot annotations work without an editor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-evidence-"));
  const run = async (args: string[], status = 0) => {
    const p = Bun.spawn([process.execPath, "cli/board.ts", ...args, "--json"], { stdout: "pipe", stderr: "inherit" });
    const out = await new Response(p.stdout).text();
    expect(await p.exited, out).toBe(status);
    return JSON.parse(out);
  };
  const mmd = join(dir, "a.mmd"),
    scene = join(dir, "a.excalidraw"),
    png = join(dir, "a.png");
  writeFileSync(mmd, "flowchart LR\nA-->B");
  expect((await run(["mermaid", mmd, "--out", scene])).elements).toBeGreaterThan(1);
  expect((await run(["render", scene, "--out", png])).width).toBeGreaterThan(0);
  const engine = await spawnEngine(dir);
  try {
    const live = (args: string[], status = 0) => run([...args, "--target", engine.base + "/b/example"], status);
    await live(["create"]);
    const { epoch, rev } = await live(["status"]);
    const annotate = [
      "annotate",
      png,
      JSON.stringify({
        id: "shot",
        x: 100,
        y: 150,
        width: 640,
        height: 360,
        overlays: [{ id: "ring", type: "ellipse", x: 20, y: 30, width: 50, height: 60 }],
      }),
      "--if-epoch",
      epoch,
    ];
    await live([...annotate, "--if-rev", String(rev + 1)], 1);
    const preview = await live([...annotate, "--dry-run"]);
    expect(preview.elements).toContainEqual(expect.objectContaining({ id: "ring", x: 120, y: 180 }));
    expect(await live(["export"])).toMatchObject({ rev, elements: [], files: {} });
    const saved = await live([...annotate, "--if-rev", String(rev)]);
    expect(saved.rev).toBe(rev + 1);
    const state = await live(["export"]);
    expect(state.elements).toHaveLength(2);
    expect(Object.keys(state.files)).toHaveLength(1);
    expect((await live(["describe"])).warnings).toEqual([]);
  } finally {
    engine.proc.kill();
    await engine.proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
