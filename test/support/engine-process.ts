// The one way tests spawn an engine process (eng-2xt.3.26): everything it reads or writes lives under the test's
// own root, it listens on loopback only, it reads no user config file and reaches no real Herdr, and it binds port 0
// and reports the port it got (no probe-then-reuse races). test/preload.ts makes the test process itself hermetic
// the same way, so an engine started any other way still cannot touch the user's state.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

/**
 * The environment for an engine rooted at `root`: state, store, logs, links DB, legacy boards, config and Herdr
 * home all under it; listen 127.0.0.1; a stub `hc` first on PATH. `extra` overrides any of it.
 */
export function engineEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "hc"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AGENT_BOARDS_")) env[k] = v;
  return {
    ...env,
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    AGENT_BOARDS_CONFIG: join(root, "config.toml"),
    AGENT_BOARDS_STATE_DIR: join(root, "state"),
    AGENT_BOARDS_STORE_DIR: join(root, "store"),
    AGENT_BOARDS_LINKS_DB: join(root, "links.sqlite"),
    AGENT_BOARDS_LISTEN: "127.0.0.1",
    AGENT_BOARDS_LOGS_DIR: join(root, "logs"),
    AGENT_BOARDS_BOARDS_DIR: join(root, "boards"),
    HERDR_APP_HOME: join(root, "herdr"),
    AGENT_BOARDS_ALLOWED_ORIGINS: "",
    AGENT_BOARDS_PORT: "0",
    ...extra,
  };
}

export interface EngineProcess {
  readonly proc: ReturnType<typeof Bun.spawn>;
  /** The port the engine bound (from its startup log line). */
  readonly port: number;
  readonly base: string;
  readonly socket: string;
  /** Stops it (SIGTERM) and resolves with its exit code. */
  stop(): Promise<number>;
}

export interface SpawnOptions {
  /** What to run with bun, relative to the repo root. Default: the engine's main. */
  readonly argv?: readonly string[];
  /** Overrides on top of engineEnv(root). */
  readonly env?: Record<string, string>;
  /** A fixed port, e.g. to restart on the port an earlier run of the same test got. Default 0. */
  readonly port?: number;
  readonly stdout?: "ignore" | "pipe" | "inherit";
  readonly stderr?: "ignore" | "pipe" | "inherit";
  readonly timeoutMs?: number;
}

/** Spawns an engine rooted at `root` and resolves once its startup log line names the port it bound. */
export async function spawnEngine(root: string, opts: SpawnOptions = {}): Promise<EngineProcess> {
  const env = engineEnv(root, { ...(opts.port ? { AGENT_BOARDS_PORT: String(opts.port) } : {}), ...opts.env });
  const proc = Bun.spawn([process.execPath, ...(opts.argv ?? ["src/sidecar/main.ts"])], {
    cwd: ROOT,
    env,
    stdout: opts.stdout ?? "ignore",
    stderr: opts.stderr ?? "inherit",
  });
  const stop = async () => {
    proc.kill("SIGTERM");
    return proc.exited;
  };
  const log = join(env.AGENT_BOARDS_LOGS_DIR as string, "sidecar.log");
  const line = new RegExp(`pid ${proc.pid} on http://127\\.0\\.0\\.1:(\\d+)`);
  const deadline = performance.now() + (opts.timeoutMs ?? 15_000);
  for (;;) {
    let text = "";
    try {
      text = readFileSync(log, "utf8");
    } catch {}
    const port = Number(line.exec(text)?.[1]);
    if (port) return { proc, port, base: `http://127.0.0.1:${port}`, socket: `ws://127.0.0.1:${port}/`, stop };
    if (proc.exitCode !== null || performance.now() > deadline) {
      await stop();
      throw new Error(`engine did not start (exit ${proc.exitCode}); log:\n${text}`);
    }
    await Bun.sleep(25);
  }
}

/** Waits for /v2/health on `port` to answer, returning it. */
export async function healthy(port: number, ms = 5_000): Promise<{ pid: number; version: string }> {
  const deadline = performance.now() + ms;
  for (;;) {
    const r = await fetch(`http://127.0.0.1:${port}/v2/health`).catch(() => null);
    if (r?.ok) return (await r.json()) as { pid: number; version: string };
    if (performance.now() > deadline) throw new Error(`no /v2/health on ${port}`);
    await Bun.sleep(25);
  }
}

/** Seed a disposable engine through the public API before opening any editor. */
export async function seedBoard(base: string, id: string, path: string) {
  const url = base + "/v2/boards/" + encodeURIComponent(id);
  const create = await fetch(url, { method: "POST" });
  if (create.status !== 201) throw Error(await create.text());
  const { epoch, rev } = (await (await fetch(url + "/status")).json()) as { epoch: string; rev: number };
  const scene = await Bun.file(path).json();
  const result = await fetch(url + "/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "fixture",
      ifEpoch: epoch,
      ifRev: rev,
      elements: scene.elements,
      files: scene.files,
      blocks: scene.herdrDraw?.blocks,
    }),
  });
  if (!result.ok) throw Error(await result.text());
  await result.body?.cancel();
}
