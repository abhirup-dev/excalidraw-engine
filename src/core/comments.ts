import { applyComments, commentDiff, readReview, type Review, type Thread } from "../protocol/comments.ts";
import { type Author, MAX_REVIEW } from "../protocol/ops.ts";
import { type DiscussionChange, discussionChangeSchema } from "../protocol/discussion.ts";
import type { SqliteStore } from "./store.ts";
import type { Ack } from "./tx.ts";

export type { DiscussionChange };
export class DiscussionTooLarge extends Error {}
type ThreadRow = { id: string; ids: string; created_at: number; resolved: number };
type MessageRow = {
  id: string;
  thread: string;
  text: string;
  links: string;
  created_at: number;
  edited_at: number | null;
  author: string;
};

export class Comments {
  constructor(private readonly store: SqliteStore) {}
  private get db() {
    return this.store.db;
  }
  since(board: string, rev: number) {
    const rows = this.db.query("SELECT id, deleted FROM threads WHERE board=? AND changed_rev>?").all(board, rev) as {
      id: string;
      deleted: number;
    }[];
    if (!rows.length) return [];
    const changed = new Set(rows.map((r) => r.id));
    return [
      ...this.read(board).threads.filter((t) => changed.has(t.id)),
      ...rows.filter((r) => r.deleted).map((r) => ({ id: r.id, deleted: true })),
    ];
  }

  read(board: string) {
    const meta = this.db
      .query("SELECT discussion_version AS version,discussion_labels AS labels FROM boards WHERE id=?")
      .get(board) as { version: number; labels: string } | null;
    if (!meta?.version) return { version: 0, value: null, threads: [] as Thread[], labels: {} };
    const rows = this.db
      .query("SELECT * FROM threads WHERE board=? AND deleted=0 ORDER BY position,id")
      .all(board) as ThreadRow[];
    const threads = new Map<string, Thread>();
    for (const row of rows)
      threads.set(row.id, {
        id: row.id,
        ids: JSON.parse(row.ids),
        resolved: !!row.resolved,
        created: row.created_at,
        messages: [],
      });
    const messages = this.db
      .query("SELECT * FROM messages WHERE board=? AND deleted=0 ORDER BY position,id")
      .all(board) as MessageRow[];
    for (const m of messages)
      threads.get(m.thread)?.messages.push({
        id: m.id,
        text: m.text,
        created: m.created_at,
        links: JSON.parse(m.links),
        ...(m.edited_at === null ? {} : { edited: m.edited_at }),
        author: JSON.parse(m.author || "{}"),
      });
    const review: Review = { threads: [...threads.values()], labels: JSON.parse(meta.labels) };
    return { version: meta.version, value: JSON.stringify(review), ...review };
  }

  commit(board: string, change: DiscussionChange, who: Author): Ack | null {
    const parsed = discussionChangeSchema.parse(change);
    return this.store.atomic(() => {
      const row = this.store.board(board);
      if (!row) throw Error("Board does not exist");
      const current = this.read(board);
      if (current.version !== parsed.version) return null;
      const before = readReview(current.value);
      const next = applyComments(before, parsed.ops, parsed.labels);
      const ids = new Set<string>();
      for (const t of next.threads) {
        if (!t.id || ids.has(t.id)) throw Error("Duplicate or empty thread id");
        ids.add(t.id);
        const messages = new Set<string>();
        for (const m of t.messages) {
          if (messages.has(m.id)) throw Error("Invalid comment message");
          messages.add(m.id);
        }
      }
      const rev = row.rev + 1,
        at = Date.now(),
        tx = crypto.randomUUID();
      const ops = commentDiff(before, next);
      const author = JSON.stringify(who.actor);
      const version = current.version + 1;
      if (!Number.isSafeInteger(version) || version < 1) throw Error("Invalid discussion version");
      this.db
        .query("UPDATE boards SET discussion_version=?,discussion_labels=? WHERE id=?")
        .run(version, JSON.stringify(next.labels), board);
      const positions = new Map(next.threads.map((t, i) => [t.id, i]));
      for (const op of ops) {
        if (op.op === "comment.delete") {
          this.db.query("UPDATE threads SET deleted=1,changed_rev=? WHERE board=? AND id=?").run(rev, board, op.id);
          this.db
            .query("UPDATE messages SET deleted=1,changed_rev=? WHERE board=? AND thread=?")
            .run(rev, board, op.id);
        } else if (op.op === "comment.resolve") {
          this.db
            .query("UPDATE threads SET resolved=?,changed_rev=? WHERE board=? AND id=?")
            .run(+op.resolved, rev, board, op.id);
        } else {
          const t = op.thread;
          this.db
            .query(`INSERT INTO threads(board,id,ids,resolved,created_at,changed_rev,position) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(board,id) DO UPDATE SET ids=excluded.ids,resolved=excluded.resolved,changed_rev=excluded.changed_rev,deleted=0,position=excluded.position`)
            .run(board, t.id, JSON.stringify(t.ids), +t.resolved, t.created, rev, positions.get(t.id)!);
          this.db
            .query("UPDATE messages SET deleted=1,changed_rev=? WHERE board=? AND thread=? AND deleted=0")
            .run(rev, board, t.id);
          for (const [i, m] of t.messages.entries())
            this.db
              .query(`INSERT INTO messages(board,thread,id,text,links,author,created_at,edited_at,changed_rev,position) VALUES(?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(board,thread,id) DO UPDATE SET text=excluded.text,links=excluded.links,edited_at=excluded.edited_at,changed_rev=excluded.changed_rev,deleted=0,position=excluded.position`)
              .run(board, t.id, m.id, m.text, JSON.stringify(m.links), author, m.created, m.edited ?? null, rev, i);
        }
      }
      if (Buffer.byteLength(this.read(board).value ?? "", "utf8") > MAX_REVIEW)
        throw new DiscussionTooLarge("Discussion too large");
      this.store.setRev(board, rev, at);
      this.store.recordTx({
        board,
        rev,
        epoch: row.epoch,
        txId: tx,
        ...who,
        at,
        summary: { comments: ops.map((o) => o.op) },
        ack: { rev, results: [], elements: [] },
      });
      return { ok: true, board, rev, epoch: row.epoch, tx, ...who, results: [], elements: [] };
    });
  }
}
