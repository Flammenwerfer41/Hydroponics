import { DatabaseSync } from "node:sqlite";
import { snapshotTables } from "./backup-support.mjs";

// SQLite steps through the script natively without retaining a batch result per INSERT.
export function restoreSnapshot(sql, path) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    const source = sql.toString("utf8");
    if (source.includes("\0")) throw new Error("Invalid SQL: embedded NUL");
    try {
      db.exec("BEGIN");
      db.exec(source);
      db.exec("COMMIT");
    } catch (error) {
      // SQLite diagnostics can include private row values.
      throw new Error(`SQLite restore failed (SQLite code ${error.errcode ?? "unknown"})`);
    }
    if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") {
      throw new Error("SQLite integrity check failed");
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("SQLite foreign key check failed");
    }
    return Object.fromEntries(snapshotTables(source).map(table => [
      table, db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
    ]));
  } finally {
    db.close();
  }
}
