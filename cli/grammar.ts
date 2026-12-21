import { Argument, Command, Option } from "commander";
import { isBlockId } from "../src/protocol/blocks.ts";

type Spec = { summary: string; args: string; flags: string; example: string };

function spec(summary: string, details: Partial<Omit<Spec, "summary">> = {}): Spec {
  return { summary, args: "", flags: "", example: "", ...details };
}

const changes = "if-rev if-epoch dry-run tx-id";
const destructive = `${changes} force`;
const blockActions = ["list", "get", "source", "put", "move", "detach", "remove"] as const;
const blockAllowedFlags: Record<(typeof blockActions)[number], readonly string[]> = {
  list: ["help", "json", "target", "board", "full"],
  get: ["help", "json", "target", "board", "full"],
  source: ["help", "json", "target", "board"],
  put: ["help", "json", "target", "board", "if-rev", "if-epoch", "dry-run", "tx-id", "at", "expect-source"],
  move: ["help", "json", "target", "board", "if-rev", "if-epoch", "dry-run", "tx-id", "at"],
  detach: ["help", "json", "target", "board", "if-rev", "if-epoch", "dry-run", "tx-id"],
  remove: ["help", "json", "target", "board", "if-rev", "if-epoch", "dry-run", "tx-id"],
};
const replace = spec("Replace the scene", {
  args: "JSON",
  flags: destructive,
  example: "scene.json --if-rev 2 --if-epoch E",
});

export const commands: Record<string, Spec> = {
  mermaid: spec("Convert a local Mermaid file or stdin to an editable scene, PNG or SVG offline", {
    args: "FILE",
    flags: "out format theme scale padding transparent elbow font-size",
    example: "diagram.mmd --out diagram.excalidraw",
  }),
  render: spec("Render a local Excalidraw scene or stdin offline", {
    args: "FILE",
    flags: "out format theme scale padding transparent frame-id all-frames",
    example: "scene.excalidraw --out scene.png",
  }),
  home: spec("Show engine identity and live boards"),
  list: spec("List boards", { flags: "fields", example: "--fields id,viewers" }),
  create: spec("Create a board"),
  archive: spec("Archive a board without erasing it"),
  unarchive: spec("Recover an archived board"),
  status: spec("Show revision and connected viewers for --board ID or a board link"),
  describe: spec("Read the graph and open comments", { flags: "full" }),
  get: spec("Read an element", { args: "ID", flags: "full", example: "box" }),
  export: spec("Export the complete scene"),
  link: spec("Print the viewer address", { flags: "share" }),
  open: spec("Open the board in a browser"),
  comments: spec("List comment threads", { flags: "full", example: "--full" }),
  comment: spec("Start a thread on an element", {
    args: "ID TEXT",
    flags: "if-epoch",
    example: "box 'Check spacing' --if-epoch E",
  }),
  reply: spec("Reply to a comment thread", {
    args: "THREAD TEXT",
    flags: "if-epoch",
    example: "thread-id 'Looks good' --if-epoch E",
  }),
  log: spec("List changes by author", { flags: "since full", example: "--since 0" }),
  changes: spec("Read changes after a revision", { flags: "since epoch full", example: "--since 0" }),
  wait: spec("Wait for changes", { flags: "since epoch timeout full", example: "--since 0 --timeout 30000" }),
  add: spec("Add one shorthand element or an atomic array", {
    args: "JSON",
    flags: changes,
    example: `'{"id":"box","type":"rectangle","x":0,"y":0}'`,
  }),
  annotate: spec(
    "Place a screenshot and editable overlays together. Use add shorthand (text, startElementId, endElementId) or label.text, start.id and end.id. Overlay coordinates are relative to the displayed image origin in board units.",
    {
      args: "FILE JSON",
      flags: changes,
      example: `capture.png '{"id":"shot","x":0,"y":0,"width":800,"height":600,"overlays":[{"type":"ellipse","x":20,"y":30,"width":90,"height":60}]}'`,
    },
  ),
  upload: spec("Upload an image and return its fileId for board image", { args: "FILE", example: "capture.png" }),
  image: spec("Place an uploaded image", {
    args: "JSON",
    flags: changes,
    example: `'{"id":"pic","type":"image","fileId":"photo","x":0,"y":0,"width":100,"height":100}'`,
  }),
  update: spec("Update fields", { args: "ID JSON", flags: changes, example: `box '{"x":120}'` }),
  delete: spec("Delete an element", { args: "ID", flags: changes, example: "box" }),
  arrange: spec("Position elements together", {
    args: "JSON",
    flags: changes,
    example: `'[{"id":"box","x":10,"y":10}]'`,
  }),
  block: spec("Manage Mermaid blocks", {
    args: "OP [ID] [SOURCE]",
    flags: `${changes} at expect-source full`,
    example: `put flow 'flowchart LR; A-->B'`,
  }),
  apply: spec("Apply a canonical transaction", { args: "JSON", flags: changes, example: "tx.json" }),
  snapshot: spec("Save a named checkpoint", { args: "NAME", flags: changes, example: "before" }),
  restore: spec("Restore a checkpoint", {
    args: "NAME",
    flags: destructive,
    example: "before --if-rev 2 --if-epoch E",
  }),
  clear: spec("Clear the board", { flags: destructive, example: "--if-rev 2 --if-epoch E" }),
  import: replace,
  replace,
  camera: spec("Move attached viewers. Focus with ids or x, y, width, height", {
    args: "JSON",
    example: `'{"action":"fit"}'`,
  }),
  capture: spec("Check a live scene and optionally save its PNG or SVG without a viewer", {
    flags: "out format theme region scale ids frame-id group full strict",
    example: "--region 0,0,800,600 --out review.png",
  }),
  screenshot: spec("Render without a viewer", {
    flags: "format out theme region scale",
    example: "--format png --theme dark --region 0,0,400,300 --scale 2 --out view.png",
  }),
  doctor: spec("Diagnose the local service"),
  daemon: spec("Manage the local service (install, run, start, stop, restart, status)", { args: "ACTION", example: "status" }),
  "restore-backup": spec("Restore local state while the service is stopped", { args: "FILE", example: "boards.tar.gz" }),
  "export-store": spec("Read a local board from SQLite without starting the service", { args: "ID [FILE]", example: "demo board.excalidraw" }),
  backup: spec("Back up local state", { args: "FILE", example: "boards.tar.gz" }),
};

export class Usage extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Usage(message);
}
export const local = new Set(["mermaid", "render", "doctor", "daemon", "backup", "restore-backup", "export-store"]);
export const unscoped = new Set(["home", "list", ...local]);

const options: Record<string, [syntax: string, description: string]> = {
  help: ["-h, --help", "Show command help"],
  json: ["--json", "Print JSON instead of TOON"],
  target: ["--target <URL>", "Engine origin or full board link, overriding BOARD_URL and the local default"],
  board: ["--board <ID>", "Select a board or override BOARD"],
  share: ["--share", "Use the running engine’s advertised address for a loopback target"],
  fields: ["--fields <NAMES>", "Comma-separated list of fields (id,elements,viewers)"],
  full: ["--full", "Show the full response without truncation"],
  since: ["--since <N>", "Read changes after revision N"],
  epoch: ["--epoch <ID>", "Read changes in this board epoch"],
  timeout: ["--timeout <MS>", "Wait up to this many milliseconds (default 30000, maximum 60000)"],
  "if-rev": ["--if-rev <N>", "Apply only at this board revision"],
  "if-epoch": ["--if-epoch <ID>", "Apply only in this board epoch"],
  "dry-run": ["--dry-run", "Preview the transaction without saving it"],
  "tx-id": ["--tx-id <ID>", "Set the transaction ID (default is a fresh UUID)"],
  force: ["--force", "Replace board state without a revision guard"],
  at: ["--at <X,Y>", "Place or move a Mermaid block at x,y"],
  "expect-source": ["--expect-source <SOURCE>", "Update only if the block source matches text, a file, or - for stdin"],
  theme: ["--theme <THEME>", "Light or dark"],
  ids: ["--ids <IDS>", "Isolate comma-separated element IDs and their bound labels"],
  group: ["--group <ID>", "Isolate a group including nested members"],
  strict: ["--strict", "Exit 1 for findings or an empty selection"],
  region: ["--region <X,Y,W,H>", "Crop to canvas coordinates x,y,w,h"],
  scale: ["--scale <N>", "Output scale"],
  padding: ["--padding <N>", "Padding in pixels"],
  transparent: ["--transparent", "Omit the background"],
  elbow: ["--elbow", "Use elbow connectors"],
  "font-size": ["--font-size <N>", "Mermaid text size"],
  "frame-id": ["--frame-id <ID>", "Render a single frame"],
  "all-frames": ["--all-frames", "Render each frame into the output directory"],
  format: ["--format <TYPE>", "Output format (png, svg, or excalidraw for mermaid)"],
  out: ["--out <FILE>", "Write output to a file"],
};

const argumentsHelp: Record<string, string> = {
  ID: "Element or block ID",
  JSON: "Inline JSON, a JSON file, or - for stdin",
  OP: "Block action (list, get, source, put, move, detach or remove)",
  SOURCE: "Inline Mermaid source, a file path, or - for stdin",
  NAME: "Checkpoint name",
  ACTION: "Service action (start, stop, restart or status)",
  FILE: "Local file path",
  THREAD: "Comment thread ID",
  TEXT: "Comment or reply text",
};

const words = (s: string) => s.split(" ").filter(Boolean);

function commandSpec(cmd: string) {
  const spec = Object.hasOwn(commands, cmd) && commands[cmd];
  check(spec, `Unknown command ${cmd}. Choose ${Object.keys(commands).join(", ")}`);
  return spec;
}

function allowed(cmd: string, spec: Spec) {
  return [
    "help",
    "json",
    ...(!local.has(cmd) ? ["target"] : []),
    ...(!unscoped.has(cmd) ? ["board"] : []),
    ...words(spec.flags),
  ];
}

function command(name: string) {
  return new Command(name)
    .helpOption(false)
    .exitOverride((error) => {
      throw new Usage(error.message.replace(/^error: /, ""));
    })
    .configureOutput({ writeOut: () => {}, writeErr: () => {} });
}

function option(key: string) {
  const declaration = options[key];
  if (!declaration) throw new Error(`No option declaration for ${key}`);
  const [syntax, description] = declaration;
  const flag = new Option(syntax, description);
  return flag.argParser((value: string | undefined, previous: string | undefined) => {
    check(previous === undefined, `Duplicate --${key}`);
    if (flag.isBoolean()) return "true";
    check(value && !value.startsWith("--") && value !== "-h", `Missing value for --${key}`);
    return value;
  });
}

function leaf(cmd: string, spec: Spec) {
  const leaf = command(cmd === "home" ? "board" : `board ${cmd}`).description(spec.summary);
  for (const token of words(spec.args)) {
    const optional = token.startsWith("[") && token.endsWith("]");
    const name = optional ? token.slice(1, -1) : token;
    const argument = new Argument(optional ? `[${name}]` : `<${name}>`, argumentsHelp[name]).argParser(
      (value: string) => {
        check(value.trim(), `Expected ${name}`);
        return value;
      },
    );
    if (name === "OP") argument.choices([...blockActions]);
    leaf.addArgument(argument);
  }
  for (const key of allowed(cmd, spec)) leaf.addOption(option(key));
  if (cmd === "home") leaf.usage("[command] [options]");
  return leaf;
}

function validateBlock(pos: string[], opts: Record<string, string>) {
  const action = pos[0] as (typeof blockActions)[number];
  const valid = blockAllowedFlags[action];
  for (const key of Object.keys(opts))
    check(
      valid.includes(key),
      `Unknown --${key} for block ${action}. Valid options ${valid.map((f) => `--${f}`).join(" ")}`,
    );
  if (action === "list") {
    check(pos.length === 1, "Too many arguments for block list");
    return;
  }
  if (action === "put") {
    check(pos.length === 3, "Expected block put ID SOURCE");
    check(isBlockId(pos[1]), "Use a block ID of up to 64 letters, digits, hyphens or underscores");
    check(!(pos[2] === "-" && opts["expect-source"] === "-"), "Cannot read both SOURCE and --expect-source from stdin");
    return;
  }
  check(pos.length === 2, `Expected block ${action} ID`);
  check(isBlockId(pos[1]), "Use a block ID of up to 64 letters, digits, hyphens or underscores");
  if (action === "move") check(opts.at !== undefined, "Expected --at x,y for block move");
}

export function help(cmd: string) {
  const spec = commandSpec(cmd);
  const definition = leaf(cmd, spec);
  const formatter = definition.createHelp();
  const example = ["board", cmd === "home" ? "list" : cmd, spec.example, !unscoped.has(cmd) && "--board demo"]
    .filter(Boolean)
    .join(" ");
  return {
    summary: formatter.commandDescription(definition),
    usage: formatter.commandUsage(definition),
    options: formatter.visibleOptions(definition).map((option) => ({
      flags: formatter.optionTerm(option),
      description: formatter.optionDescription(option),
    })),
    ...(definition.registeredArguments.length
      ? {
          arguments: formatter.visibleArguments(definition).map((argument) => ({
            name: formatter.argumentTerm(argument),
            description: formatter.argumentDescription(argument),
          })),
        }
      : {}),
    defaults: [
      "TOON stdout by default. Use --json for JSON.",
      !local.has(cmd) && "Use --target URL or BOARD_URL to override the local engine.",
      !unscoped.has(cmd) && "Select a board with --board ID or BOARD.",
      spec.args.includes("JSON") && "JSON accepts inline data, a file or - for stdin.",
      cmd === "wait" && "--timeout defaults to 30000 milliseconds.",
      cmd === "capture" &&
        "Check the whole board or choose one of --ids, --group, --frame-id, --region. Add --out FILE.png or FILE.svg for an image. --full lists every finding.",
      cmd === "screenshot" && "--format defaults to png, --theme defaults to light, --scale defaults to 1.",
      cmd === "block" &&
        "block list/get/source read blocks; put/move/detach/remove write. SOURCE and --expect-source accept inline Mermaid, a file or - for stdin. block source prints raw Mermaid by default.",
      spec.flags.includes("if-rev") &&
        "--if-rev N requires --if-epoch E from the same read. --dry-run previews without saving. --tx-id ID defaults to a fresh UUID.",
    ].filter(Boolean),
    examples: [example, `${example} --json`],
    ...(cmd === "home" ? { commands: Object.keys(commands) } : {}),
  };
}

export function parse(args: string[]) {
  // Parse the union of options so a command and its arguments can follow any flag.
  // Validate the resulting options against the selected command before dispatch.
  const parser = command("board");
  for (const key of Object.keys(options)) parser.addOption(option(key));
  const { operands, unknown } = parser.parseOptions(args);
  check(!unknown.length, `Unknown option ${unknown[0]}`);

  const pos = operands.slice();
  const verb = pos.shift();
  const helpCommand = verb === "help";
  const cmd = (helpCommand ? pos.shift() : verb) ?? "home";
  const spec = commandSpec(cmd);

  const valid = allowed(cmd, spec);
  const opts: Record<string, string> = Object.create(null);
  for (const flag of parser.options) {
    const value = parser.getOptionValue(flag.attributeName());
    if (value === undefined) continue;
    const key = flag.name();
    check(valid.includes(key), `Unknown --${key} for ${cmd}. Valid options ${valid.map((f) => `--${f}`).join(" ")}`);
    opts[key] = value;
  }
  if (helpCommand) {
    check(!pos.length, "Expected board help [command]");
    opts.help = "true";
  }
  if (!opts.help) {
    leaf(cmd, spec).parse(["--", ...pos], { from: "user" });
    if (cmd === "block") validateBlock(pos, opts);
  }
  return { cmd, pos, opts };
}
