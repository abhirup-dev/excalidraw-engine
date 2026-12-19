// `excalidraw doctor`: is this host's board engine installed, supervised, unique, the expected version, and the
// owner of its port? `diagnose` is pure (tested with faked inputs); `gather` reads the real machine.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { lockPath, readLock } from "../sidecar/lock.ts";
import { BUILD } from "../version.ts";
import { SERVICE, unitPath } from "./service.ts";

export interface DoctorInputs {
  readonly platform: NodeJS.Platform;
  readonly port: number;
  readonly cli: { readonly version: string; readonly git: string };
  readonly unitInstalled: boolean;
  /** systemctl --user is-active / is-enabled, or launchctl state; null when the supervisor can't be asked. */
  readonly service: { readonly active: string; readonly enabled: string } | null;
  /** pids of processes running the engine entry (src/sidecar/main.ts or `daemon run`). */
  readonly enginePids: readonly number[];
  /** The lock file owner, if any. */
  readonly lock: { readonly pid: number; readonly alive: boolean } | null;
  /** GET /health on 127.0.0.1:<port>, or null if nothing answered. */
  readonly health: {
    readonly importFailures?: { board: string; reason: string }[];
    readonly service?: string;
    readonly version?: string;
    readonly git?: string;
    readonly pid?: number;
  } | null;
  /** Processes listening on the port (from ss/lsof), name and pid. */
  readonly listeners: readonly { readonly pid: number; readonly name: string }[];
  /** The Herdr package's CLI, if installed (informational). */
  readonly herdr: string | null;
}

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  /** Informational lines never fail the run. */
  readonly info?: boolean;
}

const ENGINE = "herdr-draw-sidecar";

export function diagnose(i: DoctorInputs): Check[] {
  const checks: Check[] = [];
  const supervisor = i.platform === "darwin" ? "launchd agent" : "systemd user service";
  checks.push({
    name: "service installed",
    ok: i.unitInstalled,
    detail: i.unitInstalled ? `${supervisor} ${SERVICE}` : `no ${supervisor}; run: excalidraw daemon install`,
  });
  if (i.unitInstalled)
    checks.push({
      name: "service running",
      ok: i.service?.active === "active",
      detail: i.service ? `${i.service.active}, ${i.service.enabled}` : "supervisor not reachable",
    });
  checks.push({
    name: "one engine",
    ok: i.enginePids.length === 1,
    detail: i.enginePids.length ? `engine pids ${i.enginePids.join(", ")}` : "no engine process",
  });
  const healthy = i.health?.service === ENGINE;
  checks.push({
    name: "engine answers",
    ok: healthy,
    detail: healthy
      ? `pid ${i.health?.pid} on 127.0.0.1:${i.port}`
      : i.health
        ? `port ${i.port} answers as "${i.health.service ?? "?"}", not the board engine`
        : `nothing answers on 127.0.0.1:${i.port}`,
  });
  for (const failure of i.health?.importFailures ?? [])
    checks.push({ name: "legacy import", ok: false, detail: failure.board + ": " + failure.reason });
  if (healthy) {
    const sha = (g?: string) => g?.replace(/-dirty$/, "");
    const same = i.health?.version === i.cli.version && sha(i.health?.git) === sha(i.cli.git);
    checks.push({
      name: "versions match",
      ok: same,
      detail: `cli ${i.cli.version} (${i.cli.git}), engine ${i.health?.version} (${i.health?.git})${same ? "" : "; restart the engine: excalidraw daemon restart"}`,
    });
  }
  const owners = [...new Set(i.listeners.map((l) => l.pid))];
  const ownerOk = owners.length === 1 && healthy && owners[0] === i.health?.pid;
  checks.push({
    name: "port owner",
    ok: ownerOk,
    detail: owners.length
      ? `port ${i.port}: ${i.listeners
          .map((l) => `${l.name} pid ${l.pid}`)
          .filter((v, n, a) => a.indexOf(v) === n)
          .join(
            ", ",
          )}${ownerOk ? "" : healthy ? `, but the engine is pid ${i.health?.pid}` : " (not the board engine)"}`
      : `nothing listens on ${i.port}`,
  });
  if (i.lock)
    checks.push({
      name: "lock",
      ok: i.lock.alive && (!healthy || i.lock.pid === i.health?.pid),
      detail: `lock held by pid ${i.lock.pid}${i.lock.alive ? "" : " (dead; the next start takes it over)"}`,
    });
  checks.push({ name: "herdr package", ok: true, info: true, detail: i.herdr ?? "not installed" });
  return checks;
}

const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : r.stdout?.trim() || null;
};

function enginePids(): number[] {
  if (process.platform !== "linux") {
    const out = run("pgrep", ["-f", "src/sidecar/main.ts|excalidraw.ts daemon run"]);
    return (out ?? "")
      .split("\n")
      .filter(Boolean)
      .map(Number)
      .filter((p) => p !== process.pid);
  }
  const pids: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      const cmd = readFileSync(join("/proc", d, "cmdline"), "utf8").split("\0");
      if (
        cmd.some((a) => a.endsWith("src/sidecar/main.ts")) ||
        (cmd.some((a) => a.endsWith("excalidraw.ts")) && cmd.includes("daemon") && cmd.includes("run"))
      )
        pids.push(Number(d));
    } catch {
      // process gone
    }
  }
  return pids;
}

function listeners(port: number): { pid: number; name: string }[] {
  const out =
    process.platform === "linux"
      ? run("ss", ["-ltnpH", `sport = :${port}`])
      : run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
  if (!out) return [];
  if (process.platform === "linux")
    return [...out.matchAll(/\("([^"]+)",pid=(\d+)/g)].map((m) => ({ name: m[1] as string, pid: Number(m[2]) }));
  const found: { pid: number; name: string }[] = [];
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("c")) found.push({ pid, name: line.slice(1) });
  }
  return found;
}

export async function gather(): Promise<DoctorInputs> {
  const config = loadConfig();
  const platform = process.platform;
  const unitInstalled = existsSync(unitPath(platform));
  let service: DoctorInputs["service"] = null;
  if (unitInstalled && platform !== "darwin") {
    const active = run("systemctl", ["--user", "is-active", SERVICE]);
    const enabled = run("systemctl", ["--user", "is-enabled", SERVICE]);
    if (active !== null) service = { active, enabled: enabled ?? "unknown" };
  } else if (unitInstalled) {
    const out = run("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/dev.abhirup.agent-boards`]);
    service = { active: out && /state = running/.test(out) ? "active" : "inactive", enabled: "loaded" };
  }
  let lock: DoctorInputs["lock"] = null;
  const held = readLock(lockPath(config.storeDir));
  if (held) lock = { pid: held.owner.pid, alive: held.live };
  const health = await fetch(`http://127.0.0.1:${config.port}/health`, { signal: AbortSignal.timeout(2000) })
    .then((r) => (r.ok ? (r.json() as Promise<NonNullable<DoctorInputs["health"]>>) : { service: `HTTP ${r.status}` }))
    .catch(() => null);
  const herdrBin = Bun.which("herdr-draw");
  return {
    platform,
    port: config.port,
    cli: { version: BUILD.version, git: BUILD.git },
    unitInstalled,
    service,
    enginePids: enginePids(),
    lock,
    health,
    listeners: listeners(config.port),
    herdr: herdrBin ? `herdr-draw at ${herdrBin}` : null,
  };
}

export function report(checks: readonly Check[]): { text: string; ok: boolean } {
  const ok = checks.every((c) => c.ok || c.info);
  const text = checks.map((c) => `${c.info ? "info" : c.ok ? " ok " : "FAIL"}  ${c.name}: ${c.detail}`).join("\n");
  return { text: `${text}\n${ok ? "All checks passed." : "Some checks failed."}`, ok };
}
