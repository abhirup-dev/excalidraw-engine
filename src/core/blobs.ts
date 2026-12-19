// Content-addressed image blobs (docs/PLATFORM-PROPOSAL.md sections 2.2 and 2.4).
// Bytes live at <dir>/<first 2 hex>/<sha256>; the `blobs` table holds one row per hash and the `files` table maps a
// board's fileId to a hash. A files row is the reference: a blob nobody refers to is removed by gc().

import { Database } from "bun:sqlite";
import {
  statSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** Raster types the engine accepts (the same set core/media.ts allows inline). */
export const BLOB_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const MAX_BLOB_BYTES = 16 * 1024 * 1024;

const HASH = /^[0-9a-f]{64}$/;
const FILE_ID = /^[A-Za-z0-9._-]{1,128}$/;
export const isBlobHash = (hash: string): boolean => HASH.test(hash);
/** Excalidraw file ids: sha1 hex or nanoid-style. Kept path-safe. */
export const isFileId = (id: string): boolean => FILE_ID.test(id);

/** A blob failure with the HTTP status a route should answer with. */
export class BlobError extends Error {
  override readonly name = "BlobError";
  constructor(
    message: string,
    readonly status: 400 | 404 | 413 | 415,
  ) {
    super(message);
  }
}

export interface BlobInfo {
  readonly hash: string;
  readonly mime: string;
  readonly size: number;
}

/** A board's reference to a blob: what Excalidraw calls a file. */
export interface FileRef extends BlobInfo {
  readonly board: string;
  readonly fileId: string;
  readonly createdAt: number;
  /** The board revision at which this fileId last pointed at new bytes (0 for rows older than file revisions). */
  readonly rev: number;
}

export interface GcResult {
  /** Blobs (row and bytes) that no files row referred to. */
  readonly removed: BlobInfo[];
  /** Files in the blob dir with no row (interrupted writes), removed too. */
  readonly strays: string[];
}

/** The image type the bytes start with, if it is one we accept. */
export function sniffMime(bytes: Uint8Array): string | undefined {
  const at = (i: number, ...b: number[]) => b.every((v, j) => bytes[i + j] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
}

// A separate SQLite writer lock coordinates backup and sweeping across processes.
// Normal board transactions remain independent of the potentially slow file copy.
export function guardBlobs(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const guard = new Database(dir + ".ownership.sqlite");
  try {
    guard.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  } catch (error) {
    guard.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") throw Error("Image store busy with capture or collection");
    throw error;
  }
  return () => guard.close();
}

const sha256 = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function checkHash(hash: string): string {
  if (!isBlobHash(hash)) throw new BlobError(`Not a sha256 hash: ${JSON.stringify(hash).slice(0, 80)}`, 400);
  return hash;
}

type FileRow = {
  board: string;
  file_id: string;
  hash: string;
  mime: string;
  size: number;
  created_at: number;
  rev: number;
};
const FILE_COLUMNS = "board, file_id, hash, mime, size, created_at, rev";
const fileRef = (r: FileRow): FileRef => ({
  board: r.board,
  fileId: r.file_id,
  hash: r.hash,
  mime: r.mime,
  size: r.size,
  createdAt: r.created_at,
  rev: r.rev,
});

export class BlobStore {
  constructor(
    readonly db: Database,
    readonly dir: string,
    readonly maxBytes: number = MAX_BLOB_BYTES,
  ) {}

  /** Where the bytes for `hash` live (whether or not they exist). Throws on anything but a sha256 hex string. */
  path(hash: string): string {
    checkHash(hash);
    return join(this.dir, hash.slice(0, 2), hash);
  }

  /**
   * Stores `bytes` and returns its hash. Same bytes, same hash, one file and one row. `mime` must be an accepted
   * raster type; when the bytes are recognisably another accepted type, the recognised type wins.
   */
  put(bytes: Uint8Array, mime: string): BlobInfo {
    if (!BLOB_MIMES.includes(mime))
      throw new BlobError(`Unsupported image type ${JSON.stringify(mime)}; expected ${BLOB_MIMES.join(", ")}`, 415);
    if (bytes.byteLength === 0) throw new BlobError("Empty file", 400);
    if (bytes.byteLength > this.maxBytes)
      throw new BlobError(`File is ${bytes.byteLength} bytes; the limit is ${this.maxBytes}`, 413);
    const type = sniffMime(bytes) ?? mime;
    const hash = sha256(bytes);
    const existing = this.info(hash);
    if (!existing || !existsSync(this.path(hash))) this.write(hash, bytes);
    if (existing) return existing;
    this.db
      .query("INSERT OR IGNORE INTO blobs (hash, mime, size, created_at) VALUES (?, ?, ?, ?)")
      .run(hash, type, bytes.byteLength, Date.now());
    return this.info(hash) as BlobInfo;
  }

  private write(hash: string, bytes: Uint8Array) {
    const final = this.path(hash);
    const sub = join(this.dir, hash.slice(0, 2));
    mkdirSync(sub, { recursive: true, mode: 0o700 });
    const temp = join(sub, `.tmp-${hash}-${crypto.randomUUID()}`);
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, final);
  }

  /** The blob's row, or null. */
  info(hash: string): BlobInfo | null {
    return this.db.query("SELECT hash, mime, size FROM blobs WHERE hash = ?").get(checkHash(hash)) as BlobInfo | null;
  }

  /** The blob's bytes, or null when unknown. */
  get(hash: string): Uint8Array | null {
    if (!this.info(hash)) return null;
    try {
      return new Uint8Array(readFileSync(this.path(hash)));
    } catch {
      return null;
    }
  }

  /**
   * Points `board`'s `fileId` at the blob (replacing an earlier hash). The board and the blob must exist. A new or
   * re-pointed row records the board's next revision: the commit it is part of (inline images are detached before
   * the commit's ops are built), or the dedicated upload commit that publishes the file mapping.
   * Re-attaching the same bytes changes nothing.
   */
  attach(board: string, fileId: string, hash: string, createdAt: number = Date.now()): FileRef {
    if (!isFileId(fileId)) throw new BlobError(`Not a file id: ${JSON.stringify(fileId).slice(0, 80)}`, 400);
    const blob = this.info(hash);
    if (!blob) throw new BlobError(`No blob ${hash}`, 404);
    if (!this.hasBoard(board)) throw new BlobError(`No board ${JSON.stringify(board)}`, 404);
    this.db
      .query(
        `INSERT INTO files (board, file_id, hash, mime, size, created_at, rev)
         VALUES (?, ?, ?, ?, ?, ?, (SELECT rev + 1 FROM boards WHERE id = ?))
         ON CONFLICT (board, file_id) DO UPDATE SET hash = excluded.hash, mime = excluded.mime, size = excluded.size,
           rev = excluded.rev
         WHERE files.hash <> excluded.hash`,
      )
      .run(board, fileId, blob.hash, blob.mime, blob.size, createdAt, board);
    return this.file(board, fileId) as FileRef;
  }

  /** Whether the store has a board row with this id (files rows need one). */
  hasBoard(board: string): boolean {
    return this.db.query("SELECT 1 FROM boards WHERE id = ? AND archived = 0").get(board) !== null;
  }

  /** Drops `board`'s reference `fileId`. True when there was one. The blob stays until gc(). */
  detach(board: string, fileId: string): boolean {
    return this.db.query("DELETE FROM files WHERE board = ? AND file_id = ?").run(board, fileId).changes > 0;
  }

  /** The board's file, or null. */
  file(board: string, fileId: string): FileRef | null {
    const row = this.db
      .query(`SELECT ${FILE_COLUMNS} FROM files WHERE board = ? AND file_id = ?`)
      .get(board, fileId) as FileRow | null;
    return row && fileRef(row);
  }

  snapshotFile(board: string, name: string, fileId: string): FileRef | null {
    const row = this.db
      .query(
        "SELECT f.board,f.file_id,f.hash,b.mime,b.size,f.created_at,0 AS rev FROM snapshot_files f JOIN blobs b ON b.hash=f.hash WHERE f.board=? AND f.name=? AND f.file_id=?",
      )
      .get(board, name, fileId) as FileRow | null;
    return row && fileRef(row);
  }

  /** Every file of a board; with `since`, only those whose row changed after that revision. */
  files(board: string, since?: number): FileRef[] {
    const rows =
      since === undefined
        ? this.db.query(`SELECT ${FILE_COLUMNS} FROM files WHERE board = ? ORDER BY file_id`).all(board)
        : this.db
            .query(`SELECT ${FILE_COLUMNS} FROM files WHERE board = ? AND rev > ? ORDER BY file_id`)
            .all(board, since);
    return (rows as FileRow[]).map(fileRef);
  }

  /** Snapshot imports temporarily attach their own bytes while putSnapshot pins them.
   * Restore the exact live mappings, including the revision used for resume. */
  withSnapshotFiles(board: string, ids: Iterable<string>, save: () => void) {
    this.db.transaction(() => {
      const live = [...new Set(ids)].map((id) => [id, this.file(board, id)] as const);
      save();
      for (const [id, ref] of live) {
        this.detach(board, id);
        if (ref)
          this.db
            .query("INSERT INTO files (board,file_id,hash,mime,size,created_at,rev) VALUES (?,?,?,?,?,?,?)")
            .run(board, id, ref.hash, ref.mime, ref.size, ref.createdAt, ref.rev);
      }
    })();
  }

  /** Run after tombstone collection. Retained tombstones still need bytes for undo.
   * Allow unattached uploads a grace period before removing their mappings. */
  collect(now = Date.now()) {
    const release = guardBlobs(this.dir);
    try {
      this.db
        .query(`DELETE FROM files AS f WHERE f.created_at < ?
      AND EXISTS (SELECT 1 FROM boards b WHERE b.id=f.board AND b.archived=0 AND f.rev<=b.rev)
      AND NOT EXISTS (SELECT 1 FROM tx t WHERE t.board=f.board AND t.rev=f.rev AND t.at>=?)
      AND NOT EXISTS (SELECT 1 FROM elements e WHERE e.board=f.board AND json_extract(e.json,'$.fileId')=f.file_id)`)
        .run(now - 86400000, now - 86400000);
      return this.sweep([], now);
    } finally {
      release();
    }
  }

  /** How many files rows refer to the blob. */
  refs(hash: string): number {
    return (this.db.query("SELECT count(*) AS n FROM files WHERE hash = ?").get(checkHash(hash)) as { n: number }).n;
  }

  /**
   * Removes every blob no files row refers to (row first, then bytes), and stray files without a row.
   * `keep` holds hashes referenced elsewhere (snapshots, say) that must survive.
   */
  gc(keep: Iterable<string> = [], now = Date.now()): GcResult {
    const release = guardBlobs(this.dir);
    try {
      return this.sweep(keep, now);
    } finally {
      release();
    }
  }

  private sweep(keep: Iterable<string>, now: number) {
    const kept = new Set(keep);
    const removed = this.db.transaction(() => {
      const orphans = (
        this.db
          .query(
            "SELECT hash, mime, size FROM blobs b WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.hash = b.hash) AND NOT EXISTS (SELECT 1 FROM snapshot_files s WHERE s.hash=b.hash)",
          )
          .all() as BlobInfo[]
      ).filter((b) => !kept.has(b.hash));
      const drop = this.db.query("DELETE FROM blobs WHERE hash = ?");
      for (const b of orphans) drop.run(b.hash);
      return orphans;
    })();
    for (const b of removed) rmSync(this.path(b.hash), { force: true });
    const strays: string[] = [];
    const known = this.db.query("SELECT 1 FROM blobs WHERE hash = ?");
    for (const sub of safeList(this.dir)) {
      if (!/^[0-9a-f]{2}$/.test(sub)) continue;
      for (const name of safeList(join(this.dir, sub))) {
        const blob = isBlobHash(name) && name.startsWith(sub);
        if (blob ? known.get(name) || kept.has(name) : !name.startsWith(".tmp-")) continue;
        if (!blob && (statSync(join(this.dir, sub, name), { throwIfNoEntry: false })?.mtimeMs ?? now) > now - 86400000)
          continue;
        rmSync(join(this.dir, sub, name), { force: true });
        strays.push(name);
      }
    }
    return { removed, strays };
  }
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
