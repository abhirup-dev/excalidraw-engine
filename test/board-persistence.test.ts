import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnEngine } from "./support/engine-process.ts";

test("V2 edits, named snapshots and guarded clears survive process restarts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "board-restart-"));
  const start = () => spawnEngine(root, { env: { AGENT_BOARDS_EXPORT_DIR: path.join(root, "export") } });
  let service = await start();
  const call = async (action: string, body?: object) => {
    const response = await fetch(
      service.base + "/v2/boards/session" + action,
      body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {},
    );
    expect(response.ok).toBe(true);
    return (await response.json()) as { epoch: string; rev: number; elements: { id: string }[] };
  };
  try {
    await call("", {});
    await call("/append", {
      id: "seed",
      elements: [{ id: "box", type: "rectangle", x: 0, y: 0, width: 100, height: 80, label: { text: "Hello" } }],
    });
    await call("/snapshot", { id: "save", name: "checkpoint" });
    const before = await call("/snapshot");
    expect(before.elements.map((e) => e.id)).toEqual(["box", "box-label"]);
    await service.stop();
    expect(fs.existsSync(path.join(root, "store/boards.db"))).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(root, "export/session.excalidraw"), "utf8"));
    expect(saved.elements).toMatchObject([{ id: "box" }, { id: "box-label", text: "Hello" }]);
    service = await start();
    expect(await call("/snapshot")).toEqual(before);
    expect(JSON.stringify(await call("/snapshots"))).toContain("checkpoint");
    await call("/clear", { id: "clear", ifEpoch: before.epoch, ifRev: before.rev });
    await service.stop();
    service = await start();
    expect((await call("/snapshot")).elements).toEqual([]);
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20000);
