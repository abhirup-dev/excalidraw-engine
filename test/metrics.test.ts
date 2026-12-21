import { expect, test } from "bun:test";
import { startEngine, rect } from "./support/v2-engine.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("structured log rotation and journald preserve JSON record boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-log-"));
  try {
    writeFileSync(join(dir, "sidecar.log"), Buffer.alloc(6 << 20));
    const r = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import {logger} from "./src/log/log.mjs";logger("sidecar")({event:"commit",board:"b",session:"s",tx:"t",client:"c",rev:1,duration:2,bytes:20});',
      ],
      { env: { ...process.env, AGENT_BOARDS_LOGS_DIR: dir, JOURNAL_STREAM: "1:2" } },
    );
    const line = readFileSync(join(dir, "sidecar.log"), "utf8");
    expect(JSON.parse(line)).toMatchObject({
      time: expect.any(String),
      level: "info",
      component: "sidecar",
      event: "commit",
      tx: "t",
      duration: 2,
      bytes: 20,
    });
    expect(r.stderr.toString()).toBe(line);
    expect(readFileSync(join(dir, "sidecar.log.1")).length).toBe(6 << 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("operational endpoints count real commits and distinguish full and delta subscriptions", async () => {
  const engine = startEngine();
  try {
    const base = engine.url.replace("ws:", "http:");
    const get = (path: string) => fetch(base + path);
    expect(await (await get("/health")).json()).toMatchObject({ status: "healthy" });
    const row = await engine.boards.lifecycle("metrics", "create");
    const peer = {
      id: "user",
      client: { id: "web", kind: "web", version: "42" },
      actor: { kind: "human" },
      acked: new Map([["metrics", 1]]),
      send() {},
    };
    await engine.boards.v2Subscribe(peer, "metrics");
    const post = (id: string) =>
      fetch(base + "/boards/metrics/tx", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, ifEpoch: row.epoch, ifRev: 0, ops: [{ op: "create", element: rect("r") }] }),
      });
    expect((await post("write")).status).toBe(200);
    expect((await post("write")).status).toBe(200);
    expect((await post("stale")).status).toBe(409);
    await engine.boards.v2Subscribe(peer, "metrics", { epoch: row.epoch!, rev: 0 });
    expect(await (await get("/status")).json()).toMatchObject({
      boards: [{ id: "metrics", rev: 1, sessions: [{ version: "42", role: "owner", kind: "web", lastAck: 1 }] }],
    });
    const response = await get("/metrics");
    expect(response.headers.get("content-type")).toContain("text/plain");
    const text = await response.text();
    for (const result of ["committed", "duplicate", "rejected"])
      expect(text).toContain(`transactions_total{result="${result}"} 1`);
    for (const kind of ["full", "delta"]) expect(text).toContain(`subscriptions_total{kind="${kind}"} 1`);
    for (const key of ["snapshot_bytes_total", "delta_bytes_total", "sessions"])
      expect(text).toMatch(new RegExp(key + " [1-9]"));
    expect(text).not.toContain('board="metrics"');
  } finally {
    engine.stop();
  }
});
