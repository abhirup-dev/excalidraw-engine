import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, LockHeld, lockPath } from "../src/sidecar/lock.ts";

const root = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "engine-lock-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  if (port === 3077) throw new Error("Refusing live port 3077");
  return port;
}

function engine(state: string, port: number) {
  return Bun.spawn([process.execPath, "cli/excalidraw.ts", "daemon", "run"], {
    cwd: root,
    env: {
      ...process.env,
      CANVAS_SIDECAR_PORT: String(port),
      HERDR_DRAW_BOARDS: join(state, "boards"),
      AGENT_BOARDS_STORE_DIR: join(state, "store"),
      HERDR_DRAW_LOGS: join(state, "logs"),
      HERDR_APP_HOME: join(state, "home"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function healthy(port: number): Promise<{ pid: number; version: string }> {
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/health`).catch(() => null);
    if (r?.ok) return (await r.json()) as { pid: number; version: string };
    await Bun.sleep(50);
  }
  throw new Error("engine did not start");
}

const deadPid = async () => {
  const p = Bun.spawn(["true"]);
  await p.exited;
  return p.pid;
};

test("acquireLock refuses a live owner, takes over a dead one, releases only its own lock", async () => {
  const path = lockPath(join(scratch, "unit"));
  const release = acquireLock(path, 1234);
  expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(process.pid);
  // A live owner that isn't us: pretend our parent holds it.
  writeFileSync(path, JSON.stringify({ pid: process.ppid, port: 1, version: "x", git: "y", startedAt: "z" }));
  expect(() => acquireLock(path, 1234)).toThrow(LockHeld);
  release(); // not ours any more: left alone
  expect(existsSync(path)).toBe(true);
  writeFileSync(path, JSON.stringify({ pid: await deadPid(), port: 1, version: "x", git: "y", startedAt: "z" }));
  const again = acquireLock(path, 1234);
  expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(process.pid);
  again();
  expect(existsSync(path)).toBe(false);
});

test("a second engine on the same state dir exits non-zero within 2 s, naming the running pid and version", async () => {
  const state = join(scratch, "second");
  const first = engine(state, freePort());
  try {
    const lock = lockPath(join(state, "boards"));
    for (let i = 0; i < 100 && !existsSync(lock); i++) await Bun.sleep(50);
    const owner = JSON.parse(readFileSync(lock, "utf8")) as { pid: number; port: number; version: string };
    const info = await healthy(owner.port);
    expect(info.pid).toBe(first.pid);
    const t = performance.now();
    const second = engine(state, freePort());
    const code = await second.exited;
    const elapsed = performance.now() - t;
    const err = await new Response(second.stderr).text();
    expect(code).not.toBe(0);
    expect(elapsed).toBeLessThan(2000);
    expect(err).toContain(`pid ${first.pid}`);
    expect(err).toContain(`version ${info.version}`);
  } finally {
    first.kill();
    await first.exited;
  }
  expect(existsSync(lockPath(join(state, "boards")))).toBe(false);
});

test("a stale lock left by a dead engine is taken over", async () => {
  const state = join(scratch, "stale");
  const lock = lockPath(join(state, "boards"));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(state, "boards"), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: await deadPid(), port: 1, version: "old", git: "old", startedAt: "" }));
  const port = freePort();
  const child = engine(state, port);
  try {
    expect((await healthy(port)).pid).toBe(child.pid);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(child.pid);
  } finally {
    child.kill();
    await child.exited;
  }
});
