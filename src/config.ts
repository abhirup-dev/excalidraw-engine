// Engine configuration: ~/.config/agent-boards/config.toml, overridden by environment, over built-in defaults.
// Precedence: env > file > default. No hostnames or ports are hard-coded anywhere else; constants elsewhere are
// only the defaults used here.
//
//   # ~/.config/agent-boards/config.toml (every key optional)
//   port = 3077                          # engine HTTP/WebSocket port          env CANVAS_SIDECAR_PORT
//   listen = ["127.0.0.1", "tailscale"]  # addresses to bind, never 0.0.0.0   env AGENT_BOARDS_LISTEN (comma list)
//                                        # "tailscale" = this machine's Tailscale IPv4, re-checked every 30 s
//   state_dir = "~/.local/state/herdr-draw"  # boards/ and logs/ live here    env AGENT_BOARDS_STATE_DIR
//   boards_dir = "<state_dir>/boards"   # v1 board files, read-only fallback  env HERDR_DRAW_BOARDS
//   logs_dir = "<state_dir>/logs"                                             env HERDR_DRAW_LOGS
//   public_origin = "http://omarchy:3077"  # how other machines reach this one env AGENT_BOARDS_PUBLIC_ORIGIN
//   gateway_port = 9443                  # legacy share gateway               env AGENT_BOARDS_GATEWAY_PORT
//   gateway_origin = "https://host:9443" # legacy share-link origin           env AGENT_BOARDS_ORIGIN
//   store_dir = "~/.local/state/agent-boards"  # boards.db + blobs/ (the store)  env AGENT_BOARDS_STORE_DIR
//   export_dir = "~/boards-mirror"     # optional one-way .excalidraw mirror   env AGENT_BOARDS_EXPORT_DIR
//   tx_retention_days = 7              # resend dedupe window (tx rows kept)  env AGENT_BOARDS_TX_RETENTION_DAYS
//   viewer_dir = "<repo>/mobile/dist"    # built web viewer served at /b/<board>  env AGENT_BOARDS_VIEWER_DIR
//   links_db = "~/.local/state/agent-boards-mobile/links.sqlite"  # legacy links + comments  env AGENT_BOARDS_LINKS_DB
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { DEFAULT_GATEWAY_ORIGIN, DEFAULT_GATEWAY_PORT, DEFAULT_PORT } from "./defaults.ts";

export { DEFAULT_GATEWAY_ORIGIN, DEFAULT_GATEWAY_PORT, DEFAULT_PORT };

export interface Config {
  readonly port: number;
  readonly listen: readonly string[];
  readonly stateDir: string;
  readonly boardsDir: string;
  readonly logsDir: string;
  readonly publicOrigin: string | null;
  readonly gatewayPort: number;
  readonly gatewayOrigin: string;
  /** Legacy share links and comment threads (SQLite). */
  readonly linksDb: string;
  /** The canonical store: boards.db and blobs/. */
  readonly storeDir: string;
  /** Where the export mirror writes <board>.excalidraw after commits; null (the default) turns it off. */
  readonly exportDir: string | null;
  /** How long committed transactions are remembered for resend dedupe (and audit), in milliseconds. */
  readonly txRetentionMs: number;
  /** The built web viewer (mobile/dist). */
  readonly viewerDir: string;
  /** The config file that was read, or null when none exists. */
  readonly file: string | null;
}

type Env = Readonly<Record<string, string | undefined>>;

const KEYS = new Set([
  "port",
  "listen",
  "state_dir",
  "boards_dir",
  "logs_dir",
  "public_origin",
  "gateway_port",
  "gateway_origin",
  "links_db",
  "viewer_dir",
  "store_dir",
  "export_dir",
  "tx_retention_days",
]);

export const configPath = (env: Env = process.env): string =>
  env.AGENT_BOARDS_CONFIG ??
  join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), ".config"), "agent-boards", "config.toml");

const expand = (p: string, env: Env) => (p === "~" || p.startsWith("~/") ? join(env.HOME ?? homedir(), p.slice(1)) : p);

/** 0 asks the OS for a free port (tests). */
function port(value: unknown, name: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid ${name}: ${value}`);
  return n;
}

function listen(value: unknown, name: string): string[] {
  const list = typeof value === "string" ? value.split(",").map((s) => s.trim()) : value;
  if (!Array.isArray(list) || !list.length || list.some((a) => typeof a !== "string" || !a))
    throw new Error(`Invalid ${name}: ${JSON.stringify(value)}`);
  for (const a of list as string[])
    if (a === "0.0.0.0" || a === "::" || a === "[::]") throw new Error(`${name}: refusing to bind all interfaces (${a})`);
  return list as string[];
}

function days(value: unknown, name: string): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > 3650) throw new Error(`Invalid ${name}: ${value}`);
  return n * 24 * 3600 * 1000;
}

function origin(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${name}`);
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/` || url.username || url.password)
    throw new Error(`${name} must be an http(s) origin with no path: ${value}`);
  return url.origin;
}

function readFile(path: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const data = Bun.TOML.parse(text) as Record<string, unknown>;
  for (const k of Object.keys(data)) if (!KEYS.has(k)) throw new Error(`${path}: unknown key "${k}"`);
  return data;
}

export function loadConfig(env: Env = process.env): Config {
  const path = configPath(env);
  const raw = readFile(path);
  const file = raw ?? {};
  const pick = (envName: string, key: string): unknown => env[envName] ?? file[key];
  const where = (envName: string, key: string) => (env[envName] !== undefined ? envName : `${path} ${key}`);
  const str = (envName: string, key: string): string | undefined => {
    const v = pick(envName, key);
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !v) throw new Error(`Invalid ${where(envName, key)}`);
    return expand(v, env);
  };
  const stateDir =
    str("AGENT_BOARDS_STATE_DIR", "state_dir") ??
    join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local/state"), "herdr-draw");
  const p = pick("CANVAS_SIDECAR_PORT", "port");
  const l = pick("AGENT_BOARDS_LISTEN", "listen");
  const po = pick("AGENT_BOARDS_PUBLIC_ORIGIN", "public_origin");
  const gp = pick("AGENT_BOARDS_GATEWAY_PORT", "gateway_port");
  const go = pick("AGENT_BOARDS_ORIGIN", "gateway_origin");
  return {
    port: p === undefined ? DEFAULT_PORT : port(p, where("CANVAS_SIDECAR_PORT", "port")),
    listen: l === undefined ? ["127.0.0.1", "tailscale"] : listen(l, where("AGENT_BOARDS_LISTEN", "listen")),
    stateDir,
    boardsDir: str("HERDR_DRAW_BOARDS", "boards_dir") ?? join(stateDir, "boards"),
    logsDir: str("HERDR_DRAW_LOGS", "logs_dir") ?? join(stateDir, "logs"),
    publicOrigin: po === undefined ? null : origin(po, where("AGENT_BOARDS_PUBLIC_ORIGIN", "public_origin")),
    gatewayPort: gp === undefined ? DEFAULT_GATEWAY_PORT : port(gp, where("AGENT_BOARDS_GATEWAY_PORT", "gateway_port")),
    gatewayOrigin: go === undefined ? DEFAULT_GATEWAY_ORIGIN : origin(go, where("AGENT_BOARDS_ORIGIN", "gateway_origin")),
    linksDb:
      str("AGENT_BOARDS_LINKS_DB", "links_db") ??
      join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local/state"), "agent-boards-mobile", "links.sqlite"),
    storeDir:
      str("AGENT_BOARDS_STORE_DIR", "store_dir") ??
      join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local/state"), "agent-boards"),
    exportDir: str("AGENT_BOARDS_EXPORT_DIR", "export_dir") ?? null,
    txRetentionMs: (() => {
      const v = pick("AGENT_BOARDS_TX_RETENTION_DAYS", "tx_retention_days");
      return v === undefined ? 7 * 24 * 3600 * 1000 : days(v, where("AGENT_BOARDS_TX_RETENTION_DAYS", "tx_retention_days"));
    })(),
    viewerDir: str("AGENT_BOARDS_VIEWER_DIR", "viewer_dir") ?? join(import.meta.dir, "../mobile/dist"),
    file: raw ? path : null,
  };
}
