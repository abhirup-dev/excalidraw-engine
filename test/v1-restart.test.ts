// v1 agent operations behave the same after an engine restart (eng-2xt.3.30): the raw model is a projection of the
// store, so a board loaded from the store shows generated labels as `label` shorthand, arrows' `start`/`end` on REST
// reads, and the same elements as before the restart.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { handle } from "../src/board/http.ts";
import { openDatabase } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { withSeeds } from "../src/sidecar/seeds.ts";

const root = mkdtempSync(join(tmpdir(), "v1-restart-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const convert = (raw: Parameters<typeof withSeeds>[0]) => prepareElements(withSeeds(raw));

/** An engine on `dir`'s database; `restart()` closes it and opens a new one on the same file. */
function engine(dir: string) {
  let db = openDatabase(join(dir, "boards.db"));
  let store = new SqliteStore(db);
  let boards = new Registry(convert, () => {}, undefined, undefined, undefined, { store });
  const call = async (method: string, path: string, body?: unknown) => {
    const init = body === undefined ? { method } : { method, body: JSON.stringify(body) };
    const res = await handle(boards, new Request(`http://127.0.0.1${path}`, init));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  return {
    call,
    async edit(board: string, id: string, containerId?: string | null) {
      const sub = { client: { id: "editor", kind: "web" as const }, actor: { kind: "human" as const }, send: () => {} };
      await boards.v2Subscribe(sub, board);
      const result = await boards.v2Transact(sub, {
        type: "tx",
        board,
        id: crypto.randomUUID(),
        ops: [containerId === undefined ? { op: "delete", ids: [id] } : { op: "set", id, fields: { containerId } }],
      });
      expect(result).toMatchObject({ type: "ack" });
    },
    texts: (board: string) =>
      store
        .elements(board)
        .filter((s) => s.element.type === "text")
        .map((s) => `${s.element.id}=${(s.element as { originalText?: string }).originalText}`),
    element: (board: string, id: string) => store.element(board, id)?.element as Record<string, unknown> | undefined,
    restart() {
      db.close();
      db = openDatabase(join(dir, "boards.db"));
      store = new SqliteStore(db);
      boards = new Registry(convert, () => {}, undefined, undefined, undefined, { store });
    },
  };
}

const shapes = [
  { id: "a", type: "rectangle", x: 0, y: 0, width: 160, height: 60, label: { text: "Alpha" } },
  { id: "b", type: "ellipse", x: 400, y: 0, width: 160, height: 60, label: { text: "Beta", fontSize: 28 } },
  { id: "ar", type: "arrow", x: 160, y: 30, start: { id: "a" }, end: { id: "b" } },
];

async function seeded(name: string) {
  const e = engine(mkdtempSync(join(root, `${name}-`)));
  expect((await e.call("POST", "/b/r/api/elements/batch", { elements: shapes })).status).toBe(200);
  return e;
}

test("GET shows the same elements, with label/start/end shorthand, before and after a restart", async () => {
  const e = await seeded("get");
  const before = (await e.call("GET", "/b/r/api/elements")).json;
  e.restart();
  const after = (await e.call("GET", "/b/r/api/elements")).json;
  expect(after).toEqual(before);
  expect(after.count).toBe(3);
  const byId = new Map((after.elements as Record<string, unknown>[]).map((x) => [x.id, x]));
  expect(byId.get("a")).toMatchObject({ label: { text: "Alpha" } });
  expect(byId.get("b")).toMatchObject({ label: { text: "Beta", fontSize: 28 } });
  expect(byId.get("ar")).toMatchObject({ start: { id: "a" }, end: { id: "b" } });
  expect((await e.call("GET", "/b/r/api/elements/a-label")).status).toBe(404);
});

test("after a restart, PUT label on a container updates its stored label", async () => {
  const e = await seeded("label");
  e.restart();
  expect((await e.call("PUT", "/b/r/api/elements/a", { label: { text: "Alpha renamed" } })).status).toBe(200);
  expect(e.texts("r")).toEqual(["a-label=Alpha renamed", "b-label=Beta"]);
  // A change to another field keeps the label (and its style).
  expect((await e.call("PUT", "/b/r/api/elements/b", { x: 420 })).status).toBe(200);
  expect(e.texts("r")).toEqual(["a-label=Alpha renamed", "b-label=Beta"]);
  expect((await e.call("GET", "/b/r/api/elements/b")).json.element).toMatchObject({
    x: 420,
    label: { text: "Beta", fontSize: 28 },
  });
});

test("after a restart, deleting a labelled shape deletes its label", async () => {
  const e = await seeded("delete");
  e.restart();
  expect((await e.call("DELETE", "/b/r/api/elements/b")).status).toBe(200);
  expect(e.texts("r")).toEqual(["a-label=Alpha"]);
  const ids = ((await e.call("GET", "/b/r/api/elements")).json.elements as { id: string }[]).map((x) => x.id);
  expect(ids).toEqual(["a", "ar"]);
});

test("after a restart, updating a Mermaid block keeps the labels of nodes whose ids survive", async () => {
  const run = async (restart: boolean) => {
    const e = engine(mkdtempSync(join(root, "block-")));
    const put = (source: string) => e.call("PUT", "/b/m/api/blocks/flow", { source });
    expect((await put("flowchart LR\n  A[Start] --> B[Middle]")).status).toBe(200);
    if (restart) e.restart();
    expect((await put("flowchart LR\n  A[Start] --> D[Other]")).status).toBe(200);
    return e.texts("m");
  };
  const without = await run(false);
  expect(without).toEqual(["flow:anchor:flowchart:A:label=Start", "flow:anchor:flowchart:D:label=Other"]);
  expect(await run(true)).toEqual(without);
});

test("relabelling grows a box to fit, never shrinks it, the same before and after a restart (eng-2xt.3.39)", async () => {
  const e = engine(mkdtempSync(join(root, "grow-")));
  const created = await e.call("POST", "/b/g/api/elements/batch", {
    elements: [
      { id: "box", type: "rectangle", x: 10, y: 20, label: { text: "Hi" } },
      { id: "fixed", type: "rectangle", x: 0, y: 200, width: 80, height: 40, locked: true, label: { text: "Lock" } },
    ],
  });
  expect(created.status).toBe(200);
  const size = () => {
    const el = e.element("g", "box") as { x: number; y: number; width: number; height: number };
    return { x: el.x, y: el.y, width: el.width, height: el.height };
  };
  const first = size();
  const long = "A much longer label than before";
  const relabel = async (id: string, text: string) =>
    expect((await e.call("PUT", `/b/g/api/elements/${id}`, { label: { text } })).status).toBe(200);

  await relabel("box", long);
  const grown = size();
  expect(grown.width).toBeGreaterThan(first.width + 100);
  expect([grown.x, grown.y]).toEqual([10, 20]);
  // A shorter label leaves the size alone.
  await relabel("box", "Hi");
  expect(size()).toEqual(grown);

  e.restart();
  await relabel("box", `${long}, and longer still after a restart`);
  const after = size();
  expect(after.width).toBeGreaterThan(grown.width + 100);
  expect([after.x, after.y]).toEqual([10, 20]);
  // The label is not wrapped: the generated text is one line.
  expect((e.element("g", "box-label") as { text: string }).text).not.toContain("\n");

  // A locked box does not grow (the CLI's overflow warning covers it).
  await relabel("fixed", long);
  expect((e.element("g", "fixed") as { width: number }).width).toBe(80);
});

for (const mermaid of [false, true])
  for (const action of ["delete", "unbind", "rebind"])
    test(`v2 ${action} of ${mermaid ? "Mermaid" : "shape"} label survives v1 edits and restart`, async () => {
      const e = await seeded("mixed");
      if (mermaid)
        expect(
          (await e.call("PUT", "/b/r/api/blocks/flow", { source: "flowchart LR\n  A[Start] --> B[End]" })).status,
        ).toBe(200);
      const box = mermaid ? "flow:anchor:flowchart:A" : "a";
      const text = box + (mermaid ? ":label" : "-label");
      const path = "/b/r/api/elements/" + box;
      const check = async (bound: boolean) => {
        const shape = (await e.call("GET", path)).json.element;
        if (bound) expect(shape).toMatchObject({ label: { text: mermaid ? "Start" : "Alpha" } });
        else expect(shape).not.toHaveProperty("label");
        expect((await e.call("GET", "/b/r/api/elements/" + text)).status).toBe(
          !bound && action !== "delete" ? 200 : 404,
        );
      };
      await e.edit("r", text, action === "delete" ? undefined : null);
      await check(false);
      if (action === "rebind") {
        await e.edit("r", text, box);
        await check(true);
      }
      expect((await e.call("PUT", path, { x: 123 })).status).toBe(200);
      await check(action === "rebind");
      e.restart();
      await check(action === "rebind");
    });
