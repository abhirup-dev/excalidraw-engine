import { Database } from "bun:sqlite";
import { statfsSync } from "node:fs";
import { boardOrigin, tailnet } from "../sidecar/tailnet.ts";
import { SCHEMA_VERSION } from "../core/schema.ts";
import { PROTOCOL_VERSION } from "../protocol/v2.ts";
// `excalidraw doctor`: is this host's board engine installed, supervised, unique, the expected version, and the
// owner of its port? `diagnose` is pure (tested with faked inputs); `gather` reads the real machine.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeConfig } from "../config.ts";
import { lockPath, readLock } from "../sidecar/lock.ts";
import { BUILD } from "../version.ts";
import { SERVICE, unitPath } from "./service.ts";

export interface DoctorInputs {
  readonly publicListener?: { origin: string; instance: string | null };
  readonly storage?: {
    integrity: string;
    free: number;
    clients: { id: string; kind: string; version: string; lastSeen?: number }[];
  };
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
  /** GET /v2/health on 127.0.0.1:<port>, or null if nothing answered. */
  readonly health: {
    readonly instance?: string;
    readonly startedAt?: string;
    readonly protocol?: { min: number; max: number };
    readonly schema?: number;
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
  if (i.publicListener) {
    const { origin, instance } = i.publicListener;
    const ok = !!instance && instance === i.health?.instance;
    checks.push({
      name: "shared listener",
      ok,
      detail:
        origin + (ok ? " reaches the local instance" : instance ? " answers as another instance" : " is unreachable"),
    });
  }
  if (i.storage) {
    const { integrity, free, clients } = i.storage;
    checks.push({ name: "database integrity", ok: integrity === "ok", detail: integrity });
    checks.push({ name: "disk space", ok: free > 0, detail: Math.floor(free / 1048576) + " MiB available" });
    const protocol = i.health?.protocol;
    checks.push({
      name: "protocol and schema",
      ok:
        !!protocol &&
        protocol.min <= PROTOCOL_VERSION &&
        protocol.max >= PROTOCOL_VERSION &&
        i.health?.schema === SCHEMA_VERSION,
      detail: "protocol " + (protocol?.max ?? "unknown") + ", schema " + (i.health?.schema ?? "unknown"),
    });
    // The registration table outlives the service. Report previous runs separately from this build.
    const started = Date.parse(i.health?.startedAt ?? "");
    for (const c of clients) {
      if (c.lastSeen !== undefined && c.lastSeen < started) {
        checks.push({
          name: "historical client version",
          ok: true,
          info: true,
          detail:
            c.kind +
            " " +
            c.id +
            ": " +
            (c.version || "unreported") +
            " (last seen " +
            new Date(c.lastSeen).toISOString() +
            ")",
        });
        continue;
      }
      checks.push({
        name: "client version",
        ok: c.version === i.health?.version,
        info: !c.version,
        detail: c.kind + " " + c.id + ": " + (c.version || "unreported"),
      });
    }
  }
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

export function inspectStorage(dir: string): NonNullable<DoctorInputs["storage"]> {
  const storage: NonNullable<DoctorInputs["storage"]> = { integrity: "unknown", free: 0, clients: [] };
  try {
    const disk = statfsSync(dir);
    storage.free = disk.bavail * disk.bsize;
    const db = new Database(join(dir, "boards.db"), { readonly: true });
    try {
      storage.integrity = (db.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
      storage.clients = db
        .query("SELECT id,kind,version,last_seen AS lastSeen FROM clients ORDER BY last_seen DESC")
        .all() as typeof storage.clients;
    } finally {
      db.close();
    }
  } catch (e) {
    storage.integrity = String(e);
  }
  return storage;
}

export async function gather(config = runtimeConfig()): Promise<DoctorInputs> {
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
  const health = await fetch(`http://127.0.0.1:${config.port}/v2/health`, {
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  })
    .then((r) => (r.ok ? (r.json() as Promise<NonNullable<DoctorInputs["health"]>>) : { service: `HTTP ${r.status}` }))
    .catch(() => null);
  const net = config.listen.includes("tailscale") ? tailnet() : null;
  const origin = boardOrigin(config.port, config.publicOrigin, net);
  const shared = config.publicOrigin || config.listen.includes("tailscale");
  const instance =
    shared && (net || config.publicOrigin)
      ? await fetch(origin + "/v2/health", { redirect: "error", signal: AbortSignal.timeout(2500) })
          .then(async (r) => (r.ok ? (((await r.json()) as { instance?: string }).instance ?? null) : null))
          .catch(() => null)
      : null;
  const herdrBin = Bun.which("herdr-draw");
  return {
    platform,
    storage: inspectStorage(config.storeDir),
    ...(shared ? { publicListener: { origin: net || config.publicOrigin ? origin : "Tailscale", instance } } : {}),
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
