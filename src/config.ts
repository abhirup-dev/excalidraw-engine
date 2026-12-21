// Engine configuration: ~/.config/agent-boards/config.toml, overridden by environment, over built-in defaults.
// Precedence: env > file > default. No hostnames or ports are hard-coded anywhere else; constants elsewhere are
// only the defaults used here.
//
//   # ~/.config/agent-boards/config.toml (every key optional)
//   port = 3077                          # engine HTTP/WebSocket port          env AGENT_BOARDS_PORT
//   listen = ["127.0.0.1", "tailscale"]  # addresses to bind, never 0.0.0.0   env AGENT_BOARDS_LISTEN (comma list)
//                                        # "tailscale" = this machine's Tailscale IPv4, re-checked every 30 s
//   state_dir = "~/.local/state/herdr-draw"  # boards/ and logs/ live here    env AGENT_BOARDS_STATE_DIR
//   boards_dir = "<state_dir>/boards"   # archived board files kept in backups  env AGENT_BOARDS_BOARDS_DIR
//   logs_dir = "<state_dir>/logs"                                             env AGENT_BOARDS_LOGS_DIR
//   public_origin = "http://host:3077"  # how other machines reach this one env AGENT_BOARDS_PUBLIC_ORIGIN
//   store_dir = "~/.local/state/agent-boards"  # boards.db + blobs/ (the store)  env AGENT_BOARDS_STORE_DIR
//   export_dir = "~/boards-mirror"     # optional one-way .excalidraw mirror   env AGENT_BOARDS_EXPORT_DIR
//   tx_retention_days = 7              # resend dedupe window (tx rows kept)  env AGENT_BOARDS_TX_RETENTION_DAYS
//   viewer_dir = "<repo>/mobile/dist"    # built web viewer served at /b/<board>  env AGENT_BOARDS_VIEWER_DIR
//   links_db = "~/.local/state/agent-boards-mobile/links.sqlite"  # legacy links + comments  env AGENT_BOARDS_LINKS_DB
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { DEFAULT_PORT } from "./defaults.ts";

export { DEFAULT_PORT };

export interface Config {
  readonly port: number;
  readonly listen: readonly string[];
  readonly stateDir: string;
  readonly boardsDir: string;
  readonly logsDir: string;
  readonly publicOrigin: string | null;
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

const aliases: Record<string, string> = {
  AGENT_BOARDS_PORT: "CANVAS_SIDECAR_PORT",
  AGENT_BOARDS_BOARDS_DIR: "HERDR_DRAW_BOARDS",
  AGENT_BOARDS_LOGS_DIR: "HERDR_DRAW_LOGS",
  AGENT_BOARDS_ALLOWED_ORIGINS: "HERDR_DRAW_ALLOWED_ORIGINS",
  AGENT_BOARDS_DEBUG: "HERDR_DRAW_DEBUG",
  AGENT_BOARDS_RENDER_TIMEOUT_MS: "EXCALIDRAW_RENDER_TIMEOUT_MS",
  AGENT_BOARDS_RENDER_MAX_DIM: "EXCALIDRAW_RENDER_MAX_DIM",
  AGENT_BOARDS_BOARD: "EXCALIDRAW_BOARD",
  AGENT_BOARDS_TARGET: "BOARD_URL",
  AGENT_BOARDS_LEGACY_URL: "EXPRESS_SERVER_URL",
};
function normalized(env: Env) {
  const out = { ...env };
  for (const [key, old] of Object.entries(aliases))
    if (out[key] === undefined && env[old] !== undefined) out[key] = env[old];
  return out;
}
// Capture one environment per process. Explicit inputs to loadConfig remain independent for tests and tools.
const runtime = normalized(process.env);
function sessionActor(provider: string, id?: string) {
  if (!id) return undefined;
  const name = provider + "-" + id;
  return /^[\x21-\x7e]{1,128}$/.test(name) ? name : provider;
}
export const settings = {
  board: runtime.AGENT_BOARDS_BOARD || runtime.HC_TERMINAL_ID,
  actorName:
    runtime.AGENT_BOARDS_ACTOR?.trim() ||
    sessionActor("codex", runtime.CODEX_THREAD_ID) ||
    sessionActor("claude", runtime.CLAUDE_CODE_SESSION_ID) ||
    "board-cli",
  selectedBoard: runtime.BOARD || runtime.AGENT_BOARDS_BOARD || runtime.HC_TERMINAL_ID,
  target: runtime.AGENT_BOARDS_TARGET,
  legacyUrl: runtime.AGENT_BOARDS_LEGACY_URL,
  git: runtime.AGENT_BOARDS_GIT,
  debug: runtime.AGENT_BOARDS_DEBUG !== "0",
  journal: !!runtime.JOURNAL_STREAM,
  renderTimeoutMs: Number(runtime.AGENT_BOARDS_RENDER_TIMEOUT_MS),
  renderMaxDim: Number(runtime.AGENT_BOARDS_RENDER_MAX_DIM),
  allowedOrigins: runtime.AGENT_BOARDS_ALLOWED_ORIGINS ?? "",
  serviceRoot: runtime.AGENT_BOARDS_SERVICE_ROOT,
};
export const childEnvironment = (port: number) => ({
  ...runtime,
  AGENT_BOARDS_PORT: String(port),
  CANVAS_SIDECAR_PORT: String(port),
});
export const serviceEnvironment = () =>
  Object.fromEntries(Object.entries(runtime).filter(([k, v]) => k.startsWith("AGENT_BOARDS_") && v !== undefined));
let current: Config | undefined;
export function runtimeConfig() {
  current ??= loadConfig(runtime);
  return current;
}
export function loggingDirectory(env?: Env) {
  try {
    return (env ? loadConfig(env) : runtimeConfig()).logsDir;
  } catch {
    return join(env?.HOME ?? runtime.HOME ?? homedir(), ".local/state/herdr-draw/logs");
  }
}
const ALL_INTERFACES = new Set(["0.0.0.0", "::", "[::]"]);
const DAY_MS = 24 * 3600 * 1000;

const nonEmptyString = z.string().min(1);
const envNumber = <T extends z.ZodNumber>(schema: T) =>
  z.preprocess((value) => (typeof value === "string" && value.trim() !== "" ? Number(value) : value), schema);

/** 0 asks the OS for a free port (tests). */
const portSchema = z.int().min(0).max(65535);
const listenSchema = z
  .array(nonEmptyString)
  .min(1)
  .superRefine((list, ctx) => {
    for (const a of list)
      if (ALL_INTERFACES.has(a)) ctx.addIssue({ code: "custom", message: `refusing to bind all interfaces (${a})` });
  });
const daysSchema = z.number().finite().positive().max(3650);
const originSchema = z
  .url({
    protocol: /^https?$/,
    error: (issue) =>
      typeof issue.input === "string" ? `must be an http(s) origin with no path: ${issue.input}` : undefined,
  })
  .transform((value, ctx) => {
    const url = new URL(value);
    if (url.href !== `${url.origin}/` || url.username || url.password) {
      ctx.addIssue({ code: "custom", message: `must be an http(s) origin with no path: ${value}` });
      return z.NEVER;
    }
    return url.origin;
  });

const envPortSchema = envNumber(portSchema);
const envListenSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.split(",").map((s) => s.trim()) : value),
  listenSchema,
);
const envDaysSchema = envNumber(daysSchema);

const configFileSchema = z.strictObject({
  port: portSchema.optional(),
  listen: listenSchema.optional(),
  state_dir: nonEmptyString.optional(),
  boards_dir: nonEmptyString.optional(),
  logs_dir: nonEmptyString.optional(),
  public_origin: originSchema.optional(),
  links_db: nonEmptyString.optional(),
  viewer_dir: nonEmptyString.optional(),
  store_dir: nonEmptyString.optional(),
  export_dir: nonEmptyString.optional(),
  tx_retention_days: daysSchema.optional(),
});

type ConfigFile = z.infer<typeof configFileSchema>;

export const configPath = (env: Env = process.env): string =>
  env.AGENT_BOARDS_CONFIG ??
  join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), ".config"), "agent-boards", "config.toml");

const expand = (p: string, env: Env) => (p === "~" || p.startsWith("~/") ? join(env.HOME ?? homedir(), p.slice(1)) : p);

function formatIssue(name: string, issue: z.core.$ZodIssue | undefined, value: unknown): Error {
  if (issue?.message.startsWith("must be ")) return new Error(`${name} ${issue.message}`);
  if (issue?.code === "custom") return new Error(`${name}: ${issue.message}`);
  const shown = typeof value === "object" ? JSON.stringify(value) : String(value);
  return new Error(`Invalid ${name}: ${shown}`);
}

function parseField<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw formatIssue(name, result.error.issues[0], value);
}

function readFile(path: string): ConfigFile | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const raw: unknown = Bun.TOML.parse(text);
  const result = configFileSchema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  if (issue?.code === "unrecognized_keys") throw new Error(`${path}: unknown key "${issue.keys[0]}"`);
  const key = issue?.path[0];
  if (typeof key !== "string" || typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${path}: expected a TOML table`);
  throw formatIssue(`${path} ${key}`, issue, (raw as Record<string, unknown>)[key]);
}

export function loadConfig(input: Env = process.env): Config {
  const env = normalized(input);
  const path = configPath(env);
  const raw = readFile(path);
  const file: ConfigFile = raw ?? {};
  const pick = <T>(envName: string, schema: z.ZodType<T>, fileValue: T | undefined, label = envName): T | undefined => {
    const v = env[envName];
    return v !== undefined ? parseField(schema, v, label) : fileValue;
  };
  const str = (envName: string, fileValue: string | undefined): string | undefined => {
    const value = pick(envName, nonEmptyString, fileValue);
    return value === undefined ? undefined : expand(value, env);
  };
  const stateHome = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local/state");
  const stateDir = str("AGENT_BOARDS_STATE_DIR", file.state_dir) ?? join(stateHome, "herdr-draw");
  const portEnv = input.AGENT_BOARDS_PORT === undefined ? "CANVAS_SIDECAR_PORT" : "AGENT_BOARDS_PORT";
  return {
    port: pick("AGENT_BOARDS_PORT", envPortSchema, file.port, portEnv) ?? DEFAULT_PORT,
    listen: pick("AGENT_BOARDS_LISTEN", envListenSchema, file.listen) ?? ["127.0.0.1", "tailscale"],
    stateDir,
    boardsDir: str("AGENT_BOARDS_BOARDS_DIR", file.boards_dir) ?? join(stateDir, "boards"),
    logsDir: str("AGENT_BOARDS_LOGS_DIR", file.logs_dir) ?? join(stateDir, "logs"),
    publicOrigin: pick("AGENT_BOARDS_PUBLIC_ORIGIN", originSchema, file.public_origin) ?? null,
    linksDb: str("AGENT_BOARDS_LINKS_DB", file.links_db) ?? join(stateHome, "agent-boards-mobile", "links.sqlite"),
    storeDir: str("AGENT_BOARDS_STORE_DIR", file.store_dir) ?? join(stateHome, "agent-boards"),
    exportDir: str("AGENT_BOARDS_EXPORT_DIR", file.export_dir) ?? null,
    txRetentionMs: (pick("AGENT_BOARDS_TX_RETENTION_DAYS", envDaysSchema, file.tx_retention_days) ?? 7) * DAY_MS,
    viewerDir: str("AGENT_BOARDS_VIEWER_DIR", file.viewer_dir) ?? join(import.meta.dir, "../mobile/dist"),
    file: raw ? path : null,
  };
}
