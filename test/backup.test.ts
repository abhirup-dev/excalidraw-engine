import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, readBackup, restore } from "../src/backup.ts";
import { openStore } from "../src/sharing/store.ts";
import { lockPath } from "../src/sidecar/lock.ts";
import { BoardSaver } from "../src/sidecar/save.ts";
import { FIXTURE_BOARD, REVIEW_PATH, SCENE_PATH } from "./fixtures/base.ts";

const scratch = mkdtempSync(join(tmpdir(), "agent-boards-backup-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const quiet = () => {};

function seed(root: string) {
  const paths = { boardsDir: join(root, "boards"), linksDb: join(root, "mobile", "links.sqlite") };
  mkdirSync(paths.boardsDir, { recursive: true });
  // The shared fixture: text, bound arrows, an inline image, a frame, layers and a Mermaid block.
  copyFileSync(SCENE_PATH, join(paths.boardsDir, `${FIXTURE_BOARD}.excalidraw`));
  // A second board with a named snapshot.
  const saver = new BoardSaver(paths.boardsDir, quiet);
  const fixture = saver.load(FIXTURE_BOARD);
  if (!fixture) throw new Error("fixture did not load");
  const elements = [...fixture.elements];
  saver.write("with-snapshot", elements.slice(0, 3), [], {
    snapshots: [{ name: "before", elements: elements.slice(0, 2), createdAt: "2026-12-01T00:00:00.000Z" }],
  });
  // Comments live in the links database.
  mkdirSync(join(root, "mobile"), { recursive: true });
  const store = openStore(paths.linksDb);
  expect(store.write(FIXTURE_BOARD, 0, readFileSync(REVIEW_PATH, "utf8"))).toBe(true);
  store.close();
  return paths;
}

function summary(paths: { boardsDir: string; linksDb: string }) {
  const saver = new BoardSaver(paths.boardsDir, quiet);
  const boards = saver.list(new Set()).map(({ id }) => {
    const b = saver.load(id);
    return { id, elements: b?.elements.length, blocks: b?.blocks.length, snapshots: b?.snapshots.length };
  });
  boards.sort((a, b) => a.id.localeCompare(b.id));
  const store = openStore(paths.linksDb);
  const review = store.read(FIXTURE_BOARD);
  store.close();
  return { boards, review };
}

test("backup and restore round-trip boards, images, blocks, snapshots and comments", () => {
  const source = seed(join(scratch, "source"));
  const file = join(scratch, "out", "state.tar.gz");
  const manifest = backup(file, source);
  expect(manifest.boards.map((b) => b.path).sort()).toEqual([
    `${FIXTURE_BOARD}.excalidraw`,
    "with-snapshot.excalidraw",
  ]);
  expect(manifest.linksDb).not.toBeNull();

  const target = { boardsDir: join(scratch, "target", "boards"), linksDb: join(scratch, "target", "links.sqlite") };
  const result = restore(file, target);
  expect(result.previous).toEqual({});
  for (const name of [`${FIXTURE_BOARD}.excalidraw`, "with-snapshot.excalidraw"])
    expect(readFileSync(join(target.boardsDir, name))).toEqual(readFileSync(join(source.boardsDir, name)));
  const before = summary(source);
  const after = summary(target);
  expect(after).toEqual(before);
  expect(after.boards.find((b) => b.id === FIXTURE_BOARD)).toMatchObject({ blocks: 1 });
  expect(after.boards.find((b) => b.id === "with-snapshot")).toMatchObject({ elements: 3, snapshots: 1 });
  expect(JSON.parse(after.review.value ?? "null")).toEqual(JSON.parse(readFileSync(REVIEW_PATH, "utf8")));
  // The fixture's inline image survives.
  const scene = JSON.parse(readFileSync(join(target.boardsDir, `${FIXTURE_BOARD}.excalidraw`), "utf8"));
  expect(Object.keys(scene.files ?? {}).length).toBeGreaterThan(0);
});

test("restore keeps the previous state aside and refuses while an engine holds the state", () => {
  const source = seed(join(scratch, "source2"));
  const file = join(scratch, "state2.tar.gz");
  backup(file, source);
  const target = seed(join(scratch, "target2"));
  writeFileSync(join(target.boardsDir, "local-only.excalidraw"), "{}");
  // A live engine (our own pid) owns the target.
  writeFileSync(lockPath(target.boardsDir), JSON.stringify({ pid: process.pid }));
  expect(() => restore(file, target)).toThrow(/Stop it first/);
  rmSync(lockPath(target.boardsDir));
  const r = restore(file, target, new Date("2026-12-19T10:00:00Z"));
  expect(r.previous.boardsDir).toBe(`${target.boardsDir}.pre-restore-2026-12-19T10-00-00-000Z`);
  expect(existsSync(join(r.previous.boardsDir as string, "local-only.excalidraw"))).toBe(true);
  expect(existsSync(join(target.boardsDir, "local-only.excalidraw"))).toBe(false);
  expect(existsSync(r.previous.linksDb as string)).toBe(true);
});

test("a corrupt or foreign archive is rejected before anything is touched", () => {
  const source = seed(join(scratch, "source3"));
  const file = join(scratch, "state3.tar.gz");
  backup(file, source);
  const { dir } = readBackup(file);
  writeFileSync(join(dir, "boards", `${FIXTURE_BOARD}.excalidraw`), "tampered");
  const bad = join(scratch, "bad.tar.gz");
  Bun.spawnSync(["tar", "-czf", bad, "-C", dir, "."]);
  rmSync(dir, { recursive: true, force: true });
  const target = { boardsDir: join(scratch, "target3", "boards"), linksDb: join(scratch, "target3", "l.sqlite") };
  expect(() => restore(bad, target)).toThrow(/hash mismatch/);
  expect(existsSync(target.boardsDir)).toBe(false);
});
