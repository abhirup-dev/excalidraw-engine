// Run in a fresh Bun process on each revision. Measures server work without browser render or network latency.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heapStats } from "bun:jsc";
import { prepareElements } from "../../src/board/editor-scene.ts";
import { BlobStore } from "../../src/core/blobs.ts";
import { openDatabase } from "../../src/core/schema.ts";
import { SqliteStore } from "../../src/core/store.ts";
import { agentApi } from "../../src/sidecar/agent-api.ts";
import { Registry, type V2Sub } from "../../src/sidecar/boards.ts";
import { seedBoard } from "../support/engine-process.ts";
import { rect, startEngine } from "../support/v2-engine.ts";

const root = mkdtempSync(join(tmpdir(), "board-drafts-"));
const db = openDatabase(join(root, "boards.db"));
const store = new SqliteStore(db);
const blobs = new BlobStore(db, join(root, "blobs"));
let gate: { started: () => void; hold: Promise<void> } | undefined;
const registry = new Registry(
  async (raw) => {
    if (gate) {
      const current = gate;
      gate = undefined;
      current.started();
      await current.hold;
    }
    return prepareElements(raw);
  },
  undefined,
  { store, blobs },
);
const engine = startEngine(registry);
const board = "large";
const editor: V2Sub = { client: { id: "editor", kind: "web" }, actor: { kind: "human" }, send: () => {} };
const memory = async () => {
  await Bun.sleep(20);
  Bun.gc(true);
  return { heapBytes: heapStats().heapSize, rssBytes: process.memoryUsage.rss(), active: registry.status().length };
};
async function web(i: number, expectedRev?: number) {
  const t = performance.now();
  const result = await registry.v2Transact(editor, {
    type: "tx",
    board,
    id: `web-${i}`,
    ops: [{ op: "set", id: "probe", fields: { x: i } }],
  });
  assert.equal(result.type, "ack");
  if (expectedRev !== undefined) assert.equal(result.rev, expectedRev, "web edit must follow every queued agent edit");
  return performance.now() - t;
}
async function agent(i: number, n: number) {
  const t = performance.now();
  const response = await agentApi(
    registry,
    new Request(`${engine.origin}/v2/boards/large/update`, {
      method: "POST",
      headers: { "x-client-id": `agent-${n}`, "content-type": "application/json" },
      body: JSON.stringify({ id: `edit-${i}-${n}`, target: "probe", fields: { y: 100 * i + n } }),
    }),
    board,
    "update",
  );
  assert.ok(response?.ok, await response?.text());
  return performance.now() - t;
}
function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return {
    samples: values.length,
    medianMs: sorted[Math.floor(sorted.length / 2)],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}
try {
  await seedBoard(engine.origin, board, "experiments/t3-embed/live/OSI-network-lab.excalidraw");
  await registry.v2Subscribe(editor, board);
  const seed = await registry.v2Transact(editor, {
    type: "tx",
    board,
    id: "seed",
    ops: [{ op: "create", element: rect("probe") }],
  });
  assert.equal(seed.type, "ack", JSON.stringify(seed));
  const webMs: number[] = [],
    agentMs: number[] = [],
    busyMs: number[] = [];
  for (let i = 1; i <= 22; i++) {
    const w = await web(i);
    const a = await agent(i, 0);
    if (i > 2) {
      webMs.push(w);
      agentMs.push(a);
    }
  }
  let burst10Ms = 0;
  for (let i = 23; i <= 43; i++) {
    // Hold the first conversion so HTTP body parsing cannot let the editor jump the queue.
    const count = i === 43 ? 10 : 6;
    const row = store.board(board);
    assert.ok(row);
    const expectedRev = row.rev + count + 1;
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    gate = { started: started.resolve, hold: release.promise };
    const edits = Array.from({ length: count }, (_, n) => agent(i, n));
    try {
      await Promise.race([started.promise, ...edits]);
      await Bun.sleep(0);
    } finally {
      release.resolve();
    }
    const [latency] = await Promise.all([web(i, expectedRev), ...edits]);
    if (count === 6) busyMs.push(latency);
    else burst10Ms = latency;
    assert.equal(store.element(board, "probe")?.element.x, i);
  }
  const active = await memory();
  registry.v2Unsubscribe(editor, board);
  const idle = await memory();
  console.log(
    JSON.stringify(
      { active, idle, web: stats(webMs), agent: stats(agentMs), webAfterSix: stats(busyMs), burst10Ms },
      null,
      2,
    ),
  );
} finally {
  engine.stop();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
