import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { mkdirSync, chmodSync } from "node:fs";
import { isLocalBoardId } from "../canvas/protocol";
import { publicOrigin } from "./public-origin";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const WEEK = 7 * 86400000;
export function openStore(file?: string) {
  let path = file;
  if (!path) {
    const dir = homedir() + "/.local/state/agent-boards-mobile";
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    path = dir + "/links.sqlite";
  }
  const db = new Database(path);
  if (path !== ":memory:") chmodSync(path, 0o600);
  db.exec(
    "PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS links(hash TEXT PRIMARY KEY, board TEXT, expires INTEGER); CREATE TABLE IF NOT EXISTS reviews(board TEXT PRIMARY KEY, version INTEGER, value TEXT)",
  );
  function read(board: string) {
    return (
      (db.query("SELECT version,value FROM reviews WHERE board=?").get(board) as {
        version: number;
        value: string | null;
      } | null) ?? { version: 0, value: null }
    );
  }
  return {
    db,
    /** Mints a link for one board. `ttl` (ms) defaults to seven days. */
    grant(board: string, base = publicOrigin(), ttl = WEEK) {
      if (!isLocalBoardId(board)) throw Error("Invalid board");
      const token = randomBytes(32).toString("base64url");
      db.query("DELETE FROM links WHERE expires<=?").run(Date.now());
      db.query("INSERT INTO links VALUES(?,?,?)").run(digest(token), board, Date.now() + ttl);
      return base + "/boards/" + board + "#" + token;
    },
    allowed(board: string, token: string) {
      if (typeof board !== "string" || typeof token !== "string" || token.length > 128) return false;
      return !!db
        .query("SELECT 1 FROM links WHERE hash=? AND board=? AND expires>?")
        .get(digest(token), board, Date.now());
    },
    revoke(board: string) {
      db.query("DELETE FROM links WHERE board=?").run(board);
    },
    read,
    /** Compare-and-swap on the review version; false when `version` is stale or invalid. */
    write(board: string, version: number, value: string) {
      if (
        !isLocalBoardId(board) ||
        !Number.isSafeInteger(version) ||
        version < 0 ||
        typeof value !== "string"
      )
        return false;
      return db
        .transaction(() => {
          if (read(board).version !== version) return false;
          db.query("INSERT OR REPLACE INTO reviews VALUES(?,?,?)").run(board, version + 1, value);
          return true;
        })
        .immediate();
    },
    close() {
      db.close();
    },
  };
}
