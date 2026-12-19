// Seeded independent boards. Batch crashes so every run crosses a real SIGKILL without starting 1,000 daemons.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, type Recovery } from "../client/session.ts";
import { backup, restore } from "../src/backup.ts";
import { loadConfig } from "../src/config.ts";
import type { CanonicalElement } from "../src/protocol/index.ts";
import { engineEnv, spawnEngine } from "./support/engine-process.ts";
import { rect, until } from "./support/v2-engine.ts";

const runs = Number(process.argv[2] ?? 1000);
assert.ok(Number.isSafeInteger(runs) && runs > 0);
const root = mkdtempSync(join(tmpdir(), "boards-chaos-"));
mkdirSync(join(root, "boards"));
const paths = loadConfig(engineEnv(root));
let engine = await spawnEngine(root);
const url = engine.socket + "v2";
let crashes = 0,
  acked = 0;
const clients = new Set<Session>();
function connect(board: string, id: string, firstAck?: () => void) {
  const seen = new Map<string, number>();
  const track = (items: readonly CanonicalElement[]) => {
    for (const e of items) seen.set(e.id, e.x);
  };
  const recovery: Recovery[] = [];
  const errors: string[] = [];
  const acks = new Set<string>();
  const session = new Session({
    create: true,
    url,
    board,
    client: { id, kind: "web" },
    backoff: { initialMs: 25, maxMs: 200 },
    onSnapshot: (s) => {
      seen.clear();
      track(s.elements);
    },
    onDelta: (d) => track(d.elements),
    onAck: (a) => {
      acks.add(a.id);
      if (acks.size === 1) firstAck?.();
      track(a.elements);
    },
    onNack: (n) => errors.push(n.message),
    onRecovery: (r) => recovery.push(r),
  });
  clients.add(session);
  session.start();
  return {
    session,
    seen,
    acks,
    errors,
    recovery,
    live: () => until(() => session.status.state === "live", board + " " + id + " live"),
    stop: () => {
      session.stop();
      clients.delete(session);
    },
  };
}
function check(seen: Map<string, number>, expected: Map<string, number>, board: string) {
  assert.deepEqual(seen, expected, board + " diverged");
}
async function trial(seed: number) {
  let state = seed;
  function random(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % n;
  }
  const board = "chaos-" + seed;
  const a = connect(board, "a"),
    b = connect(board, "b");
  await Promise.all([a.live(), b.live()]);
  const expected = new Map<string, number>();
  const count = 5 + random(8),
    cut = 1 + random(count - 2);
  const offline = random(2) ? a : b;
  for (let i = 0; i < count; i++) {
    if (i === cut) offline.session.stop();
    const who = i === cut ? offline : random(10) < 5 ? a : b;
    const id = "r" + i,
      x = random(100000);
    expected.set(id, x);
    who.session.transact([{ op: "create", element: rect(id, x) }]);
    if (random(4) === 0) await Bun.sleep(1);
  }
  offline.session.start();
  await until(() => a.acks.size + b.acks.size === count || a.errors.length + b.errors.length > 0, board + " acks");
  assert.deepEqual([...a.errors, ...b.errors], []);
  acked += count;
  await until(() => a.seen.size === count && b.seen.size === count, board + " convergence");
  for (const c of [a, b]) {
    check(c.seen, expected, board);
    c.stop();
  }
  return { board, expected };
}
try {
  for (let offset = 0; offset < runs; offset += 20) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(20, runs - offset) }, (_, i) => trial(offset + i + 1)),
    );
    // Crash during a separate active stream. Only acknowledgements observed
    // before disconnect are mandatory; a committed but unacknowledged tail is legal.
    const stream = "stream-" + offset;
    const writer = connect(stream, "writer", () => engine.proc.kill("SIGKILL"));
    await writer.live();
    const writes = new Map<string, number>();
    for (let i = 0; i < 100; i++) {
      const id = writer.session.transact([{ op: "create", element: rect("w" + i, i) }]);
      writes.set(id, i);
    }
    await until(() => writer.acks.size > 0, "first stream ack");
    await engine.proc.exited;
    assert.equal(engine.proc.signalCode, "SIGKILL");
    await until(() => writer.session.status.state === "offline", "writer disconnect");
    writer.stop();
    crashes++;
    engine = await spawnEngine(root, { port: engine.port });
    const probe = connect(stream, "probe");
    await probe.live();
    for (const id of writer.acks) {
      const i = writes.get(id);
      assert.ok(i !== undefined);
      assert.equal(probe.seen.get("w" + i), i);
      acked++;
    }
    probe.stop();
    await Promise.all(
      batch.map(async ({ board, expected }) => {
        const reader = connect(board, "reader");
        await reader.live();
        check(reader.seen, expected, board);
        reader.stop();
      }),
    );
    if ((offset + batch.length) % 100 === 0) console.log(offset + batch.length, "verified");
  }
  const c = connect("chaos-1", "restore");
  await c.live();
  const old = c.session.status.epoch;
  const archive = join(root, "backup.tar.gz");
  backup(archive, paths);
  c.session.stop();
  const pending = c.session.transact([{ op: "create", element: rect("orphan") }]);
  await engine.stop();
  await restore(archive, paths);
  engine = await spawnEngine(root, { port: engine.port });
  c.session.start();
  await c.live();
  await until(() => c.recovery[0], "epoch recovery");
  assert.notEqual(c.session.status.epoch, old);
  assert.equal(c.recovery[0]?.txs[0]?.id, pending);
  assert.ok(!c.seen.has("orphan") && !c.session.pending.length);
  console.log({ runs, crashes, acked, lost: 0, restore: "recovered" });
} finally {
  for (const client of clients) client.stop();
  await engine.stop();
  rmSync(root, { recursive: true, force: true });
}
