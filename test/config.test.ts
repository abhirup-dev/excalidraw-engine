import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { configPath, loadConfig } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-boards-config-"));
const file = join(dir, "config.toml");
const base = { HOME: "/home/someone", AGENT_BOARDS_CONFIG: file };

test("defaults with no file and no env", () => {
  const c = loadConfig({ HOME: "/home/someone", AGENT_BOARDS_CONFIG: join(dir, "missing.toml") });
  expect(c).toMatchObject({
    port: 3077,
    listen: ["127.0.0.1", "tailscale"],
    stateDir: "/home/someone/.local/state/herdr-draw",
    boardsDir: "/home/someone/.local/state/herdr-draw/boards",
    logsDir: "/home/someone/.local/state/herdr-draw/logs",
    publicOrigin: null,
    storeDir: "/home/someone/.local/state/agent-boards",
    exportDir: null,
    txRetentionMs: 7 * 24 * 3600 * 1000,
    file: null,
  });
  expect(configPath({ HOME: "/h" })).toBe("/h/.config/agent-boards/config.toml");
  expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/agent-boards/config.toml");
});

test("file overrides defaults, env overrides file", () => {
  writeFileSync(
    file,
    `port = 4000
listen = ["127.0.0.1", "100.64.0.1"]
state_dir = "~/boards-state"
public_origin = "http://box.example.ts.net:4000"
export_dir = "~/mirror"
tx_retention_days = 2
`,
  );
  const fromFile = loadConfig(base);
  expect(fromFile).toMatchObject({
    port: 4000,
    listen: ["127.0.0.1", "100.64.0.1"],
    stateDir: "/home/someone/boards-state",
    boardsDir: "/home/someone/boards-state/boards",
    publicOrigin: "http://box.example.ts.net:4000",
    exportDir: "/home/someone/mirror",
    txRetentionMs: 2 * 24 * 3600 * 1000,
    file,
  });
  const fromEnv = loadConfig({
    ...base,
    CANVAS_SIDECAR_PORT: "5000",
    AGENT_BOARDS_LISTEN: "127.0.0.1",
    AGENT_BOARDS_STATE_DIR: "/srv/state",
    HERDR_DRAW_BOARDS: "/srv/b",
    AGENT_BOARDS_PUBLIC_ORIGIN: "http://other:5000",
    AGENT_BOARDS_EXPORT_DIR: "/srv/mirror",
    AGENT_BOARDS_TX_RETENTION_DAYS: "0.5",
  });
  expect(fromEnv).toMatchObject({
    port: 5000,
    listen: ["127.0.0.1"],
    stateDir: "/srv/state",
    boardsDir: "/srv/b",
    logsDir: "/srv/state/logs",
    publicOrigin: "http://other:5000",
    exportDir: "/srv/mirror",
    txRetentionMs: 12 * 3600 * 1000,
  });
});

test("rejects bad values, unknown keys and all-interface binds", () => {
  const bad = (toml: string, env: Record<string, string> = {}) => {
    writeFileSync(file, toml);
    return () => loadConfig({ ...base, ...env });
  };
  expect(bad("prot = 1")).toThrow(/unknown key "prot"/);
  expect(bad("port = 70000")).toThrow(/port/);
  expect(bad("", { CANVAS_SIDECAR_PORT: "abc" })).toThrow(/CANVAS_SIDECAR_PORT/);
  expect(bad('listen = ["0.0.0.0"]')).toThrow(/all interfaces/);
  expect(bad("", { AGENT_BOARDS_LISTEN: "127.0.0.1,::" })).toThrow(/all interfaces/);
  expect(bad('public_origin = "http://x/path"')).toThrow(/origin/);
  expect(bad("tx_retention_days = 0")).toThrow(/tx_retention_days/);
  expect(bad("", { AGENT_BOARDS_TX_RETENTION_DAYS: "soon" })).toThrow(/AGENT_BOARDS_TX_RETENTION_DAYS/);
  expect(bad('port = "4000"')).toThrow(/port/);
  expect(bad('listen = "127.0.0.1"')).toThrow(/listen/);
  expect(bad("listen = []")).toThrow(/listen/);
  expect(bad('listen = [""]')).toThrow(/listen/);
  expect(bad('listen = ["[::]"]')).toThrow(/all interfaces/);
  expect(bad("", { AGENT_BOARDS_LISTEN: "127.0.0.1," })).toThrow(/AGENT_BOARDS_LISTEN/);
  expect(bad('tx_retention_days = "2"')).toThrow(/tx_retention_days/);
  expect(bad("state_dir = 42")).toThrow(/state_dir/);
  expect(bad('state_dir = ""')).toThrow(/state_dir/);
  expect(bad('public_origin = "ftp://example.com"')).toThrow(/origin/);
  expect(bad('public_origin = "http://user:pass@example.com"')).toThrow(/origin/);
  expect(bad('public_origin = "not-a-url"')).toThrow(/origin/);
  expect(bad("", { AGENT_BOARDS_PORT: "" })).toThrow(/AGENT_BOARDS_PORT/);
  expect(bad("gateway_port = 9999")).toThrow(/unknown key "gateway_port"/);
  expect(bad('gateway_origin = "http://old"')).toThrow(/unknown key "gateway_origin"/);
  writeFileSync(file, 'port = 0\npublic_origin = "http://box.example.ts.net:4000/"\n');
  expect(loadConfig(base)).toMatchObject({ port: 0, publicOrigin: "http://box.example.ts.net:4000" });
});

function files(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const p = join(root, name);
    if (statSync(p).isDirectory()) return name === "upstream" || name === "assets" ? [] : files(p);
    return /\.(ts|tsx|mjs|js)$/.test(name) ? [p] : [];
  });
}

test("hostnames and ports are not hard-coded outside the defaults", () => {
  const root = join(import.meta.dir, "..");
  const offenders: string[] = [];
  for (const f of [...files(join(root, "src")), ...files(join(root, "cli"))]) {
    const rel = relative(root, f);
    const code = readFileSync(f, "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)); // comments may mention examples
    for (const line of code) {
      if (rel !== "src/defaults.ts" && /tail5d69e|mtpl-10440|\b(3077|9443)\b/.test(line))
        offenders.push(`${rel}: ${line.trim()}`);
      if (/\bSIDECAR_PORT\b/.test(line)) offenders.push(`${rel}: ${line.trim()}`);
    }
  }
  expect(offenders).toEqual([]);
});

test("only config reads the engine environment, including rendering code", () => {
  const root = join(import.meta.dir, "..");
  const offenders = [];
  for (const file of new Bun.Glob("{src,cli}/**/*.{ts,tsx,mjs,js}").scanSync({ cwd: root })) {
    if (file !== "src/config.ts" && /\bprocess\.env\b/.test(readFileSync(join(root, file), "utf8")))
      offenders.push(file);
  }
  expect(offenders).toEqual([]);
});
test("canonical names override aliases, and config is stable until restart", () => {
  const env = {
    ...base,
    AGENT_BOARDS_CONFIG: join(dir, "other.toml"),
    AGENT_BOARDS_PORT: "1234",
    CANVAS_SIDECAR_PORT: "4321",
    AGENT_BOARDS_LOGS_DIR: "/new",
    HERDR_DRAW_LOGS: "/old",
  };
  expect(loadConfig(env)).toMatchObject({ port: 1234, logsDir: "/new" });
  const r = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      'import {runtimeConfig} from "./src/config.ts"; const c=runtimeConfig(); process.env.AGENT_BOARDS_PORT="9999";console.log(c===runtimeConfig(),runtimeConfig().port)',
    ],
    { env: { ...process.env, ...env } },
  );
  expect(r.stdout.toString().trim()).toBe("true 1234");
});
test("invalid daemon settings cannot break logging", () => {
  const r = Bun.spawnSync(
    [process.execPath, "-e", 'import {logger} from "./src/log/log.mjs";logger("test")("recoverable");'],
    { env: { ...process.env, HOME: dir, AGENT_BOARDS_PORT: "invalid" } },
  );
  expect(r.exitCode).toBe(0);
  expect(readFileSync(join(dir, ".local/state/herdr-draw/logs/test.log"), "utf8")).toContain("recoverable");
});
