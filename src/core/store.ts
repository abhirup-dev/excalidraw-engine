// The storage seam for the core (docs/PLATFORM-PROPOSAL.md section 2.4). The transaction engine (tx.ts) only
// talks to the `Store` interface, so its logic is testable with any implementation; `SqliteStore` is the real one.
import type { Database } from "bun:sqlite";
import { type CanonicalElement, type DiagramBlock, GC_HORIZON_MS } from "../protocol/index.ts";
import { pinSnapshotFiles } from "./schema.ts";
import { decodeSnapshotContent, decodeTxAuditRecord, decodeTxRecord } from "./store-schema.ts";

interface BoardListing {
  id: string;
  elements: number;
  updatedAt?: number;
  lastEditedAt?: number | null;
  openComments?: number;
  rev?: number;
}

export interface BoardRow {
  readonly id: string;
  /** Random id of this board history; changes on restore or reset. */
  readonly epoch: string;
  /** +1 per committed transaction, never reused within an epoch. */
  readonly rev: number;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived: boolean;
  readonly gcHorizonMs: number;
  /** Highest changed_rev of a tombstone removed by garbage collection; resuming from below it needs a snapshot. */
  readonly gcRev: number;
}

/** The last change to one field: [version, nonce, client]. */
export type FieldClock = readonly [number, number, string];
export type FieldClocks = Readonly<Record<string, FieldClock>>;

/** An element plus the server metadata kept beside it (never inside it). */
export interface StoredElement {
  readonly element: CanonicalElement;
  readonly changedRev: number;
  readonly changedBy: string;
  /** When it became a tombstone, or null while live. */
  readonly deletedAt: number | null;
  /** Per-field last change, for fields a `set` has named since the element was created. */
  readonly fieldClocks: FieldClocks;
}

export type TxRecord = Readonly<ReturnType<typeof decodeTxRecord>>;

export interface SnapshotRow {
  readonly name: string;
  readonly rev: number;
  readonly createdAt: number;
  readonly elements: readonly CanonicalElement[];
  readonly blocks: readonly DiagramBlock[];
}

export interface ElementMeta {
  readonly rev: number;
  readonly by: string;
  readonly now: number;
  /** Replaces the stored field clocks (default: none, as after a create). */
  readonly fieldClocks?: FieldClocks;
}

export interface ElementQuery {
  /** Only elements with changedRev greater than this. */
  readonly since?: number;
  readonly includeDeleted?: boolean;
}

export interface Store {
  /** Runs `fn` so that either all of its writes persist or none do (a throw rolls everything back). */
  atomic<T>(fn: () => T): T;
  /** Runs synchronous reads against one SQLite snapshot without reserving the writer lock. */
  read<T>(fn: () => T): T;
  board(id: string): BoardRow | null;
  setArchived(id: string, archived: boolean): void;
  archivedIds(): string[];
  /** Every board with its live (non-deleted) element count, by id. */
  boardList(activity?: boolean): BoardListing[];
  liveElementCount(board: string): number;
  createBoard(id: string, init: { now: number; epoch?: string; title?: string; gcHorizonMs?: number }): BoardRow;
  setRev(board: string, rev: number, now: number): void;
  element(board: string, id: string): StoredElement | null;
  elements(board: string, query?: ElementQuery): StoredElement[];
  /** Live scene JSON in layer order, without per-element server metadata. */
  liveElements(board: string): CanonicalElement[];
  putElement(board: string, element: CanonicalElement, meta: ElementMeta): void;
  findTx(board: string, client: string, txId: string): TxRecord | null;
  lastHumanEdit(board: string): number | null;
  audit(board: string, after: number, limit: number): Omit<TxRecord, "ack">[];
  recordTx(record: TxRecord, noop?: boolean): void;
  /** Removes tombstones that became tombstones before `deletedBefore`; returns their ids and highest changed_rev. */
  purgeTombstones(board: string, deletedBefore: number): { ids: string[]; maxRev: number };
  setGcRev(board: string, rev: number): void;
  /** Drops tx rows older than `before`; returns how many. */
  trimTx(board: string, before: number): number;
  /**
   * Starts a new history for the board (a restore): a fresh epoch, so revisions a client knows no longer resume and it
   * takes a full snapshot, and no tx rows, so a resend cannot match the old history. Returns the new epoch.
   */
  rotateEpoch(board: string): string;
  /** Live diagram blocks, by id. */
  blocks(board: string): DiagramBlock[];
  block(board: string, id: string): DiagramBlock | null;
  /** Blocks changed after revision `since`: the block, or null when it was deleted (for resume). */
  blocksSince(board: string, since: number): { id: string; block: DiagramBlock | null }[];
  putBlock(board: string, block: DiagramBlock, rev: number): void;
  /** Marks a block deleted; returns false when there was no live block. */
  deleteBlock(board: string, id: string, rev: number): boolean;
  /** Saves (or replaces) a named snapshot of the given content. */
  putSnapshot(board: string, snapshot: SnapshotRow): void;
  snapshot(board: string, name: string): SnapshotRow | null;
  snapshotList(board: string): { name: string; createdAt: number; elementCount: number }[];
  snapshots(board: string): SnapshotRow[];
}

interface BoardSql {
  id: string;
  epoch: string;
  rev: number;
  title: string;
  created_at: number;
  updated_at: number;
  archived: number;
  gc_horizon_ms: number;
  gc_rev: number;
}
interface ElementSql {
  json: string;
  changed_rev: number;
  changed_by: string;
  deleted_at: number | null;
  fields: string;
}
interface TxSql {
  board: string;
  rev: number;
  epoch: string;
  client: string;
  tx_id: string;
  actor: string;
  at: number;
  summary: string;
  ack: string;
}

const boardRow = (r: BoardSql): BoardRow => ({
  id: r.id,
  epoch: r.epoch,
  rev: r.rev,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  archived: r.archived !== 0,
  gcHorizonMs: r.gc_horizon_ms,
  gcRev: r.gc_rev,
});
const storedElement = (r: ElementSql): StoredElement => ({
  element: JSON.parse(r.json) as CanonicalElement,
  changedRev: r.changed_rev,
  changedBy: r.changed_by,
  deletedAt: r.deleted_at,
  fieldClocks: JSON.parse(r.fields) as FieldClocks,
});

/** The store over a database opened with `openDatabase` (schema.ts). */
export class SqliteStore implements Store {
  constructor(readonly db: Database) {}

  atomic<T>(fn: () => T): T {
    // A nested call joins the outer transaction (bun:sqlite uses a savepoint), so callers can compose.
    return this.db.transaction(fn).immediate();
  }

  read<T>(fn: () => T): T {
    return this.db.transaction(fn).deferred();
  }

  setArchived(id: string, archived: boolean) {
    this.db.query("UPDATE boards SET archived=?,updated_at=? WHERE id=?").run(+archived, Date.now(), id);
  }
  archivedIds() {
    return (this.db.query("SELECT id FROM boards WHERE archived=1 ORDER BY id").all() as { id: string }[]).map(
      (r) => r.id,
    );
  }

  board(id: string): BoardRow | null {
    const r = this.db.query("SELECT * FROM boards WHERE id = ?").get(id) as BoardSql | null;
    return r ? boardRow(r) : null;
  }

  boardList(activity = false): BoardListing[] {
    // The tx table is pruned. Only report an edit time if the current revision is retained.
    const details = activity
      ? `, b.rev, b.updated_at AS updatedAt,
          (SELECT at FROM tx WHERE board=b.id AND rev=b.rev AND epoch=b.epoch) AS lastEditedAt,
          (SELECT count(*) FROM threads WHERE board=b.id AND deleted=0 AND resolved=0) AS openComments`
      : "";
    return this.db
      .query<BoardListing, []>(
        `SELECT b.id AS id, (SELECT count(*) FROM elements e WHERE e.board = b.id AND e.deleted = 0) AS elements
       ${details} FROM boards b ORDER BY b.id`,
      )
      .all();
  }

  liveElementCount(board: string): number {
    const row = this.db
      .query<{ count: number }, [string]>("SELECT count(*) AS count FROM elements WHERE board = ? AND deleted = 0")
      .get(board);
    return row?.count ?? 0;
  }

  createBoard(id: string, init: { now: number; epoch?: string; title?: string; gcHorizonMs?: number }): BoardRow {
    this.db
      .query(
        "INSERT INTO boards (id, epoch, rev, title, created_at, updated_at, gc_horizon_ms) VALUES (?, ?, 0, ?, ?, ?, ?)",
      )
      .run(
        id,
        init.epoch ?? crypto.randomUUID(),
        init.title ?? "",
        init.now,
        init.now,
        init.gcHorizonMs ?? GC_HORIZON_MS,
      );
    return this.board(id) as BoardRow;
  }

  setRev(board: string, rev: number, now: number): void {
    this.db.query("UPDATE boards SET rev = ?, updated_at = ? WHERE id = ?").run(rev, now, board);
  }

  element(board: string, id: string): StoredElement | null {
    const r = this.db
      .query("SELECT json, changed_rev, changed_by, deleted_at, fields FROM elements WHERE board = ? AND id = ?")
      .get(board, id) as ElementSql | null;
    return r ? storedElement(r) : null;
  }

  elements(board: string, query: ElementQuery = {}): StoredElement[] {
    const rows = this.db
      .query(
        `SELECT json, changed_rev, changed_by, deleted_at, fields FROM elements
         WHERE board = ? AND changed_rev > ? ${query.includeDeleted ? "" : "AND deleted = 0"}
         ORDER BY ord IS NULL, ord, id`,
      )
      .all(board, query.since ?? -1) as ElementSql[];
    return rows.map(storedElement);
  }

  liveElements(board: string): CanonicalElement[] {
    const rows = this.db
      .query("SELECT json FROM elements WHERE board = ? AND deleted = 0 ORDER BY ord IS NULL, ord, id")
      .values(board) as [string][];
    return rows.map(([json]) => JSON.parse(json) as CanonicalElement);
  }

  putElement(board: string, element: CanonicalElement, meta: ElementMeta): void {
    const deleted = element.isDeleted ? 1 : 0;
    this.db
      .query(
        `INSERT INTO elements (board, id, json, version, nonce, ord, deleted, deleted_at, changed_rev, changed_by, fields)
         VALUES ($board, $id, $json, $version, $nonce, $ord, $deleted, CASE WHEN $deleted = 1 THEN $now END, $rev, $by, $fields)
         ON CONFLICT (board, id) DO UPDATE SET
           json = excluded.json, version = excluded.version, nonce = excluded.nonce, ord = excluded.ord,
           deleted_at = CASE WHEN excluded.deleted = 0 THEN NULL WHEN elements.deleted = 1 THEN elements.deleted_at ELSE $now END,
           deleted = excluded.deleted, changed_rev = excluded.changed_rev, changed_by = excluded.changed_by,
           fields = excluded.fields`,
      )
      .run({
        board,
        id: element.id,
        json: JSON.stringify(element),
        version: element.version,
        nonce: element.versionNonce,
        ord: element.index,
        deleted,
        now: meta.now,
        rev: meta.rev,
        by: meta.by,
        fields: JSON.stringify(meta.fieldClocks ?? {}),
      });
  }

  findTx(board: string, client: string, txId: string): TxRecord | null {
    const r = this.db
      .query("SELECT * FROM tx WHERE board = ? AND client = ? AND tx_id = ?")
      .get(board, client, txId) as TxSql | null;
    if (!r) {
      const prior = this.db
        .query("SELECT receipt FROM noop_receipts WHERE board=? AND client=? AND tx_id=?")
        .get(board, client, txId) as { receipt: string } | null;
      return prior ? decodeTxRecord(JSON.parse(prior.receipt)) : null;
    }
    return decodeTxRecord({
      board: r.board,
      rev: r.rev,
      epoch: r.epoch,
      client: r.client,
      txId: r.tx_id,
      actor: JSON.parse(r.actor),
      at: r.at,
      summary: JSON.parse(r.summary),
      ack: JSON.parse(r.ack),
    });
  }

  lastHumanEdit(board: string) {
    const row = this.db
      .query("SELECT at FROM tx WHERE board=? AND json_extract(actor,'$.kind')='human' ORDER BY rev DESC LIMIT 1")
      .get(board) as { at: number } | null;
    return row?.at ?? null;
  }
  audit(board: string, after: number, limit: number) {
    const rows = this.db
      .query(
        "SELECT board, rev, epoch, client, tx_id, actor, at, summary FROM tx WHERE board=? AND rev>? ORDER BY rev LIMIT ?",
      )
      .all(board, after, limit) as Omit<TxSql, "ack">[];
    return rows.map(({ tx_id, actor, summary, ...row }) =>
      decodeTxAuditRecord({
        ...row,
        txId: tx_id,
        actor: JSON.parse(actor),
        summary: JSON.parse(summary),
      }),
    );
  }

  recordTx(t: TxRecord, noop = false): void {
    if (noop) {
      this.db
        .query("INSERT INTO noop_receipts VALUES(?,?,?,?,?)")
        .run(t.board, t.client, t.txId, t.at, JSON.stringify(t));
      return;
    }
    this.db
      .query(
        "INSERT INTO tx (board, rev, epoch, client, tx_id, actor, at, summary, ack) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        t.board,
        t.rev,
        t.epoch,
        t.client,
        t.txId,
        JSON.stringify(t.actor ?? {}),
        t.at,
        JSON.stringify(t.summary ?? {}),
        JSON.stringify(t.ack ?? {}),
      );
  }

  purgeTombstones(board: string, deletedBefore: number): { ids: string[]; maxRev: number } {
    const rows = this.db
      .query("DELETE FROM elements WHERE board = ? AND deleted = 1 AND deleted_at < ? RETURNING id, changed_rev")
      .all(board, deletedBefore) as { id: string; changed_rev: number }[];
    return { ids: rows.map((r) => r.id).sort(), maxRev: Math.max(0, ...rows.map((r) => r.changed_rev)) };
  }

  setGcRev(board: string, rev: number): void {
    this.db.query("UPDATE boards SET gc_rev = max(gc_rev, ?) WHERE id = ?").run(rev, board);
  }

  trimTx(board: string, before: number): number {
    return (
      this.db.query("DELETE FROM noop_receipts WHERE board=? AND at<?").run(board, before).changes +
      this.db.query("DELETE FROM tx WHERE board = ? AND at < ?").run(board, before).changes
    );
  }

  rotateEpoch(board: string): string {
    const epoch = crypto.randomUUID();
    this.atomic(() => {
      this.db.query("UPDATE boards SET epoch = ? WHERE id = ?").run(epoch, board);
      this.db.query("DELETE FROM noop_receipts WHERE board=?").run(board);
      this.db.query("DELETE FROM tx WHERE board = ?").run(board);
    });
    return epoch;
  }

  blocksSince(board: string, since: number): { id: string; block: DiagramBlock | null }[] {
    const rows = this.db
      .query("SELECT id, source, x, y, members, deleted FROM blocks WHERE board = ? AND changed_rev > ? ORDER BY id")
      .all(board, since) as (BlockSql & { deleted: number })[];
    return rows.map((r) => ({ id: r.id, block: r.deleted ? null : blockRow(r) }));
  }

  blocks(board: string): DiagramBlock[] {
    const rows = this.db
      .query("SELECT id, source, x, y, members FROM blocks WHERE board = ? AND deleted = 0 ORDER BY id")
      .all(board) as BlockSql[];
    return rows.map(blockRow);
  }

  block(board: string, id: string): DiagramBlock | null {
    const r = this.db
      .query("SELECT id, source, x, y, members FROM blocks WHERE board = ? AND id = ? AND deleted = 0")
      .get(board, id) as BlockSql | null;
    return r ? blockRow(r) : null;
  }

  putBlock(board: string, b: DiagramBlock, rev: number): void {
    this.db
      .query(
        `INSERT INTO blocks (board, id, source, x, y, members, deleted, changed_rev) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT (board, id) DO UPDATE SET source = excluded.source, x = excluded.x, y = excluded.y,
           members = excluded.members, deleted = 0, changed_rev = excluded.changed_rev`,
      )
      .run(board, b.id, b.source, b.x, b.y, JSON.stringify(b.members), rev);
  }

  deleteBlock(board: string, id: string, rev: number): boolean {
    return (
      this.db
        .query("UPDATE blocks SET deleted = 1, changed_rev = ? WHERE board = ? AND id = ? AND deleted = 0")
        .run(rev, board, id).changes > 0
    );
  }

  putSnapshot(board: string, s: SnapshotRow): void {
    const content = Bun.gzipSync(new TextEncoder().encode(JSON.stringify({ elements: s.elements, blocks: s.blocks })));
    this.db
      .query(
        `INSERT INTO snapshots (board, name, rev, created_at, content, element_count) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (board, name) DO UPDATE SET rev = excluded.rev, created_at = excluded.created_at,
           content = excluded.content, element_count=excluded.element_count`,
      )
      .run(board, s.name, s.rev, s.createdAt, content, s.elements.length);
    pinSnapshotFiles(this.db, board, s.name, s.elements);
  }

  snapshot(board: string, name: string): SnapshotRow | null {
    const r = this.db
      .query("SELECT name, rev, created_at, content FROM snapshots WHERE board = ? AND name = ?")
      .get(board, name) as SnapshotSql | null;
    return r ? snapshotRow(r) : null;
  }

  snapshotList(board: string) {
    return this.db
      .query(
        "SELECT name,created_at AS createdAt,element_count AS elementCount FROM snapshots WHERE board=? ORDER BY created_at,name",
      )
      .all(board) as { name: string; createdAt: number; elementCount: number }[];
  }

  snapshots(board: string): SnapshotRow[] {
    const rows = this.db
      .query("SELECT name, rev, created_at, content FROM snapshots WHERE board = ? ORDER BY created_at, name")
      .all(board) as SnapshotSql[];
    return rows.map(snapshotRow);
  }
}

interface BlockSql {
  id: string;
  source: string;
  x: number;
  y: number;
  members: string;
}
const blockRow = (r: BlockSql): DiagramBlock => ({
  id: r.id,
  source: r.source,
  x: r.x,
  y: r.y,
  members: JSON.parse(r.members) as string[],
});

interface SnapshotSql {
  name: string;
  rev: number;
  created_at: number;
  content: Uint8Array;
}
function snapshotRow(r: SnapshotSql): SnapshotRow {
  const { elements, blocks } = decodeSnapshotContent(
    JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(r.content)))),
  );
  return { name: r.name, rev: r.rev, createdAt: r.created_at, elements, blocks };
}
