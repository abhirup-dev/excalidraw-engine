import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Comments } from "../src/core/comments.ts";
import { SqliteStore } from "../src/core/store.ts";
import { openDatabase } from "../src/core/schema.ts";
import { Registry } from "../src/sidecar/boards.ts";
import { readReview } from "../client/annotations/model.ts";
import { commentDiff } from "../src/protocol/comments.ts";
import { REVIEW_PATH } from "./fixtures/base.ts";

test("legacy reviews migrate once, and the author of each message survives edits, conflicts and restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "discussion-"));
  const file = join(root, "boards.db"),
    old = join(root, "legacy.sqlite");
  const legacy = new Database(old);
  legacy.exec("CREATE TABLE reviews(board TEXT PRIMARY KEY,version INTEGER,value TEXT)");
  legacy.query("INSERT INTO reviews VALUES(?,?,?)").run("b", 7, readFileSync(REVIEW_PATH, "utf8"));
  legacy.close();
  const bytes = readFileSync(old);
  const db = openDatabase(file);
  try {
    const store = new SqliteStore(db);
    store.createBoard("b", { now: 1 });
    const comments = new Comments(store, old);
    const boards = new Registry(
      async () => [],
      () => {},
      undefined,
      undefined,
      undefined,
      { store, comments },
    );
    const live = boards.get("b");
    const frames: unknown[] = [];
    await boards.v2Subscribe(
      { client: { id: "s", kind: "web" }, actor: { kind: "human" }, send: (s) => frames.push(JSON.parse(s)) },
      "b",
    );
    const original = comments.read("b");
    expect(original.version).toBe(7);
    expect(frames[0]).toMatchObject({ type: "snapshot", comments: original.threads });
    const before = readReview(original.value);
    const next = readReview(original.value);
    const thread = next.threads[0]!;
    thread.messages.push({ id: "reply", created: 5, links: ["shape"], text: "Hello", author: { name: "forged" } });
    const who = { client: "browser", actor: { kind: "human", tailscale: "person@test" } };
    const change = { version: 7, ops: commentDiff(before, next), labels: next.labels };
    const [first, second] = await Promise.all([live.changeComments(change, who), live.changeComments(change, who)]);
    expect(first.conflict).toBe(false);
    expect(second.conflict).toBe(true);
    expect(frames.at(-1)).toMatchObject({ type: "delta", rev: 2 });
    expect(first.review.threads[0]?.messages.at(-1)?.author).toEqual(who.actor);
    thread.messages.at(-1)!.text = "Updated";
    await live.changeComments(
      { version: 8, ops: [{ op: "comment.put", thread }], labels: next.labels },
      { client: "agent", actor: { kind: "agent" } },
    );
    await live.changeComments(
      { version: 9, ops: [{ op: "comment.resolve", id: thread.id, resolved: true }], labels: next.labels },
      who,
    );
    expect(comments.read("b").threads[0]).toMatchObject({ resolved: true });
    expect(db.query("SELECT text,author FROM messages WHERE id='reply'").get()).toEqual({
      text: "Updated",
      author: JSON.stringify(who.actor),
    });
    await expect(
      live.changeComments(
        { version: 10, ops: [{ op: "comment.put", thread: { ...thread, messages: [] } }], labels: {} },
        who,
      ),
    ).rejects.toThrow();
    expect(comments.read("b").version).toBe(10);
    await live.changeComments({ version: 10, ops: [{ op: "comment.delete", id: thread.id }], labels: {} }, who);
    expect(db.query("SELECT deleted FROM messages WHERE id='reply'").get()).toEqual({ deleted: 1 });
    db.close();
    const reopened = openDatabase(file);
    try {
      const again = new Comments(new SqliteStore(reopened), old);
      expect(again.migrate("b")).toBeUndefined();
      expect(again.read("b").version).toBe(11);
      expect(again.read("b").threads.some((t) => t.id === thread.id)).toBe(false);
      expect(readFileSync(old)).toEqual(bytes);
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
