import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { parse, Usage } from "../cli/grammar.ts";
import { version } from "../package.json";

const entry = fileURLToPath(new URL("../cli/board.ts", import.meta.url));
const cli = (args: string[]) => Bun.spawnSync([process.execPath, entry, ...args]);

test("options may appear before, between or after arguments and preserve text values", () => {
  const result = parse(["--board=001", "update", "001", "--if-rev", "001", "-", "--tx-id=key=value", "--json"]);
  expect(result).toEqual({
    cmd: "update",
    pos: ["001", "-"],
    opts: { board: "001", "if-rev": "001", "tx-id": "key=value", json: "true" },
  });
  expect(parse(["block", "put", "001", "-"]).pos).toEqual(["put", "001", "-"]);
  expect(parse(["reply", "001", "--", "--json"])).toEqual({
    cmd: "reply",
    pos: ["001", "--json"],
    opts: {},
  });
  expect(parse(["--board=001", "open"])).toEqual({ cmd: "open", pos: [], opts: { board: "001" } });
  expect(parse(["--full", "comments"]).opts.full).toBe("true");
});

test.each([
  [["--board=a", "get", "001", "--board", "b"], "Duplicate --board"],
  [["--json", "open", "--json"], "Duplicate --json"],
  [["-h", "open", "--help"], "Duplicate --help"],
  [["--board", "--json", "open"], "Missing value for --board"],
  [["open", "--board"], "argument missing"],
  [["open", "--board="], "Missing value for --board"],
  [["open", "--json=true"], "Unknown option --json=true"],
  [["open", "extra"], "too many arguments"],
  [["reply", "thread"], "missing required argument 'TEXT'"],
  [["reply", "thread", " "], "Expected TEXT"],
  [["reply", "thread", "hi", "--full"], "Unknown --full for reply"],
  [["--target=http://localhost", "doctor"], "Unknown --target for doctor"],
  [["--board=demo", "list"], "Unknown --board for list"],
  [["block", "unknown", "flow"], "Allowed choices are list, get, source, put, move, detach, remove"],
  [["block", "get", "flow", "-"], "Expected block get ID"],
  [["no-such-command"], "Unknown command no-such-command"],
] as const)("rejects invalid argv %p", (args, message) => {
  expect(() => parse([...args])).toThrow(Usage);
  expect(() => parse([...args])).toThrow(message);
});

test("command help is structured identically as JSON and TOON", () => {
  const json = cli(["--json", "help", "reply"]);
  const toon = cli(["-h", "reply"]);

  expect(json.exitCode).toBe(0);
  expect(toon.exitCode).toBe(0);
  expect(json.stderr.toString() + toon.stderr.toString()).toBe("");

  const help = JSON.parse(json.stdout.toString());
  expect(decode(toon.stdout.toString())).toEqual(help);
  expect(help).toMatchObject({
    usage: "board reply [options] <THREAD> <TEXT>",
    arguments: [{ name: "THREAD" }, { name: "TEXT" }],
    examples: [
      "board reply thread-id 'Looks good' --if-epoch E --board demo",
      "board reply thread-id 'Looks good' --if-epoch E --board demo --json",
    ],
  });
  expect(help.options.map(({ flags }: { flags: string }) => flags)).toEqual([
    "-h, --help",
    "--json",
    "--target <URL>",
    "--board <ID>",
    "--if-epoch <ID>",
  ]);
});

test("usage failures and the version shortcut keep stdout byte-clean", () => {
  const invalid = cli(["open", "--json", "extra"]);
  expect(invalid.exitCode).toBe(2);
  expect(invalid.stderr.toString()).toBe("");
  expect(JSON.parse(invalid.stdout.toString())).toMatchObject({ code: "usage" });

  const info = cli(["--version"]);
  expect(info.exitCode).toBe(0);
  expect(info.stderr.toString()).toBe("");
  expect(info.stdout.toString()).toBe(`${version}\n`);
});
