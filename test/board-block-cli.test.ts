import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { startEngine } from "./support/v2-engine.ts";

const engine = startEngine();
const origin = engine.origin;
afterAll(engine.stop);

async function run(args: string[], input = "", target = origin) {
  const proc = Bun.spawn([process.execPath, "cli/board.ts", ...args], {
    env: {
      ...process.env,
      BOARD_URL: target,
      BOARD: "",
      EXCALIDRAW_BOARD: "",
      HC_TERMINAL_ID: "",
      CANVAS_SIDECAR_PORT: String(engine.server.port),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input) proc.stdin.write(input);
  proc.stdin.end();
  const [text, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { text, err, code };
}

function invalidBlockCases(dir: string, emptyFile: string): [string[], string?][] {
  return [
    [["block"]],
    [["block", "bogus", "flow"]],
    [["block", "list", "extra"]],
    [["block", "list", "--dry-run"]],
    [["block", "list", "--at", "10,20"]],
    [["block", "list", "--expect-source", "flowchart LR; A-->B"]],
    [["block", "get"]],
    [["block", "get", "flow", "extra"]],
    [["block", "get", "bad id"]],
    [["block", "get", "flow", "--dry-run"]],
    [["block", "source"]],
    [["block", "source", "flow", "extra"]],
    [["block", "source", "flow", "--full"]],
    [["block", "source", "flow", "--at", "1,2"]],
    [["block", "put", "flow"]],
    [["block", "put", "bad id", "flowchart LR; A-->B"]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--full"]],
    [["block", "put", "flow", "-", "--expect-source", "-"]],
    [["block", "put", "flow", join(dir, "missing.mmd")]],
    [["block", "put", "flow", dir]],
    [["block", "put", "flow", emptyFile]],
    [["block", "put", "flow", "-"], "   \n"],
    [["block", "put", "flow", "flowchart LR; A-->B", "--at", "bad"]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--at", "10"]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--at", "10,"]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--at", "10,NaN"]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--at", "10,Infinity"]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--expect-source", join(dir, "missing-expected.mmd")]],
    [["block", "put", "flow", "flowchart LR; A-->B", "--if-rev", "0"]],
    [["block", "move", "flow"]],
    [["block", "move", "flow", "extra", "--at", "1,2"]],
    [["block", "move", "flow", "--at", "1,2", "--expect-source", "flowchart LR; A-->B"]],
    [["block", "move", "flow", "--at", "1,bad"]],
    [["block", "detach"]],
    [["block", "detach", "flow", "extra"]],
    [["block", "detach", "flow", "--at", "1,2"]],
    [["block", "detach", "flow", "--expect-source", "flowchart LR; A-->B"]],
    [["block", "remove"]],
    [["block", "remove", "flow", "extra"]],
    [["block", "remove", "flow", "--at", "1,2"]],
  ];
}

test("block CLI validates subcommands, flags, positions and source files before network IO", async () => {
  let hits = 0;
  const trap = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      hits++;
      return Response.json({});
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "board-block-invalid-"));
  const emptyFile = join(dir, "empty.mmd");
  writeFileSync(emptyFile, "   \n");
  try {
    for (const [args, stdin = ""] of invalidBlockCases(dir, emptyFile)) {
      const res = await run([...args, "--board", "blk", "--json"], stdin, trap.url.origin);
      expect(res.code, `args=${JSON.stringify(args)} out=${res.text}`).toBe(2);
      expect(res.err).toBe("");
      expect(JSON.parse(res.text)).toMatchObject({ code: "usage" });
    }
    const helpJson = await run(["block", "--help", "--json"], "", trap.url.origin);
    const helpToon = await run(["block", "--help"], "", trap.url.origin);
    expect(helpJson.code).toBe(0);
    expect(helpToon.code).toBe(0);
    expect(decode(helpToon.text)).toEqual(JSON.parse(helpJson.text));
    expect(helpJson.text).toContain("--at <X,Y>");
    expect(helpJson.text).toContain("--expect-source <SOURCE>");
    expect(hits).toBe(0);
  } finally {
    trap.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("block put, list, get, source and move preserve edits and support file, stdin and dry-run", async () => {
  const scope = ["--board", "blk-lifecycle"];
  expect((await run(["create", ...scope])).code).toBe(0);
  expect(decode((await run(["block", "list", ...scope])).text)).toMatchObject({ total: 0, blocks: [] });

  const sourceA = "flowchart LR\nA[Gateway] --> B[Cache]";
  const dir = mkdtempSync(join(tmpdir(), "board-block-life-"));
  try {
    const fileA = join(dir, "flow-a.mmd");
    writeFileSync(fileA, sourceA);

    const preview = await run(["block", "put", "routing", fileA, "--at", "80,100", "--dry-run", "--json", ...scope]);
    expect(preview.code, preview.text).toBe(0);
    expect(JSON.parse(preview.text)).toMatchObject({
      dryRun: true,
      rev: 0,
      status: "created",
      block: { id: "routing", x: 80, y: 100, source: sourceA },
    });
    expect(JSON.parse((await run(["block", "list", "--json", ...scope])).text).blocks).toEqual([]);

    const putArgs = ["block", "put", "routing", fileA, "--at", "80,100", "--tx-id", "blk-put-1", "--json", ...scope];
    const created = JSON.parse((await run(putArgs)).text);
    expect(created).toMatchObject({
      board: "blk-lifecycle",
      rev: 1,
      tx: "blk-put-1",
      duplicate: false,
      status: "created",
      block: { id: "routing", x: 80, y: 100, source: sourceA },
    });
    expect(JSON.parse((await run(putArgs)).text)).toMatchObject({ rev: 1, tx: "blk-put-1", duplicate: true });

    expect(decode((await run(["block", "list", ...scope])).text)).toMatchObject({
      total: 1,
      blocks: [{ id: "routing", x: 80, y: 100, elements: created.block.members.length }],
    });
    expect(decode((await run(["block", "list", "--full", ...scope])).text)).toMatchObject({
      blocks: [{ id: "routing", source: sourceA, x: 80, y: 100 }],
    });
    expect(JSON.parse((await run(["block", "get", "routing", "--json", ...scope])).text)).toMatchObject({
      block: { id: "routing", source: sourceA, x: 80, y: 100, members: created.block.members },
    });
    expect((await run(["block", "source", "routing", ...scope])).text).toBe(sourceA);
    expect(JSON.parse((await run(["block", "source", "routing", "--json", ...scope])).text)).toMatchObject({
      id: "routing",
      source: sourceA,
    });

    const anchor = created.block.members.find((id: string) => id.endsWith(":A"));
    expect((await run(["update", anchor, '{"strokeColor":"#d000ff"}', ...scope])).code).toBe(0);
    expect(JSON.parse((await run(["block", "put", "routing", "-", "--json", ...scope], sourceA)).text)).toMatchObject({
      status: "unchanged",
      block: { id: "routing", x: 80, y: 100 },
    });
    expect(
      JSON.parse((await run(["block", "put", "routing", "-", "--at", "120,-35", "--json", ...scope], sourceA)).text),
    ).toMatchObject({ status: "moved", block: { id: "routing", x: 120, y: -35 } });
    expect(JSON.parse((await run(["block", "move", "routing", "--at", "-250,60", "--json", ...scope])).text)).toMatchObject({
      block: { id: "routing", x: -250, y: 60 },
    });
    expect(JSON.parse((await run(["block", "move", "routing", "--at=-40,-20", "--json", ...scope])).text)).toMatchObject({
      block: { id: "routing", x: -40, y: -20 },
    });
    expect(JSON.parse((await run(["get", anchor, "--json", ...scope])).text).element.strokeColor).toBe("#d000ff");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("block --expect-source and revision guards reject stale writes", async () => {
  const scope = ["--board", "blk-guards"];
  expect((await run(["create", ...scope])).code).toBe(0);
  const sourceA = "flowchart LR\nA[Gateway] --> B[Cache]";
  const sourceB = "flowchart LR\nA[Gateway] --> B[Database]";
  const dir = mkdtempSync(join(tmpdir(), "board-block-guard-"));
  try {
    const fileA = join(dir, "flow-a.mmd");
    const saved = join(dir, "before.mmd");
    writeFileSync(fileA, sourceA);
    expect((await run(["block", "put", "routing", fileA, "--at", "10,20", ...scope])).code).toBe(0);

    const raw = await run(["block", "source", "routing", ...scope]);
    expect(raw.text).toBe(sourceA);
    writeFileSync(saved, raw.text);

    const updated = await run(
      ["block", "put", "routing", "-", "--expect-source", saved, "--json", ...scope],
      sourceB,
    );
    expect(updated.code, updated.text).toBe(0);
    expect(JSON.parse(updated.text)).toMatchObject({ status: "updated", block: { id: "routing", source: sourceB } });

    for (const [args, stdin] of [
      [["block", "put", "routing", fileA, "--expect-source", saved, "--json", ...scope], ""],
      [["block", "put", "routing", fileA, "--expect-source", sourceA, "--json", ...scope], ""],
      [["block", "put", "routing", fileA, "--expect-source", "-", "--json", ...scope], sourceA],
    ] as const) {
      const stale = await run([...args], stdin);
      expect(stale.code).toBe(1);
      expect(JSON.parse(stale.text)).toMatchObject({
        code: "conflict",
        message: expect.stringContaining("source changed"),
        help: [expect.stringContaining("board block get routing")],
      });
    }
    expect((await run(["block", "source", "routing", ...scope])).text).toBe(sourceB);

    const current = JSON.parse((await run(["status", "--json", ...scope])).text) as { rev: number; epoch: string };
    const staleGuard = ["--if-rev", String(current.rev - 1), "--if-epoch", current.epoch, "--json", ...scope];
    for (const args of [
      ["block", "put", "routing", fileA, ...staleGuard],
      ["block", "move", "routing", "--at", "0,0", ...staleGuard],
      ["block", "detach", "routing", ...staleGuard],
      ["block", "remove", "routing", ...staleGuard],
    ]) {
      const res = await run(args);
      expect(res.code).toBe(1);
      expect(JSON.parse(res.text)).toMatchObject({ code: "precondition_failed" });
    }
    expect(JSON.parse((await run(["block", "list", "--json", ...scope])).text).blocks).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("block detach preserves native shapes and block remove deletes members", async () => {
  const scope = ["--board", "blk-detach"];
  expect((await run(["create", ...scope])).code).toBe(0);

  const first = JSON.parse(
    (await run(["block", "put", "routing", "flowchart LR\nA[Gateway] --> B[Cache]", "--json", ...scope])).text,
  );
  const members = first.block.members as string[];
  const anchor = members.find((id) => id.endsWith(":A"));
  expect(anchor).toBeDefined();
  if (!anchor) throw new Error("Missing anchor element");

  const detached = await run([
    "block",
    "detach",
    "routing",
    "--if-rev",
    String(first.rev),
    "--if-epoch",
    first.epoch,
    "--json",
    ...scope,
  ]);
  expect(detached.code, detached.text).toBe(0);
  expect(JSON.parse(detached.text)).toMatchObject({ detached: true });
  expect(JSON.parse((await run(["block", "list", "--json", ...scope])).text).blocks).toEqual([]);
  expect(JSON.parse((await run(["block", "get", "routing", "--json", ...scope])).text)).toMatchObject({
    code: "not_found",
  });

  const described = JSON.parse((await run(["describe", "--json", ...scope])).text);
  const liveIds = new Set(described.elements.map((el: { id: string }) => el.id));
  for (const id of members) expect(liveIds.has(id)).toBe(true);
  expect((await run(["update", anchor, '{"x":500}', ...scope])).code).toBe(0);
  expect(JSON.parse((await run(["get", anchor, "--json", ...scope])).text).element.x).toBe(500);

  const second = JSON.parse(
    (
      await run([
        "block",
        "put",
        "auth",
        "sequenceDiagram\nparticipant API\nparticipant Auth\nAPI->>Auth: Validate",
        "--at",
        "400,20",
        "--json",
        ...scope,
      ])
    ).text,
  );
  const authMembers = second.block.members as string[];
  const removed = await run(["block", "remove", "auth", "--json", ...scope]);
  expect(removed.code, removed.text).toBe(0);
  expect(JSON.parse(removed.text)).toMatchObject({ detached: false });
  expect(JSON.parse((await run(["block", "list", "--json", ...scope])).text).blocks).toEqual([]);
  const afterRemove = new Set(
    JSON.parse((await run(["describe", "--json", ...scope])).text).elements.map((el: { id: string }) => el.id),
  );
  for (const id of authMembers) expect(afterRemove.has(id)).toBe(false);
  expect(afterRemove.has(anchor)).toBe(true);
});

test("block get truncates long Mermaid source unless --full or --json is set", async () => {
  const scope = ["--board", "blk-long"];
  expect((await run(["create", ...scope])).code).toBe(0);
  const nodes = Array.from(
    { length: 30 },
    (_, i) => `N${i}[ServiceNode${String(i).padStart(2, "0")}_LongDescription] --> N${i + 1}[Next${i + 1}]`,
  ).join("\n");
  const longSource = `flowchart TD\n${nodes}`;
  expect(longSource.length).toBeGreaterThan(800);

  const put = await run(["block", "put", "big", "-", "--json", ...scope], longSource);
  expect(put.code, put.text).toBe(0);

  const compact = await run(["block", "get", "big", ...scope]);
  expect(compact.code).toBe(0);
  expect(compact.text).toContain("characters total");
  expect(compact.text).toContain("--full");

  const full = await run(["block", "get", "big", "--full", ...scope]);
  expect(full.code).toBe(0);
  expect(decode(full.text)).toMatchObject({ block: { id: "big", source: longSource } });

  const raw = await run(["block", "source", "big", ...scope]);
  expect(raw.code).toBe(0);
  expect(raw.text).toBe(longSource);
});

test("invalid engine responses for block commands fail as runtime errors", async () => {
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ board: "test", epoch: "e", rev: 1, blocks: "bad", block: { id: "wrong" } }),
  });
  try {
    for (const args of [
      ["block", "list"],
      ["block", "get", "flow"],
      ["block", "source", "flow"],
      ["block", "detach", "flow"],
    ]) {
      const res = await run([...args, "--board", "test", "--json"], "", api.url.origin);
      expect(res.code).toBe(1);
      expect(JSON.parse(res.text)).toMatchObject({ code: "runtime" });
    }
  } finally {
    api.stop(true);
  }
});
