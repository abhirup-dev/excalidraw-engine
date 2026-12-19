import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { prepareElements } from "../src/board/editor-scene.ts";
import { Registry, type Viewer } from "../src/sidecar/boards.ts";

const root = join(import.meta.dir, "..");
const W = { client: "test", actor: { kind: "agent" } };
const settle = async (boards: Registry, id: string) => {
  // Wait for the board's derivation loop to go idle.
  for (let i = 0; i < 400; i++) {
    await Bun.sleep(5);
    const live = boards.get(id) as unknown as { converting: Promise<void> | null };
    if (!live.converting) return;
  }
  throw new Error("derivation did not settle");
};

test("an edit recomputes only the changed element and its dependents, not the board", async () => {
  const calls: string[][] = [];
  const boards = new Registry(async (raw) => {
    calls.push(raw.map((e) => e.id));
    return prepareElements(raw);
  });
  const board = boards.board("d");
  await boards.write(
    "d",
    (b) =>
      b.batch([
        ...Array.from({ length: 40 }, (_, i) => ({
          id: `n${i}`,
          type: "rectangle",
          x: i * 150,
          y: 300,
          width: 100,
          height: 50,
        })),
        { id: "a", type: "rectangle", x: 0, y: 0, width: 120, height: 60, label: { text: "A" } },
        { id: "b", type: "rectangle", x: 400, y: 0, width: 120, height: 60 },
        { id: "link", type: "arrow", x: 0, y: 0, start: { id: "a" }, end: { id: "b" } },
      ]),
    W,
  );
  await settle(boards, "d");
  expect(calls).toHaveLength(1); // the first derivation sees the new elements once

  // Move a shape with a bound arrow: the Board reroutes the arrow, so the shape and the arrow changed.
  calls.length = 0;
  await boards.write("d", (b) => b.update("b", { y: 40 }), W);
  await settle(boards, "d");
  expect(calls).toHaveLength(1);
  expect([...(calls[0] ?? [])].sort()).toEqual(["a", "b", "link"]); // a is context for the arrow's binding
  // Edit a label: the container only (its label is regenerated from it).
  calls.length = 0;
  await boards.write("d", (b) => b.update("a", { label: { text: "A2" } }), W);
  await settle(boards, "d");
  // The raw model projects the store, so the label is also a text element there (as after a restart); the
  // shorthand regenerates it: still one label, with the new text.
  expect(calls).toEqual([["a"]]);
  const labels = boards
    .get("d")
    .canon.elements("d")
    .map((s) => s.element)
    .filter((e) => e.type === "text" && e.containerId === "a");
  expect(labels.map((e) => [e.id, e.text])).toEqual([["a-label", "A2"]]);
  // A style change to one of 40 plain shapes: just that shape.
  calls.length = 0;
  await boards.write("d", (b) => b.update("n7", { strokeColor: "#ff0000" }), W);
  await settle(boards, "d");
  expect(calls).toEqual([["n7"]]);
  // A removal needs no SDK work at all.
  calls.length = 0;
  await boards.write("d", (b) => b.remove("n8"), W);
  await settle(boards, "d");
  expect(calls).toEqual([]);
  const live = boards.get("d");
  expect(live.prepared.has("n8")).toBe(false);
  expect(live.prepared.get("a-label")?.text).toBe("A2");
});

test("a mod receives exactly what each transaction changed", async () => {
  const boards = new Registry((raw) => prepareElements(raw));
  const got: { type: string; upsert?: { id: string }[]; remove?: string[]; rev?: number }[] = [];
  const v: Viewer = { send: (d) => got.push(JSON.parse(d).msg) };
  await boards.subscribe(v, "m");
  const board = boards.board("m");
  await boards.write(
    "m",
    (b) => b.batch(Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, type: "ellipse", x: i * 100, y: 0 }))),
    W,
  );
  await settle(boards, "m");
  await boards.write("m", (b) => b.update("s3", { x: 999 }), W);
  await settle(boards, "m");
  const patches = got.filter((m) => m.type === "patch");
  expect(patches.map((p) => p.rev)).toEqual([1, 2]);
  expect(patches[0]?.upsert).toHaveLength(10);
  expect(patches[1]?.upsert?.map((e) => e.id)).toEqual(["s3"]);
  expect(patches[1]?.remove).toEqual([]);
});

/** Source files under the given directories (not tests, not vendored upstream code). */
function sources(...dirs: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name === "upstream" || name === "node_modules") continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|mjs|js)$/.test(name)) out.push(path);
    }
  };
  for (const d of dirs) walk(join(root, d));
  return out;
}

test("the whole-scene convert and the scene string diff are gone", () => {
  expect(existsSync(join(root, "src/sidecar/diff.ts"))).toBe(false);
  const offenders: string[] = [];
  for (const file of sources("src", "cli")) {
    const text = readFileSync(file, "utf8");
    const rel = relative(root, file);
    // The old live path: convert every raw element, then diff the result against the last scene by JSON strings.
    if (/prepareEditorScene/.test(text)) offenders.push(`${rel}: prepareEditorScene`);
    if (/sidecar\/diff|from "\.\/diff\.ts"/.test(text)) offenders.push(`${rel}: imports the scene diff`);
    if (/convert\(\[\.\.\.this\.store\.elements\.values\(\)\]\)/.test(text))
      offenders.push(`${rel}: whole-scene convert`);
  }
  expect(offenders).toEqual([]);
});
