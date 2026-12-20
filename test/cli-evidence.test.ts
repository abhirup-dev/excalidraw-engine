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
    for (const [index, syntax] of ["short", "canonical"].entries()) {
      const note = syntax + "-note", ring = syntax + "-ring", arrow = syntax + "-arrow";
      const short = syntax === "short";
      const x = 100 + index * 800;
      const annotate = ["annotate", png, JSON.stringify({
        id: syntax, x, y: 150, width: 640, height: 360,
        overlays: [
          { id: note, type: "rectangle", x: 20, y: 30, width: 120, height: 60, customData: { kind: "callout" },
            ...(short ? { text: "TEST" } : { label: { text: "TEST" } }) },
          { id: ring, type: "ellipse", x: 260, y: 30, width: 50, height: 60 },
          { id: arrow, type: "arrow", x: 140, y: 60,
            ...(short ? { startElementId: note, endElementId: ring } : { start: { id: note }, end: { id: ring } }) },
        ],
      }), "--if-epoch", epoch];
      const before = rev + index;
      await live([...annotate, "--if-rev", String(before + 1)], 1);
      const guarded = [...annotate, "--if-rev", String(before)];
      const preview = await live([...guarded, "--dry-run"]);
      expect(preview).toMatchObject({ dryRun: true, rev: before });
      if (short) expect(await live(["export"])).toMatchObject({ rev, elements: [], files: {} });
      const write = [...guarded, "--tx-id", crypto.randomUUID()];
      expect(await live(write)).toMatchObject({ rev: before + 1, duplicate: false, warnings: [] });
      expect(await live(write)).toMatchObject({ rev: before + 1, duplicate: true });
      const state = await live(["export"]);
      expect(state.elements).toHaveLength((index + 1) * 5);
      expect(Object.keys(state.files)).toHaveLength(1);
      for (const { elements } of [preview, state]) {
        const byId = (id: string) => elements.find((e: { id: string }) => e.id === id);
        expect(byId(note)).toMatchObject({ x: x + 20, y: 180, customData: { kind: "callout", annotationOf: syntax } });
        expect(byId(note + "-label")).toMatchObject({ text: "TEST", containerId: note });
        expect(byId(ring)).toMatchObject({ x: x + 260, y: 180 });
        expect(byId(arrow)).toMatchObject({ startBinding: { elementId: note }, endBinding: { elementId: ring } });
        expect(byId(arrow).width).toBeGreaterThan(0);
      }
      expect((await live(["describe"])).warnings).toEqual([]);
    }
  } finally {
    engine.proc.kill();
    await engine.proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
