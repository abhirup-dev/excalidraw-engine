#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isLocalBoardId, SIDECAR_PORT } from "../src/canvas/protocol.ts";
import { logDir } from "../src/log/log.mjs";

const usage = `excalidraw canvas <command> --board <name> [options]
  open        Open this board (Agent Boards app on macOS, the browser elsewhere)
  share       Create a 7-day mobile edit link, or revoke all links with --revoke
  status      Show board and viewer counts, engine version
  daemon run  Run the board engine in the foreground (one per state dir; a second start exits)
  list        List live and saved boards
  help        List shared drawing commands
Use EXCALIDRAW_BOARD or a Herdr terminal ID as the default board.`;

export function target(args: string[], env = process.env) {
  const argv = [...args];
  if (argv[0] === "canvas") argv.shift();
  const at = argv.findIndex((a) => a === "--board" || a.startsWith("--board="));
  let board = env.EXCALIDRAW_BOARD || env.HC_TERMINAL_ID;
  if (at >= 0) {
    const [flag, value] = argv.splice(at, argv[at] === "--board" ? 2 : 1);
    board = flag === "--board" ? value : flag?.slice(8);
    if (!board || argv.some((a) => a === "--board" || a.startsWith("--board=")))
      throw Error("Supply one --board name");
  }
  if (board && !isLocalBoardId(board))
    throw Error(
      "Invalid board name. Use 1–64 letters, numbers, dots, hyphens or underscores, starting with a letter or number.",
    );
  const port = Number(env.CANVAS_SIDECAR_PORT ?? SIDECAR_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid CANVAS_SIDECAR_PORT");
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
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(path, "utf8") !== content)
      throw error;
  }
  return path;
}

async function ensure(port: number) {
  const base = "http://127.0.0.1:" + port;
  async function ready() {
    const r = await fetch(base + "/health", { signal: AbortSignal.timeout(2000), redirect: "error" }).catch(
      () => null,
    );
    if (!r) return false;
    if (((await r.json()) as { service?: string }).service !== "herdr-draw-sidecar")
      throw Error("A different service is using port " + port);
    return true;
  }
  if (await ready()) return base;
  // Prefer the Herdr host when installed, so its optional remote bridge is available too.
  const host = Bun.which("herdr-draw");
  if (host) {
    const started = spawnSync(host, ["canvas", "start"], {
      stdio: "inherit",
      env: { ...process.env, CANVAS_SIDECAR_PORT: String(port) },
    });
    if (started.status !== 0) throw Error("Herdr could not start the engine");
  } else {
    mkdirSync(logDir(), { recursive: true });
    const fd = openSync(join(logDir(), "engine-" + port + ".log"), "a", 0o600);
    try {
      spawn(process.execPath, [join(import.meta.dir, "../src/sidecar/main.ts")], {
        detached: true,
        stdio: ["ignore", fd, fd],
      }).unref();
    } finally {
      closeSync(fd);
    }
  }
  for (let n = 0; n < 60; n++) {
    if (await ready()) return base;
    await Bun.sleep(150);
  }
  throw Error("Board engine did not start");
}
async function main() {
  const { argv, board, port } = target(process.argv.slice(2));
  const cmd = argv[0];
  if (!cmd || ["help", "-h", "--help"].includes(cmd)) {
    console.log(usage);
    const { run } = await import("../src/board/cli.ts");
    return run(["help", ...argv.slice(1)], { url: "" });
  }
  if (cmd === "daemon") {
    if (argv[1] !== "run" || argv.length !== 2) throw Error("Usage: excalidraw daemon run");
    process.env.CANVAS_SIDECAR_PORT = String(port);
    const { startEngine } = await import("../src/sidecar/main.ts");
    startEngine();
    return new Promise<number>(() => {}); // serve until signalled
  }
  if (!board && cmd !== "list") throw Error("Choose a board with --board <name> or EXCALIDRAW_BOARD");
  if (cmd === "share" && board) {
    if (port !== SIDECAR_PORT || argv.length > 2 || (argv[1] && argv[1] !== "--revoke"))
      throw Error("Use canvas share --board NAME [--revoke] on the default engine");
    const { shareBoard } = await import("../src/sharing/share.ts");
    console.log(await shareBoard(board, argv[1] === "--revoke"));
    return 0;
  }
  const base = await ensure(port);
  if (cmd === "list") {
    console.log(await (await fetch(base + "/boards")).text());
    return 0;
  }
  if (!board) throw Error("Missing board");
  const url = base + "/b/" + board;
  if (cmd === "open" || cmd === "status") {
    if (argv.length !== 1) throw Error("Unexpected options for " + cmd);
    const response = await fetch(url + "/health");
    if (!response.ok) throw Error(await response.text());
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
    console.log(JSON.stringify({ board, url, ...((await response.json()) as object) }));
    return 0;
  }
  const { run } = await import("../src/board/cli.ts");
  return run(argv, { url });
}
if (import.meta.main)
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = (error as Error).name === "LockHeld" ? 3 : 1;
  }
