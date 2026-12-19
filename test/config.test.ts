import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { configPath, DEFAULT_GATEWAY_ORIGIN, loadConfig } from "../src/config.ts";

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
    gatewayPort: 9443,
    gatewayOrigin: DEFAULT_GATEWAY_ORIGIN,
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
gateway_port = 9500
gateway_origin = "https://box.example.ts.net:9500"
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
    gatewayPort: 9500,
    gatewayOrigin: "https://box.example.ts.net:9500",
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
    AGENT_BOARDS_GATEWAY_PORT: "9600",
    AGENT_BOARDS_ORIGIN: "https://other:9600",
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
    gatewayPort: 9600,
    gatewayOrigin: "https://other:9600",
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
      if (rel !== "src/canvas/protocol.ts" && /\bSIDECAR_PORT\b/.test(line)) offenders.push(`${rel}: ${line.trim()}`);
    }
  }
  expect(offenders).toEqual([]);
});
