import { Argument, Command, Option } from "commander";

type Spec = { summary: string; args: string; flags: string; example: string };

function spec(summary: string, details: Partial<Omit<Spec, "summary">> = {}): Spec {
  return { summary, args: "", flags: "", example: "", ...details };
}

const changes = "if-rev if-epoch dry-run tx-id";
const destructive = `${changes} force`;
const replace = spec("Replace the scene", {
  args: "JSON",
  flags: destructive,
  example: "scene.json --if-rev 2 --if-epoch E",
});

export const commands: Record<string, Spec> = {
  home: spec("Show engine identity and live boards"),
  list: spec("List boards", { flags: "fields", example: "--fields id,viewers" }),
  create: spec("Create a board"),
  archive: spec("Archive a board without erasing it"),
  unarchive: spec("Recover an archived board"),
  status: spec("Show revision and connected viewers"),
  describe: spec("Read the graph and open comments", { flags: "full" }),
  get: spec("Read an element", { args: "ID", flags: "full", example: "box" }),
  export: spec("Export the complete scene"),
  link: spec("Print the viewer address"),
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
  block: spec("Put a Mermaid block", {
    args: "put ID SOURCE",
    flags: changes,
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
  camera: spec("Move attached viewers", { args: "JSON", example: `'{"action":"fit"}'` }),
  screenshot: spec("Render without a viewer", { flags: "format out", example: "--format svg --out view.svg" }),
  doctor: spec("Diagnose the local service"),
  daemon: spec("Manage the local service", { args: "ACTION", example: "status" }),
  backup: spec("Back up local state", { args: "FILE", example: "boards.tar.gz" }),
};

export class Usage extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Usage(message);
}
export const local = new Set(["doctor", "daemon", "backup"]);
export const unscoped = new Set(["home", "list", ...local]);

const options: Record<string, [syntax: string, description: string]> = {
  help: ["-h, --help", "Show command help"],
  json: ["--json", "Print JSON instead of TOON"],
  target: ["--target <URL>", "Engine origin or full board link, overriding BOARD_URL and the local default"],
  board: ["--board <ID>", "Select a board or override BOARD"],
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
  format: ["--format <TYPE>", "Screenshot format (png by default, or svg)"],
  out: ["--out <FILE>", "Write the screenshot to a file"],
};

const argumentsHelp: Record<string, string> = {
  ID: "Element or block ID",
  JSON: "Inline JSON, a JSON file, or - for stdin",
  put: "The block action",
  SOURCE: "Inline Mermaid source or - for stdin",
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
  for (const name of words(spec.args)) {
    const argument = new Argument(`<${name}>`, argumentsHelp[name]).argParser((value: string) => {
      check(value.trim(), `Expected ${name}`);
      return value;
    });
    if (name === "put") argument.choices(["put"]);
    leaf.addArgument(argument);
  }
  for (const key of allowed(cmd, spec)) leaf.addOption(option(key));
  if (cmd === "home") leaf.usage("[command] [options]");
  return leaf;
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
      cmd === "screenshot" && "--format defaults to png.",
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
  if (!opts.help) leaf(cmd, spec).parse(["--", ...pos], { from: "user" });
  return { cmd, pos, opts };
}
