// Run against a quiescent state copy. The work directory must be empty.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { backup, restore } from "../src/backup.ts";
import { spawnEngine } from "../test/support/engine-process.ts";

function inventory(store: string) {
  const db = new Database(join(store, "boards.db"), { readonly: true });
  try {
    const boards = db
      .query<{ id: string; elements: number; blocks: number; snapshots: number }, []>(`SELECT id,
    (SELECT count(*) FROM elements WHERE board=b.id AND deleted=0) elements,
    (SELECT count(*) FROM blocks WHERE board=b.id AND deleted=0) blocks,
    (SELECT count(*) FROM snapshots WHERE board=b.id) snapshots
    FROM boards b ORDER BY id`)
      .all();
    const hashes = db.query("SELECT board,file_id,hash FROM files ORDER BY board,file_id").all();
    const pinned = db.query("SELECT board,name,file_id,hash FROM snapshot_files ORDER BY board,name,file_id").all();
    return { boards, hashes, pinned };
  } finally {
    db.close();
  }
}

export async function verifyRestore(src: { boardsDir: string; storeDir: string; linksDb: string }, work: string) {
  mkdirSync(work, { recursive: true });
  assert.equal(readdirSync(work).length, 0, "Use an empty work directory");
  const expected = existsSync(join(src.storeDir, "boards.db")) ? inventory(src.storeDir) : undefined;
  const archive = join(work, "backup.tar.gz");
  const root = join(work, "fresh");
  const dst = { storeDir: join(root, "store"), boardsDir: join(root, "boards"), linksDb: join(root, "links.sqlite") };
  backup(archive, src);
  // Restore validates bytes against each live and snapshot blob hash.
  mkdirSync(dst.storeDir, { recursive: true });
  const restored = await restore(archive, dst);
  const got = inventory(dst.storeDir);
  assert.ok(got.boards.length, "No boards verified");
  if (expected) assert.deepEqual(got, expected);
  else {
    const rows = restored.imported?.boards ?? [];
    assert.equal(rows.length, got.boards.length);
    for (const row of rows) {
      assert.ok(row.ok && !row.dropped?.length && !row.rejected, row.board);
      assert.equal(got.boards.find((b) => b.id === row.board)?.elements, row.expected, row.board);
    }
  }
  const engine = await spawnEngine(root, { env: { AGENT_BOARDS_BOARDS_DIR: dst.boardsDir } });
  try {
    for (const b of got.boards) {
      const base = `${engine.base}/v2/boards/${encodeURIComponent(b.id)}`;
      const get = async (path: string) => {
        const response = await fetch(base + path);
        assert.ok(response.ok, base + path);
        return response.json();
      };
      const state = z
        .object({ elements: z.array(z.unknown()), blocks: z.array(z.unknown()) })
        .parse(await get("/snapshot"));
      assert.equal(state.elements.length, b.elements, b.id);
      assert.equal(state.blocks.length, b.blocks, b.id);
      assert.equal(z.object({ count: z.number() }).parse(await get("/snapshots")).count, b.snapshots, b.id);
    }
  } finally {
    await engine.stop();
  }
  return got;
}
if (import.meta.main) {
  const [state, work] = process.argv.slice(2);
  if (!state || !work) throw Error("Usage: bun scripts/verify-restore.ts STATE_COPY EMPTY_DIRECTORY");
  const result = await verifyRestore(
    {
      boardsDir: join(state, "herdr-draw/boards"),
      storeDir: join(state, "agent-boards"),
      linksDb: join(state, "agent-boards-mobile/links.sqlite"),
    },
    work,
  );
  console.log(
    "Verified",
    result.boards.length,
    "boards,",
    result.hashes.length,
    "files,",
    result.pinned.length,
    "snapshot files",
  );
}
