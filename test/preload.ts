// Loaded before every test file (bunfig.toml): tests, and the engines they spawn (which inherit process.env), must
// never touch this user's real state, config, logs or tailnet address (eng-2xt.3.26). Everything an engine would
// default to under HOME is pointed at one temp root, unconditionally, so a developer's own AGENT_BOARDS_* settings
// cannot leak in. Engines a test spawns go through test/support/engine-process.ts, which roots them per test.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-boards-test-"));
for (const key of Object.keys(process.env)) if (key.startsWith("AGENT_BOARDS_")) delete process.env[key];
Object.assign(process.env, {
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
});
delete process.env.AGENT_BOARDS_EXPORT_DIR;
delete process.env.AGENT_BOARDS_PUBLIC_ORIGIN;
