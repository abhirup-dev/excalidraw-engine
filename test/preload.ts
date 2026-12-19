// Loaded before every test file (bunfig.toml): tests and the engines they spawn (which inherit process.env) must
// never touch this user's real store. A test that needs a store dir sets its own; this is the fallback.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AGENT_BOARDS_STORE_DIR ??= mkdtempSync(join(tmpdir(), "agent-boards-test-store-"));
