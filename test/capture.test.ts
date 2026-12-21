import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { capture } from "../src/board/capture.ts";
import { spawnEngine } from "./support/engine-process.ts";

const box = { x: 0, y: 0, width: 100, height: 60, type: "rectangle", id: "box", angle: 0 };
const text = { ...box, type: "text", text: "Label", id: "text" };
test("capture checks scoped text and references without flagging layered artwork", async () => {
  const rows = [
    box,
    { ...box, id: "panel", x: 20 },
    text,
    { ...text, id: "t2", x: 50 },
    { ...text, id: "t3", x: 150 },
    { ...box, id: "photo", type: "image" },
    { ...text, id: "label", containerId: "box", y: 90 },
    { ...box, id: "child", frameId: "gone", startBinding: { elementId: "missing" } },
  ];
  const r = await capture(rows, {}, (e) => e);
  expect(r.findings.map((f) => f.code).sort()).toEqual([
    "label_overflow",
    "missing_binding",
    "missing_frame",
    "missing_image",
    "text_overlap",
  ]);
  expect((await capture(rows, { elementIds: ["box"] }, (e) => e)).count).toBe(2);
  expect(
    (await capture(rows, { region: { x: 160, y: 0, width: 30, height: 50 } }, (e) => e)).findings.map((f) => f.code),
  ).toEqual(["crop_text"]);
  expect(
    (
      await capture(
        [box, { ...box, id: "f", type: "frame" }, { ...box, id: "c", frameId: "f", x: 30 }],
        { frameId: "f" },
        (e) => e,
      )
    ).findings[0]?.code,
  ).toBe("frame_clip");
});

test("capture CLI validates and exports a single revision without a viewer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-"));
  const engine = await spawnEngine(dir);
  const run = async (args: string[], code = 0) => {
    const p = Bun.spawn([process.execPath, "cli/board.ts", ...args, "--target", `${engine.base}/b/check`, "--json"], {
      stdout: "pipe",
      stderr: "inherit",
    });
    const out = await new Response(p.stdout).text();
    expect(await p.exited, out).toBe(code);
    return JSON.parse(out);
  };
  try {
    const { epoch } = await run(["create"]);
    expect(await run(["capture"])).toMatchObject({ count: 0, status: "empty", rev: 0 });
    const png = join(dir, "region.png"),
      svg = join(dir, "box.svg");
    for (const args of [
      ["--ids", "box, "],
      ["--ids", "box", "--region", "1,2,3,4"],
      ["--region", "1,2,3,0"],
      ["--out", svg, "--scale", "2"],
      ["--typo"],
    ])
      expect((await run(["capture", ...args], 2)).code).toBe("usage");
    await run([
      "add",
      JSON.stringify([
        { ...box, label: { text: "Test" }, groupIds: ["g"] },
        { ...box, id: "other", x: 400 },
      ]),
      "--if-epoch",
      epoch,
      "--if-rev",
      "0",
    ]);
    expect(await run(["capture", "--group", "g", "--out", svg])).toMatchObject({ count: 2, rev: 1, file: svg });
    expect(await Bun.file(svg).text()).toContain("Test");
    expect(await run(["capture", "--ids", "box", "--strict"])).toMatchObject({
      count: 2,
      status: "clear",
      totalFindings: 0,
    });
    expect(await run(["capture", "--region", "-10,-10,140,90", "--scale", "2", "--out", png])).toMatchObject({
      count: 2,
      width: 280,
      height: 180,
      rev: 1,
    });
    const bytes = await Bun.file(png).bytes();
    expect(bytes[0]).toBe(137);
    expect((await run(["capture", "--region", "5000,5000,30,30", "--out", png], 1)).status).toBe("empty");
    expect(await Bun.file(png).bytes()).toEqual(bytes);
    expect((await run(["capture", "--ids", "box,missing"], 1)).message).toContain("missing");
    expect((await run(["capture", "--frame-id", "box"], 1)).message).toContain("frame");
    expect((await run(["capture", "--region", "45,0,10,60", "--strict"], 1)).status).toBe("review");
    expect((await run(["status"])).rev).toBe(1);
    await run([
      "add",
      JSON.stringify([
        { ...box, type: "frame", id: "frame", x: 1000 },
        { ...box, id: "member", x: 1010, width: 30, height: 20, frameId: "frame" },
      ]),
      "--if-epoch",
      epoch,
      "--if-rev",
      "1",
    ]);
    expect(await run(["capture", "--frame-id", "frame", "--out", png])).toMatchObject({
      count: 2,
      width: 100,
      height: 60,
      rev: 2,
    });
    const crowded = Array.from({ length: 12 }, (_, i) => ({
      ...text,
      id: "label" + i,
      groupIds: ["inner", "outer"],
      x: 1500,
    }));
    await run(["add", JSON.stringify(crowded), "--if-epoch", epoch, "--if-rev", "2"]);
    const brief = await run(["capture", "--group", "outer", "--strict"], 1);
    expect(brief.totalFindings).toBe(11);
    expect(brief.findings).toHaveLength(8);
    expect(brief.help[0]).toContain("--group outer --full");
    expect((await run(["capture", "--group", "outer", "--full"])).findings).toHaveLength(11);
    for (const bad of [
      { unknown: true },
      { region: { x: 0, y: 0, width: 10, height: 10 }, groupId: "g" },
      { elementIds: [] },
      null,
    ]) {
      const response = await fetch(`${engine.base}/v2/boards/check/capture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bad),
      });
      expect(response.status).toBe(400);
    }
  } finally {
    await engine.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
