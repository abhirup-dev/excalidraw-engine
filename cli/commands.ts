import { homedir } from "node:os";
import { encode } from "@toon-format/toon";
import { version } from "../package.json";
import { isBoardId as isLocalBoardId } from "../src/protocol/elements.ts";
import { runtimeConfig, settings } from "../src/config.ts";
import { opsProblem } from "../src/protocol/ops.ts";
import { graphSummary } from "./graph.ts";

type Data = Record<string, unknown>;
type Spec = { summary: string; args: string; flags: string; example: string };
const changes = "if-rev if-epoch dry-run tx-id";
const commands: Record<string, Spec> = {};
function define(cmd: string, summary: string, args = "", flags = "", example = "") {
  commands[cmd] = { summary, args, flags, example };
}
define("home", "Show engine identity and live boards");
define("list", "List boards", "", "fields", "--fields id,viewers");
define("create", "Create a board");
define("archive", "Archive a board without erasing it");
define("unarchive", "Recover an archived board");
define("status", "Show revision and connected viewers");
define("describe", "Read the graph and open comments", "", "full");
define("get", "Read an element", "ID", "full", "box");
define("export", "Export the complete scene");
define("link", "Print the viewer address");
define("log", "List changes by author", "", "since full", "--since 0");
define("changes", "Read changes after a revision", "", "since epoch full", "--since 0");
define("wait", "Wait for changes", "", "since epoch timeout full", "--since 0 --timeout 30000");
define("add", "Add one shorthand element or an atomic array", "JSON", changes, `'{"id":"box","type":"rectangle","x":0,"y":0}'`);
define(
  "image",
  "Place an uploaded image",
  "JSON",
  changes,
  `'{"id":"pic","type":"image","fileId":"photo","x":0,"y":0,"width":100,"height":100}'`,
);
define("update", "Update fields", "ID JSON", changes, `box '{"x":120}'`);
define("delete", "Delete an element", "ID", changes, "box");
define("arrange", "Position elements together", "JSON", changes, `'[{"id":"box","x":10,"y":10}]'`);
define("block", "Put a Mermaid block", "put ID SOURCE", changes, `put flow 'flowchart LR; A-->B'`);
define("apply", "Apply a canonical transaction", "JSON", changes, "tx.json");
define("snapshot", "Save a named checkpoint", "NAME", changes, "before");
define("restore", "Restore a checkpoint", "NAME", changes + " force", "before --if-rev 2 --if-epoch E");
define("clear", "Clear the board", "", changes + " force", "--if-rev 2 --if-epoch E");
for (const key of ["import", "replace"])
  define(key, "Replace the scene", "JSON", changes + " force", "scene.json --if-rev 2 --if-epoch E");
define("camera", "Move attached viewers", "JSON", "", `'{"action":"fit"}'`);
define("screenshot", "Render without a viewer", "", "format out", "--format svg --out view.svg");
define("doctor", "Diagnose the local service");
define("daemon", "Manage the local service", "ACTION", "", "status");
define("backup", "Back up local state", "FILE", "", "boards.tar.gz");

class Usage extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Usage(message);
}
const local = new Set(["doctor", "daemon", "backup"]);
const unscoped = new Set(["home", "list", ...local]);
const switches = new Set(["help", "full", "json", "force", "dry-run"]);
const words = (s: string) => s.split(" ").filter(Boolean);
const allowed = (cmd: string) => [
  "help",
  "json",
  ...(!local.has(cmd) ? ["target"] : []),
  ...(!unscoped.has(cmd) ? ["board"] : []),
  ...words(commands[cmd]!.flags),
];
const flagsText = (cmd: string) =>
  allowed(cmd)
    .map((f) => "--" + f)
    .join(" ");
function help(cmd: string) {
  const spec = commands[cmd]!;
  const example = ["board", cmd === "home" ? "list" : cmd, spec.example, !unscoped.has(cmd) ? "--board demo" : ""]
    .filter(Boolean)
    .join(" ");
  return {
    summary: spec.summary,
    usage: ["board", cmd === "home" ? "" : cmd, spec.args, flagsText(cmd)].filter(Boolean).join(" "),
    defaults: [
      "TOON stdout by default. Use --json for JSON.",
      !local.has(cmd) && "Use --target URL or BOARD_URL to override the local engine.",
      !unscoped.has(cmd) && "Select a board with --board ID or BOARD.",
      spec.args.includes("JSON") && "JSON accepts inline data, a file or - for stdin.",
      cmd === "wait" && "--timeout defaults to 30000 milliseconds.",
      cmd === "screenshot" && "--format defaults to png.",
      spec.flags.includes("if-rev") &&
        "--if-rev N checks the revision. --dry-run previews without saving. --tx-id ID defaults to a fresh UUID.",
    ].filter(Boolean),
    examples: [example, example + " --json"],
    ...(cmd === "home" ? { commands: Object.keys(commands) } : {}),
  };
}
function parse(args: string[]) {
  const pos: string[] = [];
  const opts: Record<string, string> = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      check(arg === "-" || !arg.startsWith("-"), "Unknown option " + arg);
      pos.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split(/=(.*)/s) as [string, string?];
    check(!Object.hasOwn(opts, key), "Duplicate --" + key);
    check(
      Object.keys(commands).some((c) => allowed(c).includes(key)),
      "Unknown --" + key,
    );
    if (switches.has(key)) {
      check(inline === undefined, "Unexpected value for --" + key);
      opts[key] = "true";
      continue;
    }
    const value = inline ?? args[++i];
    check(value && !value.startsWith("--"), "Missing value for --" + key);
    opts[key] = value;
  }
  const cmd = pos.shift() ?? "home";
  check(Object.hasOwn(commands, cmd), "Unknown command " + cmd + ". Choose " + Object.keys(commands).join(", "));
  for (const key of Object.keys(opts))
    check(allowed(cmd).includes(key), "Unknown --" + key + " for " + cmd + ". Valid options " + flagsText(cmd));
  check(pos.length === words(commands[cmd]!.args).length && pos.every((v) => v.trim()), help(cmd).usage);
  return { cmd, pos, opts };
}
function number(value: string | undefined, key: string) {
  check(
    value !== undefined && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)),
    "Expected --" + key + " and a nonnegative integer",
  );
  return Number(value);
}
async function read(arg: string) {
  if (arg === "-") return Bun.stdin.text();
  if (arg.endsWith(".json") || arg.endsWith(".excalidraw")) return Bun.file(arg).text();
  return arg;
}
async function payload(cmd: string, pos: string[], o: Record<string, string>) {
  const b: Data = {};
  if (o["if-epoch"]) b.ifEpoch = o["if-epoch"];
  if (o["if-rev"]) b.ifRev = number(o["if-rev"], "if-rev");
  if (o.force) b.force = true;
  if (o["dry-run"]) b.dryRun = true;
  check(!o.force || b.ifRev === undefined, "Use only one of --force and --if-rev");
  if (["clear", "import", "replace", "restore"].includes(cmd))
    check(
      o.force || (b.ifRev !== undefined && b.ifEpoch),
      "Supply --if-rev N and --if-epoch E from board describe, or --force",
    );
  if (cmd === "block") {
    check(pos[0] === "put", "Expected block put ID SOURCE");
    b.target = pos[1];
    b.source = pos[2] === "-" ? await Bun.stdin.text() : pos[2];
  }
  if (["snapshot", "restore"].includes(cmd)) b.name = pos[0];
  if (["delete", "update"].includes(cmd)) b.target = pos[0];
  if (commands[cmd]!.args.includes("JSON")) {
    let data: unknown;
    try {
      data = JSON.parse(await read(pos.at(-1)!));
    } catch {
      throw new Usage("Expected JSON, a readable JSON file or - for stdin");
    }
    if (cmd === "add" && Array.isArray(data)) {
      check(data.length && data.every((el) => typeof el?.type === "string"), "Expected a nonempty element array");
      b.elements = data;
    } else if (cmd === "arrange") {
      check(Array.isArray(data) && data.length, "Expected a nonempty moves array");
      check(
        data.every((m) => typeof m?.id === "string" && m.id && Number.isFinite(m.x) && Number.isFinite(m.y)),
        "Each move needs id, x and y",
      );
      b.moves = data;
    } else {
      check(data && typeof data === "object" && !Array.isArray(data), "Expected a JSON object");
      const value = data as Data;
      if (cmd === "apply") {
        check(Array.isArray(value.ops) && value.ops.length, "Expected a transaction with ops");
        const problem = opsProblem(value.ops);
        check(!problem, problem ?? "Invalid operations");
        check(
          value.ifRev === undefined || (Number.isSafeInteger(value.ifRev) && Number(value.ifRev) >= 0),
          "Invalid ifRev",
        );
        b.ops = value.ops;
        b.id = value.id;
        b.ifRev ??= value.ifRev;
        b.ifEpoch ??= value.ifEpoch;
      } else if (cmd === "replace" || cmd === "import") {
        check(Array.isArray(value.elements), "Expected scene elements");
        b.elements = value.elements;
        b.blocks = value.blocks ?? (value.herdrDraw as Data | undefined)?.blocks;
        b.files = value.files;
      } else if (cmd === "camera") {
        check(typeof value.action === "string", "Expected a camera action");
        return value;
      } else if (cmd === "update") b.fields = value;
      else {
        check(
          typeof value.type === "string" && (cmd !== "image" || value.type === "image"),
          "Expected an element type",
        );
        b.element = value;
      }
    }
  }
  check(
    b.ifRev === undefined || (typeof b.ifEpoch === "string" && b.ifEpoch.length > 0),
    "Supply --if-epoch E with --if-rev N, or ifEpoch with ifRev in a transaction",
  );
  if (cmd === "screenshot") {
    b.format = o.format ?? "png";
    check(["png", "svg"].includes(String(b.format)), "Use --format png or svg");
  }
  if (commands[cmd]!.flags.includes("tx-id")) {
    b.id = o["tx-id"] ?? b.id ?? crypto.randomUUID();
    check(typeof b.id === "string" && b.id.length && b.id.length <= 128, "Use a transaction ID of 1–128 characters");
  }
  return b;
}
function preview(value: unknown, command: string) {
  let shortened = false;
  const data = JSON.parse(
    JSON.stringify(value, (_, v) => {
      if (typeof v === "string" && v.length > 800) {
        shortened = true;
        return v.slice(0, 800) + "… (" + v.length + " characters total)";
      }
      return v;
    }),
  );
  return shortened ? { ...data, help: [command + " --full"] } : data;
}
async function operate(cmd: string, arg: string | undefined) {
  if (cmd === "backup") {
    const { backup } = await import("../src/backup.ts");
    const m = backup(arg!, runtimeConfig());
    return { file: arg, createdAt: m.createdAt };
  }
  if (cmd === "doctor") {
    const { diagnose, gather, report } = await import("../src/daemon/doctor.ts");
    const checks = diagnose(await gather());
    return { ok: report(checks).ok, checks };
  }
  check(
    arg === "start" || arg === "stop" || arg === "restart" || arg === "status",
    "Expected daemon start, stop, restart or status",
  );
  const service = await import("../src/daemon/service.ts");
  const r = service.control(arg);
  return { ok: r.status === 0, action: arg, detail: r.stdout || r.stderr };
}
export async function runBoard(args: string[], compatibility?: (args: string[]) => Promise<number>) {
  if (compatibility && args[0] === "board") return runBoard(args.slice(1));
  if (
    (compatibility && args[0] === "canvas") ||
    (compatibility &&
      !args.some((a) => ["--target", "--if-rev", "--if-epoch", "--tx-id"].includes(a.split("=")[0]!)) &&
      !["create", "archive", "unarchive", "changes", "wait", "log"].includes(args[0] ?? ""))
  ) {
    return compatibility(args);
  }
  const print = (data: unknown) => console.log(args.includes("--json") ? JSON.stringify(data) : encode(data));
  let hint = "board --help";
  let cmd = args.find((a) => Object.hasOwn(commands, a)) ?? "home";
  try {
    if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
      print(help(cmd));
      return 0;
    }
    const parsed = parse(args);
    cmd = parsed.cmd;
    const { pos, opts: o } = parsed;
    if (local.has(cmd)) {
      const data = await operate(cmd, pos[0]);
      print(data);
      return "ok" in data && !data.ok ? 1 : 0;
    }
    const board = unscoped.has(cmd) ? undefined : (o.board ?? settings.selectedBoard);
    if (!unscoped.has(cmd))
      check(board && isLocalBoardId(board), "Supply --board ID or BOARD (1–64 path-safe characters)");
    const target = o.target ?? settings.target ?? "http://127.0.0.1:" + runtimeConfig().port;
    const url = URL.parse(target);
    check(
      url &&
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash,
      "Use --target http://host:port",
    );
    const host = url.origin;
    const scope = " --target " + host + (board ? " --board " + board : "");
    hint = board ? "board status" + scope : "board list" + scope;
    const fields = (o.fields ?? "id,elements,viewers").split(",");
    check(
      fields.every((f) => ["id", "elements", "viewers"].includes(f)),
      "Use --fields id,elements,viewers",
    );
    const query = new URLSearchParams();
    if (o.epoch) query.set("epoch", o.epoch);
    if (["changes", "wait"].includes(cmd) || o.since)
      query.set(cmd === "log" ? "after" : "since", String(number(o.since, "since")));
    if (o.timeout) {
      check(number(o.timeout, "timeout") <= 60000, "--timeout maximum is 60000");
      query.set("timeout", o.timeout);
    }
    if (cmd === "get") query.set("id", pos[0]!);
    if (cmd === "link") {
      print({ board, url: host + "/b/" + board });
      return 0;
    }
    if (cmd === "export") query.set("portable", "1");
    const route =
      (
        { apply: "tx", restore: "restore-snapshot", unarchive: "restore", create: "", archive: "" } as Record<
          string,
          string
        >
      )[cmd] ?? cmd;
    const path =
      host + "/v2/boards" + (board ? "/" + board + (route ? "/" + route : "") : "") + (query.size ? "?" + query : "");
    const method =
      cmd === "archive"
        ? "DELETE"
        : ["home", "list", "status", "describe", "get", "export", "changes", "wait", "log"].includes(cmd)
          ? "GET"
          : "POST";
    const body = method === "POST" ? await payload(cmd, pos, o) : undefined;
    let res: Response;
    try {
      res = await fetch(path, {
        method,
        headers: { "content-type": "application/json", "x-client-id": "board-cli" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(Number(o.timeout ?? 30000) + 5000),
        redirect: "error",
      });
    } catch {
      const loopback = /^(localhost\.?|127\..+|\[::1\])$/i.test(url.hostname);
      const advice = loopback
        ? "Check the local service and configured port."
        : "Check the remote address and network connection to the engine.";
      print({
        code: "unreachable",
        message: "Could not reach the board engine at " + host + ". " + advice,
        help: loopback
          ? ["board doctor", "board daemon status", hint]
          : ["board list --target " + host, ...(board ? [hint] : [])],
      });
      return 1;
    }
    const data = (await res.json()) as Data;
    if (!res.ok) {
      if (res.status === 404) hint = "board list --target " + host;
      if (res.status === 409) hint = "board describe" + scope;
      print({
        code: data.code ?? "request_failed",
        message: data.message ?? data.error ?? res.statusText,
        rev: data.rev,
        epoch: data.epoch,
        help: [hint],
      });
      return 1;
    }
    if (!board) {
      const rows = data.boards as Data[];
      print({
        ...(cmd === "home"
          ? {
              bin: process.argv[1]!.replace(homedir(), "~"),
              version,
              description: "Inspect and edit boards on a local or remote engine.",
              target: host,
            }
          : {}),
        total: rows.length,
        boards: rows.map((r) => Object.fromEntries(fields.map((f) => [f, r[f]]))),
        ...(rows.length ? {} : { message: "No active boards" }),
        archived: data.archived,
        help: [
          rows.length ? "board describe --board <id>" + scope : "board create --board <id>" + scope,
          "board --help",
        ],
      });
      return 0;
    }
    if (cmd === "screenshot" && o.out) {
      const bytes = data.format === "svg" ? String(data.data) : Buffer.from(String(data.data), "base64");
      await Bun.write(o.out, bytes);
      print({ file: o.out, width: data.width, height: data.height });
      return 0;
    }
    if (data.type === "ack" && !data.dryRun) {
      print({
        board,
        rev: data.rev,
        epoch: data.epoch,
        tx: data.id,
        touched: data.touched,
        duplicate: data.duplicate ?? false,
        warnings: data.warnings,
      });
      return 0;
    }
    const rerun =
      [
        "board",
        cmd,
        ...pos.map((p) => "'" + p.replaceAll("'", "'\\''") + "'"),
        ...(o.epoch ? ["--epoch", o.epoch] : []),
        ...(o.since ? ["--since", o.since] : []),
      ].join(" ") + scope;
    if (cmd === "describe" && !o.json && !o.full) {
      print(graphSummary(data as Parameters<typeof graphSummary>[0], rerun));
      return 0;
    }
    print(o.full || !commands[cmd]!.flags.includes("full") ? data : preview(data, rerun));
    return 0;
  } catch (e) {
    const usage = e instanceof Usage;
    print({
      code: usage ? "usage" : "runtime",
      message: e instanceof Error ? e.message : String(e),
      help: [usage ? help(cmd).usage : hint],
    });
    return usage ? 2 : 1;
  }
}
