#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BoardClient, boardList, engineHealth, UnreachableError } from "../src/board/client.ts";
import { isBoardId as isLocalBoardId } from "../src/protocol/elements.ts";
import { childEnvironment, loadConfig, runtimeConfig, settings } from "../src/config.ts";
import { logDir } from "../src/log/log.mjs";

const usage = `excalidraw canvas <command> --board <name> [options]
  open        Open this board (Agent Boards app on macOS, the browser elsewhere)
  doctor      Check the engine: service, one process, versions, port owner (exit 1 on failure)
  link B      Print the board's address for other tailnet machines: http://<machine>:<port>/b/<board>
  share       Alias of link for --board NAME
  status      Show board and viewer counts, engine version
  backup F    Write boards, snapshots, images and comments to F (.tar.gz); safe while the engine runs
  export B [F]  Write board B from the SQLite store (store_dir) as a .excalidraw file to F, or stdout with no F
              (--board B export [--out F] still exports the live engine's board)
  import --repair BOARD [--from DIR] [--dry-run] [--store DIR] [--json]
  import --from DIR [--board B] [--replace] [--dry-run] [--store DIR] [--json]
              Import v1 .excalidraw boards from DIR into the SQLite store (DIR is only read; see docs/IMPORT.md)
  restore F   Replace this machine's board state with backup F (engine stopped; old state kept aside)
  daemon run  Run the board engine in the foreground (one per store directory; a second start exits)
  daemon install|start|stop|restart|status   Manage the supervised engine (systemd user service / launchd)
  list        List live and saved boards
  help        List shared drawing commands
For the v2 CLI run board --help. Use board create --board NAME before opening a new board.
Use EXCALIDRAW_BOARD or a Herdr terminal ID as the default board.`;

export function target(args: string[], env?: NodeJS.ProcessEnv) {
  const argv = [...args];
  if (argv[0] === "canvas") argv.shift();
  const at = argv.findIndex((a) => a === "--board" || a.startsWith("--board="));
  let board = env ? env.AGENT_BOARDS_BOARD || env.EXCALIDRAW_BOARD || env.HC_TERMINAL_ID : settings.board;
  if (at >= 0) {
    const [flag, value] = argv.splice(at, argv[at] === "--board" ? 2 : 1);
    board = flag === "--board" ? value : flag?.slice(8);
    if (!board || argv.some((a) => a === "--board" || a.startsWith("--board="))) throw Error("Supply one --board name");
  }
  if (board && !isLocalBoardId(board))
    throw Error(
      "Invalid board name. Use 1–64 letters, numbers, dots, hyphens or underscores, starting with a letter or number.",
    );
  const { port } = env ? loadConfig(env) : runtimeConfig();
  return { argv, board, port };
}

export function launchFile(home: string, port: number, board: string) {
  if (!isLocalBoardId(board)) throw Error("Invalid board name");
  const dir = join(home, ".local/share/herdr-draw/links", String(port));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, board + ".excalidraw");
  const content = JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "agent-boards",
    elements: [],
    appState: {},
    files: {},
  });
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(path, "utf8") !== content) throw error;
  }
  return path;
}

async function ensure(port: number) {
  const base = "http://127.0.0.1:" + port;
  async function ready() {
    try {
      await engineHealth(base, AbortSignal.timeout(2000));
      return true;
    } catch (error) {
      if (error instanceof UnreachableError) return false;
      throw error;
    }
  }
  if (await ready()) return base;
  // Never spawn the engine here: ask the supervisor, or Herdr's host when that is how this machine runs it.
  const service = await import("../src/daemon/service.ts");
  const host = Bun.which("herdr-draw");
  if (service.installed()) {
    const r = service.control("start");
    if (r.status !== 0)
      throw Error(`Could not start the ${service.SERVICE} service: ${r.stderr.trim()}\n${service.installHint}`);
  } else if (host) {
    const started = spawnSync(host, ["canvas", "start"], {
      stdio: "inherit",
      env: childEnvironment(port),
    });
    if (started.status !== 0) throw Error(`Herdr could not start the engine.\n${service.installHint}`);
  } else throw Error(service.installHint);
  for (let n = 0; n < 60; n++) {
    if (await ready()) return base;
    await Bun.sleep(150);
  }
  throw Error(service.installHint);
}
const EXPORT_USAGE = "Usage: excalidraw export <board> [file.excalidraw]";
/** `export <board> [file]`: the board as stored in the canonical store, not as the running engine holds it. */
async function exportFromStore(board: string, file: string | undefined): Promise<number> {
  const { existsSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { isBoardId } = await import("../src/protocol/index.ts");
  if (!isBoardId(board)) throw Error(`Invalid board name ${JSON.stringify(board)}. ${EXPORT_USAGE}`);
  const { storeDir } = runtimeConfig();
  const path = join(storeDir, "boards.db");
  if (!existsSync(path)) throw Error(`No board store at ${path}, so no board ${board}`);
  const { openReadOnly } = await import("../src/core/schema.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { exportBoard, sceneText, writeExport } = await import("../src/core/export.ts");
  const db = openReadOnly(path);
  try {
    const scene = exportBoard(new SqliteStore(db), new BlobStore(db, join(storeDir, "blobs")), board);
    if (!file) {
      process.stdout.write(sceneText(scene));
      return 0;
    }
    const out = resolve(file);
    writeExport(out, scene);
    console.log(JSON.stringify({ success: true, board, file: out, elements: scene.elements.length }));
    return 0;
  } finally {
    db.close();
  }
}

const DAEMON_USAGE = "Usage: excalidraw daemon run|install|start|stop|restart|status";
async function daemon(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  if (rest.length) throw Error(DAEMON_USAGE);
  if (action === "run") {
    const { startEngine } = await import("../src/sidecar/main.ts");
    startEngine();
    return new Promise<number>(() => {}); // serve until signalled
  }
  const service = await import("../src/daemon/service.ts");
  if (action === "install") {
    const path = service.install(service.currentSpec(), logDir());
    console.log(`Wrote ${path}\nStart it: excalidraw daemon start`);
    return 0;
  }
  if (action === "start" || action === "stop" || action === "restart" || action === "status") {
    if (!service.installed()) throw Error(`No ${service.SERVICE} service installed. Run: excalidraw daemon install`);
    const r = service.control(action);
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    return r.status ?? 1;
  }
  throw Error(DAEMON_USAGE);
}

export async function legacy(input: string[]) {
  const { argv, board, port } = target(input);
  const cmd = argv[0];
  if (!cmd || ["help", "-h", "--help"].includes(cmd)) {
    console.log(usage);
    const { run } = await import("../src/board/cli.ts");
    return run(["help", ...argv.slice(1)], { url: "" });
  }
  if (cmd === "daemon") return daemon(argv.slice(1));
  if (cmd === "doctor") {
    if (argv.length !== 1) throw Error("Usage: excalidraw doctor");
    const { diagnose, gather, report } = await import("../src/daemon/doctor.ts");
    const { text, ok } = report(diagnose(await gather()));
    console.log(text);
    return ok ? 0 : 1;
  }
  if (cmd === "link" || cmd === "share") {
    if (cmd === "share" && argv.includes("--revoke")) throw Error("Plain tailnet addresses have no grants to revoke.");
    const name = argv[1] ?? board;
    if (!name || argv.length > 2 || !isLocalBoardId(name)) throw Error("Usage: excalidraw link <board>");
    const { boardOrigin, tailnet } = await import("../src/sidecar/tailnet.ts");
    const config = runtimeConfig();
    console.log(`${boardOrigin(config.port, config.publicOrigin, tailnet())}/b/${name}`);
    return 0;
  }
  if (cmd === "backup" || cmd === "restore") {
    if (argv.length !== 2 || !argv[1]) throw Error(`Usage: excalidraw ${cmd} <file.tar.gz>`);
    const { backup, restore } = await import("../src/backup.ts");
    const config = runtimeConfig();
    if (cmd === "backup") {
      const m = backup(argv[1], config);
      const store = m.store ? `the store (${m.store.length - 1} image blobs), ` : "";
      console.log(
        `Backed up ${store}${m.boards.length} legacy board files${m.linksDb ? " and links.sqlite" : ""} to ${argv[1]}`,
      );
    } else {
      const r = await restore(argv[1], config);
      console.log(
        `Restored ${r.manifest.store ? "the store, " : ""}${r.manifest.boards.length} legacy board files${r.manifest.linksDb ? " and links.sqlite" : ""} from ${argv[1]} (made ${r.manifest.createdAt})`,
      );
      for (const p of Object.values(r.previous)) console.log(`Previous state kept at ${p}`);
      if (r.rotated.length) console.log(`${r.rotated.length} boards start a new history (clients resync in full)`);
      if (r.imported)
        console.log(`The backup had no store: imported ${r.imported.boards.length} boards into a new one`);
    }
    return 0;
  }
  if (cmd === "import" && input[0] !== "canvas") {
    // Only an explicit --board narrows the import (not EXCALIDRAW_BOARD or a Herdr terminal id).
    const flagged = input.some((a) => a === "--board" || a.startsWith("--board="));
    const { formatReport, parseImportArgs, runImport } = await import("../src/legacy-import.ts");
    const args = parseImportArgs(argv.slice(1), flagged ? board : undefined);
    const config = runtimeConfig();
    try {
      const report = await runImport(args, config);
      console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report, config.linksDb));
      return report.ok ? 0 : 1;
    } finally {
      (await import("../src/board/render.ts")).renderPool().close();
    }
  }
  // `export <board> [file]` reads the store; `--board B export [--out f]` (flags only) asks the running engine.
  if (cmd === "export" && argv[1] !== undefined && !argv[1].startsWith("-")) {
    const flagged = input.some((a) => a === "--board" || a.startsWith("--board="));
    if (flagged || argv.length > 3 || argv[2]?.startsWith("-")) throw Error(EXPORT_USAGE);
    return exportFromStore(argv[1], argv[2]);
  }
  if (!board && cmd !== "list") throw Error("Choose a board with --board <name> or EXCALIDRAW_BOARD");
  const base = await ensure(port);
  if (cmd === "list") {
    const { boards } = await boardList(base);
    console.log(JSON.stringify({ success: true, boards }));
    return 0;
  }
  if (!board) throw Error("Missing board");
  const url = base + "/b/" + board;
  if (cmd === "open" || cmd === "status") {
    if (argv.length !== 1) throw Error("Unexpected options for " + cmd);
    const { legacyStatus } = await import("../src/board/cli.ts");
    const client = new BoardClient(url);
    if (cmd === "open") await client.ensureBoard();
    const { board: statusBoard, ...status } = await legacyStatus(client);
    if (cmd === "open" && process.platform !== "darwin") {
      // No native app off macOS: open the board's web address in the default browser when one is available.
      const opener = Bun.which("xdg-open");
      if (opener) spawn(opener, [url], { detached: true, stdio: "ignore" }).unref();
    } else if (cmd === "open") {
      const app = join(homedir(), "Applications/Agent Boards.app");
      const file = launchFile(homedir(), port, board);
      const r = spawnSync(
        "/usr/bin/open",
        ["-a", app, file, "--args", "-DisableCloudSync", "YES", "-ExcalidrawZMCPServerEnabled", "NO"],
        { stdio: "inherit" },
      );
      if (r.status !== 0) throw Error("Could not open " + app);
    }
    console.log(JSON.stringify({ board: statusBoard, url, ...status }));
    return 0;
  }
  const { run } = await import("../src/board/cli.ts");
  return run(argv, { url, autoCreate: true });
}
if (import.meta.main)
  try {
    process.exitCode = await (await import("./commands.ts")).runBoard(process.argv.slice(2), legacy);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = (error as Error).name === "LockHeld" ? 3 : 1;
  }
