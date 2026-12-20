// Supervisor units for the board engine: a systemd user service on Linux, a launchd agent on macOS. Clients never
// spawn the engine; they ask the supervisor (`excalidraw daemon start`) and fail with the install command otherwise.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { serviceEnvironment } from "../config.ts";

export const SERVICE = "agent-boards";
export const LAUNCHD_LABEL = "dev.abhirup.agent-boards";

export interface UnitSpec {
  /** Absolute path of the Bun binary the service runs (a pinned install, never a working-tree shim). */
  readonly bun: string;
  /** Absolute path of the repo (or install dir) holding src/sidecar/main.ts. */
  readonly root: string;
  /** Extra environment for the engine, e.g. CANVAS_SIDECAR_PORT. */
  readonly env?: Readonly<Record<string, string>>;
}

const entry = (spec: UnitSpec) => join(spec.root, "src/sidecar/main.ts");

function assertAbsolute(spec: UnitSpec) {
  for (const p of [spec.bun, spec.root])
    if (!p.startsWith("/")) throw new Error(`Service paths must be absolute: ${p}`);
}

export function systemdUnit(spec: UnitSpec): string {
  assertAbsolute(spec);
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `Environment=${k}=${v}`);
  return `[Unit]
Description=Agent Boards board engine
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${spec.root}
ExecStart=${spec.bun} ${entry(spec)}
${env.length ? `${env.join("\n")}\n` : ""}Restart=on-failure
RestartSec=1
# The lock file in the state dir keeps one engine per host; a killed engine's lock is taken over on restart.
TimeoutStopSec=10

[Install]
WantedBy=default.target
`;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist(spec: UnitSpec, logDir: string): string {
  assertAbsolute(spec);
  // launchd omits Homebrew and the Tailscale app's CLI shim from its default search path.
  const env = Object.entries({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin", ...spec.env })
    .map(([k, v]) => `      <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(spec.bun)}</string>
      <string>${xml(entry(spec))}</string>
    </array>
    <key>WorkingDirectory</key><string>${xml(spec.root)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${env}
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>StandardOutPath</key><string>${xml(join(logDir, "engine.out.log"))}</string>
    <key>StandardErrorPath</key><string>${xml(join(logDir, "engine.err.log"))}</string>
  </dict>
</plist>
`;
}

export function unitPath(platform = process.platform, home = homedir()): string {
  return platform === "darwin"
    ? join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`)
    : join(home, ".config/systemd/user", `${SERVICE}.service`);
}

/** The spec for this checkout: the Bun running now and the repo this file lives in. */
export function currentSpec(env = serviceEnvironment()): UnitSpec {
  const extra: Record<string, string> = {};
  // Settings belong in config.toml; explicit env at install time is carried into the unit.
  for (const k of [
    "AGENT_BOARDS_CONFIG",
    "AGENT_BOARDS_PORT",
    "AGENT_BOARDS_ALLOWED_ORIGINS",
    "AGENT_BOARDS_VIEWER_DIR",
    "AGENT_BOARDS_DEBUG",
    "AGENT_BOARDS_TX_RETENTION_DAYS",
    "AGENT_BOARDS_LINKS_DB",
    "AGENT_BOARDS_RENDER_TIMEOUT_MS",
    "AGENT_BOARDS_RENDER_MAX_DIM",
    "AGENT_BOARDS_LISTEN",
    "AGENT_BOARDS_STATE_DIR",
    "AGENT_BOARDS_BOARDS_DIR",
    "AGENT_BOARDS_STORE_DIR",
    "AGENT_BOARDS_EXPORT_DIR",
    "AGENT_BOARDS_LOGS_DIR",
    "AGENT_BOARDS_PUBLIC_ORIGIN",
  ])
    if (env[k]) extra[k] = env[k] as string;
  return {
    bun: resolve(process.execPath),
    root: env.AGENT_BOARDS_SERVICE_ROOT ?? resolve(import.meta.dir, "../.."),
    env: extra,
  };
}

type Run = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
const run: Run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") };
};

export interface ServiceOps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly run?: Run;
}

/** Writes the unit for this platform and reloads the supervisor. Returns the unit path. */
export function install(spec: UnitSpec, logDir: string, ops: ServiceOps = {}): string {
  const platform = ops.platform ?? process.platform;
  const path = unitPath(platform, ops.home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, platform === "darwin" ? launchdPlist(spec, logDir) : systemdUnit(spec));
  if (platform !== "darwin") (ops.run ?? run)("systemctl", ["--user", "daemon-reload"]);
  return path;
}

export const installed = (ops: ServiceOps = {}): boolean => existsSync(unitPath(ops.platform, ops.home));

/** start | stop | restart | status through the supervisor. */
export function control(action: "start" | "stop" | "restart" | "status", ops: ServiceOps = {}) {
  const platform = ops.platform ?? process.platform;
  const exec = ops.run ?? run;
  if (platform !== "darwin") {
    if (action === "start") return exec("systemctl", ["--user", "enable", "--now", SERVICE]);
    return exec("systemctl", ["--user", action, SERVICE]);
  }
  const uid = process.getuid?.() ?? 0;
  const target = `gui/${uid}/${LAUNCHD_LABEL}`;
  if (action === "start") return exec("launchctl", ["bootstrap", `gui/${uid}`, unitPath(platform, ops.home)]);
  if (action === "stop") return exec("launchctl", ["bootout", target]);
  if (action === "restart") return exec("launchctl", ["kickstart", "-k", target]);
  return exec("launchctl", ["print", target]);
}

export const installHint = [
  "Board engine is not running. If this is your first run, install the " +
    (process.platform === "darwin" ? "launchd agent." : "systemd user service."),
  "excalidraw daemon install",
  "excalidraw daemon start",
].join("\n");

type Identity = { version: string; git: string };
async function probeRelease(port: number): Promise<Identity> {
  const res = await fetch("http://127.0.0.1:" + port + "/v2/health", {
    signal: AbortSignal.timeout(1000),
    redirect: "error",
  });
  if (!res.ok) throw Error("Engine health returned " + res.status);
  return (await res.json()) as Identity;
}

/** Install and load the new unit, then require the selected version and revision on the actual service port. */
export async function activateRelease(
  spec: UnitSpec,
  logs: string,
  wanted: Identity,
  port: number,
  ops: ServiceOps & { probe?: (port: number) => Promise<Identity>; attempts?: number } = {},
) {
  mkdirSync(logs, { recursive: true });
  const previous = installed(ops);
  install(spec, logs, ops);
  await reloadAndVerify(previous, wanted, port, ops);
}

type ActivationOps = ServiceOps & { probe?: (port: number) => Promise<Identity>; attempts?: number };

async function reloadAndVerify(previous: boolean, wanted: Identity, port: number, ops: ActivationOps) {
  const mac = (ops.platform ?? process.platform) === "darwin";
  const requireSuccess = (r: ReturnType<Run>) => {
    if (r.status !== 0) throw Error(r.stderr.trim() || "Service activation failed");
  };
  const unloading = mac && control("status", ops).status === 0;
  if (unloading) requireSuccess(control("stop", ops));
  let start = control("start", ops);
  // launchd can still be unloading the previous service after bootout returns.
  for (const delay of [200, 500, 1000]) {
    if (!unloading || start.status !== 5) break;
    await Bun.sleep(delay);
    start = control("start", ops);
  }
  requireSuccess(start);
  if (!mac && previous) requireSuccess(control("restart", ops));
  const attempts = ops.attempts ?? 50;
  for (let i = 0; i < attempts; i++) {
    if (i) await Bun.sleep(200);
    const actual = await (ops.probe ?? probeRelease)(port).catch(() => null);
    if (actual?.version === wanted.version && actual.git === wanted.git) return;
  }
  throw Error(
    "Service does not report the selected build " +
      wanted.version +
      " (" +
      wanted.git +
      "). Check service logs before retrying.",
  );
}

// Capture the actual unit (including its Bun path and environment) before replacing it.
// The caller must restore the previous selection before restarting a unit pointing at current.
export async function captureService(port: number, ops: ActivationOps = {}) {
  if (!installed(ops)) return;
  const health = await (ops.probe ?? probeRelease)(port).catch(() => null);
  if (!health?.git || !health.version) return;
  return {
    unit: readFileSync(unitPath(ops.platform, ops.home), "utf8"),
    version: health.version,
    git: health.git,
    schema: "schema" in health ? health.schema : undefined,
  };
}

export async function recoverService(saved: Identity & { unit: string }, port: number, ops: ActivationOps = {}) {
  const platform = ops.platform ?? process.platform;
  writeFileSync(unitPath(platform, ops.home), saved.unit);
  if (platform !== "darwin") {
    const reload = (ops.run ?? run)("systemctl", ["--user", "daemon-reload"]);
    if (reload.status !== 0) throw Error(reload.stderr || "Could not reload previous unit");
  }
  await reloadAndVerify(true, saved, port, ops);
}
