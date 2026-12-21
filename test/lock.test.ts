import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, LockHeld, lockPath } from "../src/sidecar/lock.ts";
import { engineEnv, healthy, spawnEngine } from "./support/engine-process.ts";

const root = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "engine-lock-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An engine through the daemon entry point on `state` (port 0; its own logs, store and config under it). */
const engine = (state: string) =>
  spawnEngine(state, {
    argv: ["cli/board.ts", "daemon", "run"],
    env: { AGENT_BOARDS_BOARDS_DIR: join(state, "boards") },
  });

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
  const first = (await engine(state)).proc;
  try {
    const lock = lockPath(join(state, "store"));
    for (let i = 0; i < 100 && !existsSync(lock); i++) await Bun.sleep(50);
    const owner = JSON.parse(readFileSync(lock, "utf8")) as { pid: number; port: number; version: string };
    const info = await healthy(owner.port);
    expect(info.pid).toBe(first.pid);
    const t = performance.now();
    // Spawned directly: it must fail before it ever logs a bound port.
    const second = Bun.spawn([process.execPath, "cli/board.ts", "daemon", "run"], {
      cwd: root,
      env: engineEnv(state, { AGENT_BOARDS_LOGS_DIR: join(state, "logs-second") }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await second.exited;
    const elapsed = performance.now() - t;
    const err = await new Response(second.stdout).text();
    expect(code).not.toBe(0);
    expect(elapsed).toBeLessThan(2000);
    expect(err).toContain(`pid ${first.pid}`);
    expect(err).toContain(`version ${info.version}`);
  } finally {
    first.kill();
    await first.exited;
  }
  expect(existsSync(lockPath(join(state, "store")))).toBe(false);
});

test("a stale lock left by a dead engine is taken over", async () => {
  const state = join(scratch, "stale");
  const lock = lockPath(join(state, "store"));
  mkdirSync(join(state, "store"), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: await deadPid(), port: 1, version: "old", git: "old", startedAt: "" }));
  const started = await engine(state);
  const child = started.proc;
  try {
    expect((await healthy(started.port)).pid).toBe(child.pid);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(child.pid);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("an engine started on port 0 records the port it bound in its lock", async () => {
  const state = join(scratch, "port0");
  const started = await engine(state);
  try {
    const owner = JSON.parse(readFileSync(lockPath(join(state, "store")), "utf8")) as { pid: number; port: number };
    expect(owner).toMatchObject({ pid: started.proc.pid, port: started.port });
    expect((await healthy(owner.port)).pid).toBe(started.proc.pid);
  } finally {
    await started.stop();
  }
});

// eng-2xt.3.22: the lock guards the store, whatever the boards dir; a reused pid does not keep a stale lock alive.
test("two engines with different boards dirs but the same store dir: the second refuses", async () => {
  const a = join(scratch, "same-store-a");
  const store = join(a, "store");
  const first = await spawnEngine(a, { env: { AGENT_BOARDS_BOARDS_DIR: join(a, "boards-a") } });
  try {
    const b = join(scratch, "same-store-b");
    const second = Bun.spawn([process.execPath, "src/sidecar/main.ts"], {
      cwd: root,
      env: engineEnv(b, { AGENT_BOARDS_STORE_DIR: store, AGENT_BOARDS_BOARDS_DIR: join(b, "boards-b") }),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await second.exited).not.toBe(0);
    expect(await new Response(second.stderr).text()).toContain(`pid ${first.proc.pid}`);
  } finally {
    await first.stop();
  }
});

test("a lock whose pid is alive but started at another time (pid reuse) is stale and taken over", () => {
  const path = lockPath(join(scratch, "reused"));
  mkdirSync(join(scratch, "reused"), { recursive: true });
  // Our parent is alive, but this lock claims it started years ago: another process that had the same pid.
  writeFileSync(
    path,
    JSON.stringify({ pid: process.ppid, port: 1, version: "x", git: "y", startedAt: "2020-01-01T00:00:00Z" }),
  );
  const release = acquireLock(path, 1234);
  expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(process.pid);
  release();
});

test("stale-owner check cannot unlink a competing winner at the liveness barrier", async () => {
  const path = lockPath(join(scratch, "contenders"));
  mkdirSync(join(scratch, "contenders"), { recursive: true });
  const dead = await deadPid();
  writeFileSync(path, JSON.stringify({ pid: dead, port: 1, startedAt: "" }));
  const kill = process.kill;
  const releases: (() => void)[] = [];
  let raced = false;
  // Pause the first contender after reading the stale PID. Run the second to
  // completion at precisely the point that used to precede an unsafe unlink.
  process.kill = ((pid, signal) => {
    if (pid === dead && signal === 0 && !raced) {
      raced = true;
      try {
        releases.push(acquireLock(path, 2222));
      } catch (error) {
        if (!(error instanceof LockHeld)) throw error;
      }
    }
    return kill(pid, signal);
  }) as typeof process.kill;
  try {
    releases.push(acquireLock(path, 1111));
    expect(raced).toBe(true);
    expect(releases).toHaveLength(1);
    expect(() => acquireLock(path, 3333)).toThrow(LockHeld);
    expect(JSON.parse(readFileSync(path, "utf8")).port).toBe(1111);
  } finally {
    process.kill = kill;
    for (const release of releases) release();
  }
  const restart = acquireLock(path, 4444);
  restart();
  expect(existsSync(path)).toBe(false);
});
