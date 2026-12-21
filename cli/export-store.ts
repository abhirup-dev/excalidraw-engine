import { join } from "node:path";
import { runtimeConfig } from "../src/config.ts";
const EXPORT_USAGE = "Usage: board export-store <board> [file.excalidraw]";
/** `export <board> [file]`: the board as stored in the canonical store, not as the running engine holds it. */
export async function exportFromStore(board: string, file: string | undefined): Promise<number> {
  const { existsSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { isBoardId } = await import("../src/protocol/index.ts");
  if (!isBoardId(board)) throw Error(`Invalid board name ${JSON.stringify(board)}. ${EXPORT_USAGE}`);
  const { storeDir } = runtimeConfig();
  const path = join(storeDir, "boards.db");
  if (!existsSync(path)) throw Error(`No board store at ${path}, so no board ${board}`);
  const { openReadOnly } = await import("../src/core/schema.ts");
  const { SqliteStore } = await import("../src/core/store.ts");
  const { BlobStore } = await import("../src/core/blobs.ts");
  const { exportBoard, sceneText, writeExport } = await import("../src/core/export.ts");
  const db = openReadOnly(path);
  try {
    const scene = exportBoard(new SqliteStore(db), new BlobStore(db, join(storeDir, "blobs")), board);
    if (!file) {
      process.stdout.write(sceneText(scene));
      return 0;
    }
    const out = resolve(file);
    writeExport(out, scene);
    console.log(JSON.stringify({ success: true, board, file: out, elements: scene.elements.length }));
    return 0;
  } finally {
    db.close();
  }
}
