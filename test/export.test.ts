import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore } from "../src/core/blobs.ts";
import { exportBoard, NoSuchBoard, writeExport } from "../src/core/export.ts";
import { ImportError, importScene } from "../src/core/import-file.ts";
import { ExportMirror, type MirrorTimers } from "../src/core/mirror.ts";
import { MIGRATIONS, openDatabase, SCHEMA_VERSION, userVersion } from "../src/core/schema.ts";
import { SqliteStore } from "../src/core/store.ts";
import { applyTx } from "../src/core/tx.ts";
import type { CanonicalElement } from "../src/protocol/index.ts";

const FIXTURE = join(import.meta.dir, "fixtures/base.excalidraw");
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
  elements: CanonicalElement[];
  files: Record<string, { dataURL: string; mimeType: string }>;
};
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function fresh() {
  const root = mkdtempSync(join(tmpdir(), "agent-boards-export-"));
  roots.push(root);
  const db = openDatabase(join(root, "boards.db"));
  return { root, db, store: new SqliteStore(db), blobs: new BlobStore(db, join(root, "blobs")) };
}
let clock = 5_000;
const now = () => clock++;

/** Key-order-insensitive form for comparing elements. */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, sorted(o[k])]),
  );
}

test("export writes a valid .excalidraw with live elements in order and the image in files", () => {
  const { store, blobs } = fresh();
  const [ack, more] = importScene(store, blobs, "base", fixture, { now });
  expect(more).toBeUndefined();
  expect(ack?.rev).toBe(1);
  expect(ack?.results.every((r) => r.status === "ok")).toBe(true);
  const scene = exportBoard(store, blobs, "base");
  expect(scene.type).toBe("excalidraw");
  expect(scene.version).toBe(2);
  expect(scene.elements).toHaveLength(16);
  expect(scene.appState).toEqual({ viewBackgroundColor: "#ffffff", gridSize: null });
  expect((scene.elements as CanonicalElement[]).map((e) => e.id)).toEqual(fixture.elements.map((e) => e.id));
  const files = scene.files as Record<string, { id: string; dataURL: string; mimeType: string }>;
  expect(Object.keys(files)).toEqual(["file-logo-png"]);
  expect(files["file-logo-png"]).toMatchObject({
    id: "file-logo-png",
    mimeType: "image/png",
    dataURL: fixture.files["file-logo-png"]?.dataURL,
  });
  // Elements carry only fileId; the bytes travel in top-level files.
  for (const el of scene.elements as CanonicalElement[]) expect(JSON.stringify(el)).not.toContain("agentFile");
  expect(scene.herdrDraw).toBeUndefined(); // blocks are not imported yet
  // The canonical elements are exactly the fixture's (clocks preserved by create).
  expect(sorted(scene.elements)).toEqual(sorted(fixture.elements));
});

test("export -> import into another board round-trips equal elements and files", () => {
  const { store, blobs } = fresh();
  importScene(store, blobs, "a", fixture, { now });
  const first = exportBoard(store, blobs, "a");
  // Through the file format, as a user would.
  const text = JSON.stringify(first);
  importScene(store, blobs, "b", JSON.parse(text), { now });
  const second = exportBoard(store, blobs, "b");
  expect(sorted(second.elements)).toEqual(sorted(first.elements));
  expect(second.files).toEqual(first.files);
  // Same bytes, one blob shared by both boards.
  expect(blobs.file("a", "file-logo-png")?.hash).toBe(blobs.file("b", "file-logo-png")?.hash as string);
});

test("tombstones are left out of the export (and of its files)", () => {
  const { store, blobs } = fresh();
  importScene(store, blobs, "base", fixture, { now });
  const del = applyTx(store, "base", { id: "d1", ops: [{ op: "delete", ids: ["image-logo", "text-title"] }] }, { now });
  expect(del.ok).toBe(true);
  const scene = exportBoard(store, blobs, "base");
  const ids = (scene.elements as CanonicalElement[]).map((e) => e.id);
  expect(ids).toHaveLength(14);
  expect(ids).not.toContain("image-logo");
  expect(ids).not.toContain("text-title");
  expect(scene.files).toEqual({});
});

test("blocks rows are exported under herdrDraw.blocks", () => {
  const { store, blobs, db } = fresh();
  importScene(store, blobs, "base", fixture, { now });
  db.query("INSERT INTO blocks (board, id, source, x, y, members, changed_rev) VALUES (?, ?, ?, ?, ?, ?, 1)").run(
    "base",
    "flow",
    "flowchart LR\n  A --> B",
    1,
    2,
    JSON.stringify(["flow:m1", "flow:m2"]),
  );
  expect(exportBoard(store, blobs, "base").herdrDraw).toEqual({
    blocks: [{ id: "flow", source: "flowchart LR\n  A --> B", x: 1, y: 2, members: ["flow:m1", "flow:m2"] }],
  });
});

test("export rejects stored blocks with members owned by another block", () => {
  const { store, blobs, db } = fresh();
  importScene(store, blobs, "base", fixture, { now });
  db.query("INSERT INTO blocks (board,id,source,x,y,members,changed_rev) VALUES (?,?,?,?,?,?,1)").run(
    "base",
    "flow",
    "flowchart LR",
    1,
    2,
    JSON.stringify(["other:m1"]),
  );
  expect(() => exportBoard(store, blobs, "base")).toThrow(/member/i);
});

test("exporting an unknown board throws NoSuchBoard", () => {
  const { store, blobs } = fresh();
  expect(() => exportBoard(store, blobs, "nope")).toThrow(NoSuchBoard);
});

test("import refuses shorthand and other non-canonical elements, listing their ids, and writes nothing", () => {
  const { store, blobs } = fresh();
  const shorthand = {
    ...fixture,
    elements: [
      ...fixture.elements,
      { ...fixture.elements[1], id: "with-label", label: { text: "hi" } },
      { id: "half", type: "rectangle" },
    ],
  };
  let error: unknown;
  try {
    importScene(store, blobs, "base", shorthand, { now });
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ImportError);
  expect((error as Error).message).toContain("with-label: ");
  expect((error as Error).message).toContain("label: agent shorthand is not canonical");
  expect((error as Error).message).toContain("half: ");
  expect(store.board("base")).toBeNull();
  expect(() => importScene(store, blobs, "base", { elements: "nope" })).toThrow(ImportError);
  expect(() =>
    importScene(store, blobs, "base", { elements: [fixture.elements[0], fixture.elements[0]] }, { now }),
  ).toThrow(/duplicate id/);
});

test("import refuses a non-empty board unless replace, which swaps contents in one transaction", () => {
  const { store, blobs } = fresh();
  importScene(store, blobs, "base", fixture, { now });
  const other = { elements: [{ ...(fixture.elements[1] as CanonicalElement), id: "only" }] };
  expect(() => importScene(store, blobs, "base", other, { now })).toThrow(/already has 16 live elements/);
  expect(store.board("base")?.rev).toBe(1);
  const [ack] = importScene(store, blobs, "base", other, { now, replace: true });
  expect(ack?.rev).toBe(2);
  expect(store.elements("base").map((s) => s.element.id)).toEqual(["only"]);
  expect(store.elements("base", { includeDeleted: true })).toHaveLength(17);
  // Replacing with the same scene re-creates over tombstones and stays live.
  importScene(store, blobs, "base", fixture, { now, replace: true });
  expect(exportBoard(store, blobs, "base").elements).toHaveLength(16);
});

test("import skips elements marked deleted in the file", () => {
  const { store, blobs } = fresh();
  const scene = {
    ...fixture,
    elements: fixture.elements.map((e) => (e.id === "text-title" ? { ...e, isDeleted: true } : e)),
  };
  importScene(store, blobs, "base", scene, { now });
  expect(store.element("base", "text-title")).toBeNull();
  expect(store.elements("base")).toHaveLength(15);
});

test("writeExport is atomic: temp file + rename, mode 0600, no leftovers, parent dirs created", () => {
  const { root, store, blobs } = fresh();
  importScene(store, blobs, "base", fixture, { now });
  const path = join(root, "out/nested/base.excalidraw");
  writeExport(path, exportBoard(store, blobs, "base"));
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path, "utf8")).elements).toHaveLength(16);
  expect(readdirSync(join(root, "out/nested"))).toEqual(["base.excalidraw"]);
  // A failing write (target is a directory) leaves the old state and no temp file.
  const dirTarget = join(root, "out/nested/dir.excalidraw");
  writeExport(join(dirTarget, "x.excalidraw"), exportBoard(store, blobs, "base"));
  expect(() => writeExport(dirTarget, exportBoard(store, blobs, "base"))).toThrow();
  expect(readdirSync(join(root, "out/nested")).sort()).toEqual(["base.excalidraw", "dir.excalidraw"]);
});

/** Timers the test fires by hand. */
function manualTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  const timers: MirrorTimers = {
    set(fn, ms) {
      pending.set(++next, { fn, ms });
      return next;
    },
    clear(h) {
      pending.delete(h as number);
    },
  };
  const fire = () => {
    const due = [...pending.values()];
    pending.clear();
    for (const t of due) t.fn();
  };
  return { timers, pending, fire };
}

test("mirror debounces per board: many changes, one atomic write with the latest state", async () => {
  const { root, store, blobs } = fresh();
  const dir = join(root, "mirror");
  const { timers, pending, fire } = manualTimers();
  const logs: string[] = [];
  const mirror = new ExportMirror({ store, blobs, dir, delayMs: 250, timers, log: (m) => logs.push(m) });
  importScene(store, blobs, "base", fixture, { now });
  mirror.changed("base");
  applyTx(store, "base", { id: "m1", ops: [{ op: "delete", ids: ["text-title"] }] }, { now });
  mirror.changed("base");
  mirror.changed("base");
  expect(pending.size).toBe(1);
  expect([...pending.values()][0]?.ms).toBe(250);
  expect(existsSync(dir)).toBe(false); // nothing written before the timer fires
  fire();
  expect(mirror.writes).toBe(1);
  expect(readdirSync(dir)).toEqual(["base.excalidraw"]); // no temp files left behind
  const written = JSON.parse(readFileSync(mirror.path("base"), "utf8"));
  expect(written).toMatchObject({ type: "excalidraw", version: 2 });
  expect(written.elements).toHaveLength(15);
  expect(Object.keys(written.files)).toEqual(["file-logo-png"]);
  // A later change schedules again; flush writes it at once.
  mirror.changed("base");
  await mirror.flush();
  expect(mirror.writes).toBe(2);
  expect(pending.size).toBe(0);
  expect(logs).toEqual([]);
});

test("mirror skips missing boards and invalid ids, logs errors without throwing, stops after close", async () => {
  const { root, store, blobs } = fresh();
  const dir = join(root, "mirror");
  const logs: string[] = [];
  const mirror = new ExportMirror({ store, blobs, dir, delayMs: 5, log: (m) => logs.push(m) });
  mirror.changed("ghost");
  mirror.changed("../escape");
  await mirror.flush();
  expect(mirror.writes).toBe(0);
  expect(existsSync(dir)).toBe(false);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("invalid board id");
  // An unwritable target is logged, not thrown.
  importScene(store, blobs, "base", fixture, { now });
  const blocked = new ExportMirror({ store, blobs, dir: FIXTURE, log: (m) => logs.push(m) });
  blocked.changed("base");
  await blocked.close();
  expect(logs.at(-1)).toContain("writing base failed");
  // Real timers: one write after the delay; nothing after close.
  mirror.changed("base");
  mirror.changed("base");
  await Bun.sleep(40);
  expect(mirror.writes).toBe(1);
  await mirror.close();
  mirror.changed("base");
  await Bun.sleep(20);
  expect(mirror.writes).toBe(1);
});

/** Runs the CLI with its store at `root`. */
function cliIn(root: string) {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    AGENT_BOARDS_CONFIG: join(root, "missing-config.toml"),
    AGENT_BOARDS_STORE_DIR: root,
    AGENT_BOARDS_LOGS_DIR: join(root, "logs"),
  };
  const cli = join(import.meta.dir, "../cli/board.ts");
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, cli, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { out, err, code };
  };
  return run;
}

test("CLI: board export-store <board> <file> reads the store; unknown boards exit 1", async () => {
  const { root, store, blobs, db } = fresh();
  importScene(store, blobs, "base", fixture, { now });
  db.close();
  const run = cliIn(root);
  const file = join(root, "exported/base.excalidraw");
  const r = await run("export-store", "base", file);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toMatchObject({ success: true, board: "base", file, elements: 16 });
  const scene = JSON.parse(readFileSync(file, "utf8"));
  expect(scene).toMatchObject({ type: "excalidraw", version: 2 });
  expect(sorted(scene.elements)).toEqual(sorted(fixture.elements));
  expect(Object.keys(scene.files)).toEqual(["file-logo-png"]);

  const stdout = await run("export-store", "base");
  expect(stdout.code).toBe(0);
  expect(JSON.parse(stdout.out).elements).toHaveLength(16);

  const missing = await run("export-store", "nope", join(root, "nope.excalidraw"));
  expect(missing.code).toBe(1);
  expect(missing.out).toContain('No board');
  expect(existsSync(join(root, "nope.excalidraw"))).toBe(false);

  const bad = await run("export-store", "base", "a", "b");
  expect(bad.code).toBe(2);
  expect(bad.out).toContain("usage");
});

test("CLI: export never migrates; a store at another schema is refused and left as it was", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-boards-export-"));
  roots.push(root);
  const path = join(root, "boards.db");
  openDatabase(path, MIGRATIONS.slice(0, SCHEMA_VERSION - 1)).close();
  const run = cliIn(root);
  const older = await run("export-store", "base");
  expect(older.code).toBe(1);
  expect(older.out).toContain("reading does not migrate it");
  const after = new Database(path, { readonly: true });
  expect(userVersion(after)).toBe(SCHEMA_VERSION - 1);
  after.close();

  const raw = new Database(path);
  raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  raw.close();
  const newer = await run("export-store", "base");
  expect(newer.code).toBe(1);
  expect(newer.out).toContain("Upgrade the engine");
});
