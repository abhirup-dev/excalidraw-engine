import { Database } from "bun:sqlite";
/** Fixture writer for pre-migration backups. No grant or token tables. */
export function openStore(file: string) {
  const db = new Database(file);
  db.exec("CREATE TABLE IF NOT EXISTS reviews(board TEXT PRIMARY KEY, version INTEGER, value TEXT)");
  return {
    write(board: string, version: number, value: string) {
      return db.query("INSERT INTO reviews VALUES(?,?,?)").run(board, version + 1, value).changes === 1;
    },
    read(board: string) {
      return db.query("SELECT version,value FROM reviews WHERE board=?").get(board) as {
        version: number;
        value: string;
      };
    },
    close() {
      db.close();
    },
  };
}
