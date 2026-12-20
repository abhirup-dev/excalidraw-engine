import { afterAll, expect, test } from "bun:test";
import { decode } from "@toon-format/toon";
import { startEngine } from "./support/v2-engine.ts";
import { version } from "../package.json";
const engine = startEngine();
const origin = engine.url.replace("ws:", "http:").slice(0, -3);
afterAll(engine.stop);
async function run(args: string[], input = "", cli = "board", target = origin) {
  const proc = Bun.spawn([process.execPath, "cli/" + cli + ".ts", ...args], {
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
test("read-only home, scoped help, output formats and validation before IO", async () => {
  const home = await run([]);
  expect(home.code).toBe(0);
  expect(decode(home.text)).toMatchObject({ total: 0, boards: [], message: "No active boards" });
  let hits = 0;
  const trap = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      hits++;
      return Response.json({});
    },
  });
  try {
    for (const args of [
      ["add", "--board", "x"],
      ["get", "a", "--board", "x", "--dry-run"],
      ["unknown"],
      ["list", "--fields", "bad"],
      ["create", "--board"],
      ["wait", "--board", "a", "--since", "-1"],
      ["apply", "{}", "--board", "a"],
      ["clear", "--board", "a"],
    ]) {
      const r = await run([...args, "--json"], "", "board", trap.url.origin);
      expect(r.code).toBe(2);
      expect(r.err).toBe("");
      expect(JSON.parse(r.text)).toMatchObject({ code: "usage" });
    }
    const tx = JSON.stringify({ ifRev: 0, ops: [{ op: "delete", ids: ["box"] }] });
    for (const args of [
      ["delete", "box", "--if-rev", "0"],
      ["apply", tx],
    ]) {
      const r = await run([...args, "--board", "x", "--json"], "", "board", trap.url.origin);
      expect(r.code).toBe(2);
      expect(JSON.parse(r.text)).toMatchObject({ code: "usage" });
      expect(r.text).toContain("ifEpoch");
    }
    const h = await run(["update", "--help"], "", "board", trap.url.origin);
    expect(h.text).toContain("--if-rev");
    expect(h.text).not.toContain("--force");
    expect(hits).toBe(0);
  } finally {
    trap.stop(true);
  }
});
test("executable dry-run, conflicts, recovery and byte-clean legacy output", async () => {
  const scope = ["--board", "axi"];
  expect((await run(["create", ...scope])).code).toBe(0);
  const list = await run(["list", "--fields", "id", "--json"]);
  expect(JSON.parse(list.text).boards).toEqual([{ id: "axi" }]);
  const element = JSON.stringify({ id: "card", type: "rectangle", x: 0, y: 0 });
  const { epoch } = JSON.parse((await run(["describe", ...scope, "--json"])).text);
  const args = ["add", "-", ...scope, "--if-rev", "0", "--if-epoch", epoch, "--tx-id", "edit"];
  expect(decode((await run([...args, "--dry-run"], element)).text)).toMatchObject({ rev: 0, dryRun: true });
  expect(decode((await run(args, element)).text)).toMatchObject({ rev: 1, touched: ["card"] });
  const stale = await run(["delete", "card", ...scope, "--if-rev", "0", "--if-epoch", epoch, "--json"]);
  expect(stale.code).toBe(1);
  expect(JSON.parse(stale.text).code).toBe("precondition_failed");
  expect(stale.text).toContain("board describe --target " + origin + " --board axi");
  const apply = JSON.stringify({ ifRev: 1, ops: [{ op: "delete", ids: ["card"] }] });
  const preview = await run(["apply", apply, ...scope, "--if-epoch", epoch, "--dry-run", "--json"]);
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.text)).toMatchObject({ rev: 1, dryRun: true, touched: ["card"] });
  expect(decode((await run(["board", "status", ...scope], "", "excalidraw")).text)).toMatchObject({ rev: 1 });
  const longText = "alpha ".repeat(200);
  expect(
    (await run(["add", JSON.stringify({ type: "text", id: "long", x: 20, y: 40, text: longText }), ...scope])).code,
  ).toBe(0);
  const detail = await run(["get", "long", ...scope]);
  expect(detail.text).toContain("1200 characters total");
  expect(detail.text).toContain("--full");
  const expanded = await run(["get", "long", "--full", "--json", ...scope]);
  expect(JSON.parse(expanded.text).element.text).toBe(longText);
  const raw = await run(["canvas", "export", ...scope], "", "excalidraw");
  expect(raw.err).toBe("");
  expect(JSON.parse(raw.text).elements[0].id).toBe("card");
  const legacy = await run(
    ["canvas", "add", "-", ...scope],
    JSON.stringify([{ id: "next", type: "ellipse", x: 20, y: 20 }]),
    "excalidraw",
  );
  expect(legacy.code).toBe(0);
  expect(JSON.parse((await run(["get", "next", ...scope, "--json"])).text).rev).toBe(3);
});
test("version stays on the startup path and the CLI bundle excludes jsdom at startup", async () => {
  const start = performance.now();
  for (let i = 0; i < 3; i++) Bun.spawnSync([process.execPath, "-e", "console.log(1)"]);
  const floor = performance.now() - start;
  const probe = performance.now();
  for (const flag of ["-v", "-V", "--version"]) expect((await run([flag])).text.trim()).toBe(version);
  expect(performance.now() - probe).toBeLessThan(floor * 8);
  const inspect = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const {runBoard}=await import("./cli/commands.ts"); await runBoard(["list","--target","${origin}"]); if(Object.keys(require.cache).some(k=>k.includes("/jsdom/")))process.exit(9)`,
    ],
    { stdout: "ignore" },
  );
  expect(await inspect.exited).toBe(0);
  const build = await Bun.build({ entrypoints: ["cli/board.ts"], target: "bun", splitting: true });
  expect(build.success).toBe(true);
  const entry = build.outputs.find((o) => o.kind === "entry-point")!;
  expect(await entry.text()).not.toContain("jsdom");
});

test("default describe is a bounded graph with connections, labels and comment context", async () => {
  const element = {
    type: "arrow",
    id: "call",
    x: 10,
    y: 30,
    width: 60,
    height: 0,
    label: { text: "calls" },
    start: { id: "a" },
    end: { id: "b" },
    frameId: "system",
    fillStyle: "solid",
    versionNonce: 123,
  };
  const graph = {
    board: "test",
    epoch: "fixture",
    rev: 42,
    elements: Array.from({ length: 120 }, (_, i) => ({ ...element, id: "call-" + i })),
    comments: [
      {
        id: "discussion",
        ids: ["a"],
        resolved: false,
        created: 1,
        messages: [{ id: "m", created: 1, links: [], text: "Check the API" }],
      },
    ],
    blocks: [],
  };
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(graph) });
  try {
    const args = ["describe", "--board", "test"];
    const { text } = await run(args, "", "board", api.url.origin);
    expect(text.length).toBeLessThan(5000);
    expect(text).not.toContain("fillStyle");
    expect(text).toContain("--full");
    expect(text).toContain(api.url.origin);
    const data = decode(text) as { rev: number; total: number; elements: unknown[]; comments: unknown[] };
    expect(data.rev).toBe(42);
    expect(data.total).toBe(120);
    expect(data.elements[0]).toMatchObject({ label: "calls", start: "a", end: "b", frame: "system", x: 10, y: 30 });
    expect(data.comments[0]).toMatchObject({ latest: "Check the API" });
    expect(JSON.parse((await run([...args, "--json"], "", "board", api.url.origin)).text)).toEqual(graph);
    expect(decode((await run([...args, "--full"], "", "board", api.url.origin)).text)).toEqual(graph);
  } finally {
    api.stop(true);
  }
});

test("a stale epoch cannot clear a recovered board at the same revision or read its history", async () => {
  const call = (...args: string[]) => run([...args, "--board", "epoch-case", "--json"]);
  const { epoch } = JSON.parse((await call("create")).text);
  expect((await call("add", JSON.stringify({ id: "safe", type: "rectangle", x: 0, y: 0 }))).code).toBe(0);
  await call("archive");
  await call("unarchive");
  const stale = await fetch(origin + "/v2/boards/epoch-case/clear", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "stale", ifRev: 1, ifEpoch: epoch }),
  });
  expect(stale.status).toBe(409);
  for (const action of ["clear", "replace", "import", "restore-snapshot"]) {
    for (const guard of [{ ifRev: 1 }, { ifEpoch: epoch }]) {
      const response = await fetch(origin + "/v2/boards/epoch-case/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "incomplete-" + action, ...guard, elements: [], name: "before" }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "precondition_required" });
    }
  }
  expect((await call("clear", "--if-rev", "1")).code).toBe(2);
  expect((await call("clear", "--if-epoch", epoch)).code).toBe(2);
  const current = decode((await run(["describe", "--board", "epoch-case"])).text) as { epoch: string; rev: number };
  expect(current.rev).toBe(1);
  expect(current.epoch).toBeTruthy();
  expect(current.epoch).not.toBe(epoch);
  for (const cmd of ["changes", "wait"]) {
    const r = await call(cmd, "--since", "1", "--epoch", epoch);
    expect(JSON.parse(r.text).code).toBe("resync_required");
  }
  expect((await call("clear", "--if-rev", "1", "--if-epoch", epoch)).code).toBe(1);
  expect((await call("get", "safe")).code).toBe(0);
  expect((await call("clear", "--if-rev", "1", "--if-epoch", current.epoch)).code).toBe(0);
});

test("board canvas cannot bypass explicit creation via a legacy read or write", async () => {
  for (const args of [["status"], ["add", '{"id":"oops","type":"rectangle","x":1,"y":2}']]) {
    for (const cli of ["board", "excalidraw"]) {
      const result = await run(
        [...(cli === "board" ? [] : ["board"]), "canvas", ...args, "--board", "mistyped"],
        "",
        cli,
      );
      expect(result.code).toBe(2);
      expect(engine.boards.exists("mistyped")).toBe(false);
    }
  }
});

test("bare and canvas aliases accept legacy stdin patches and arrange flags, board retains v2 syntax", async () => {
  for (const prefix of [[], ["canvas"]]) {
    const board = prefix.length ? "prefixed" : "bare";
    const legacy = (args: string[], input = "") => run([...prefix, ...args, "--board", board], input, "excalidraw");
    const result = await legacy(
      ["apply", "-"],
      JSON.stringify({
        create: [
          { id: "a", type: "rectangle", x: 20, y: 0 },
          { id: "b", type: "rectangle", x: 40, y: 0 },
        ],
      }),
    );
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.text)).toMatchObject({ created: 2 });
    const aligned = await legacy(["arrange", "align", "--ids", "a,b", "--to", "left"]);
    expect(JSON.parse(aligned.text)).toMatchObject({ aligned: true, successCount: 2 });
    expect(engine.boards.read(board).shorthandElement("b").x).toBe(20);
    expect((await legacy(["apply", "-"], "{}")).code).toBe(2);
    const v2 = await run(
      ["board", "arrange", "-", "--board", board, "--json"],
      '[{"id":"a","x":19,"y":40}]',
      "excalidraw",
    );
    expect(v2.code).toBe(0);
    expect(engine.boards.read(board).shorthandElement("a").x).toBe(19);
  }
}, 15000);

test("legacy apply is atomic across create, update and delete on a v2 board", async () => {
  const scope = ["--board", "atomic"];
  await run(["create", ...scope]);
  const apply = (patch: object) => run(["canvas", "apply", "-", ...scope], JSON.stringify(patch), "excalidraw");
  const create = [
    { id: "a", type: "rectangle", x: 10, y: 10 },
    { id: "b", type: "rectangle", x: 20, y: 20 },
  ];
  expect((await apply({ create, update: [{ id: "missing", x: 20 }] })).code).not.toBe(0);
  expect(engine.boards.revision("atomic")?.rev).toBe(0);
  expect(engine.boards.read("atomic").shorthandElements()).toHaveLength(0);
  const result = await apply({ create, update: [{ id: "a", set: { x: 30 } }], delete: ["b"] });
  expect(result.code, result.err).toBe(0);
  expect(engine.boards.revision("atomic")?.rev).toBe(1);
  expect(engine.boards.read("atomic").shorthandElements()).toMatchObject([{ id: "a", x: 30 }]);
}, 15000);

test("both CLI grammars edit the same elements through shared operations", async () => {
  const scope = ["--board", "mixed"];
  const modern = (...args: string[]) => run([...args, ...scope, "--json"]);
  const old = (args: string[], input = "") => run(["canvas", ...args, ...scope], input, "excalidraw");
  await modern("create");
  const rect = { id: "r", type: "rectangle", x: 1, y: 2, width: 80, height: 60 };
  expect((await old(["add", "-"], JSON.stringify(rect))).code).toBe(0);
  expect((await modern("update", "r", '{"x":8}')).code).toBe(0);
  expect(JSON.parse((await old(["get", "r"])).text).x).toBe(8);
  expect((await old(["update", "r", "--set", '{"x":10}'])).code).toBe(0);
  expect(JSON.parse((await modern("get", "r")).text).element.x).toBe(10);
  expect((await old(["arrange", "lock", "--ids", "r,missing"])).code).not.toBe(0);
  expect(engine.boards.read("mixed").shorthandElement("r").locked).toBeFalsy();
  expect((await old(["delete", "r"])).code).toBe(0);
  expect((await modern("get", "r")).code).toBe(1);
  expect((await old(["import", "-", "--replace"], JSON.stringify({ elements: [rect] }))).code).toBe(0);
  expect((await modern("delete", "r")).code).toBe(0);
  expect(engine.boards.read("mixed").shorthandElements()).toHaveLength(0);
}, 20000);

test("the live skill leads a fresh CLI session from compact graph to one scoped detail", async () => {
  const skill = await Bun.file("skills/excalidraw-live/SKILL.md").text();
  const steps = skill.split("## Edit and verify")[1]!;
  expect(steps.match(/\x60(board describe[^\x60]*)\x60/)?.[1]).toBe("board describe");
  expect(steps).toContain("board get ID --full");
  const scope = ["--board", "discovery", "--target", origin];
  expect((await run(["create", ...scope])).code).toBe(0);
  expect(
    (
      await run([
        "add",
        JSON.stringify({ id: "first", type: "rectangle", x: 1, y: 2, width: 80, height: 40 }),
        ...scope,
      ])
    ).code,
  ).toBe(0);
  const graph = await run(["describe", ...scope]);
  expect(graph.text).toContain("first");
  expect(graph.text).not.toContain("versionNonce");
  const detail = await run(["get", "first", "--full", ...scope]);
  expect(detail.code).toBe(0);
  expect(detail.text).toContain("versionNonce");
});

test("invalid reads and mismatched receipts never look like successful commands", async () => {
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        type: "ack",
        board: "test",
        epoch: "e",
        rev: 2,
        id: "other",
        results: [],
        elements: [],
        blocks: [],
      }),
  });
  try {
    for (const args of [
      ["list"],
      ["describe", "--board", "test"],
      ["delete", "x", "--tx-id", "expected", "--board", "test"],
    ]) {
      const result = await run([...args, "--json"], "", "board", api.url.origin);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.text).code).toBe("runtime");
      if (args[0] === "delete") expect(result.text).toContain("Outcome unknown");
    }
  } finally {
    api.stop(true);
  }
});

test("partial label edits preserve bound text through preview and commit", async () => {
  const scope = ["--board", "label-edit", "--json"];
  const command = async (...args: string[]) => {
    const response = await run([...args, ...scope]);
    expect(response.code).toBe(0);
    return JSON.parse(response.text);
  };
  await command("create");
  await command(
    "add",
    JSON.stringify({
      id: "box",
      type: "rectangle",
      x: 0,
      y: 0,
      text: "Keep me",
      fontFamily: "helvetica",
      fontSize: 22,
    }),
  );
  const label = async () => (await command("get", "box")).element.label;
  const edit = ["update", "box", '{"label":{"fontFamily":3}}'];
  const preview = await command(...edit, "--dry-run");
  expect(await label()).toMatchObject({ text: "Keep me", fontSize: 22, fontFamily: 2 });
  await command(...edit);
  const expected = { text: "Keep me", fontSize: 22, fontFamily: 3 };
  expect(await label()).toMatchObject(expected);
  expect(preview.elements).toContainEqual(expect.objectContaining(expected));
  await command("update", "box", '{"label":null}');
  expect(await label()).toBeUndefined();
});
