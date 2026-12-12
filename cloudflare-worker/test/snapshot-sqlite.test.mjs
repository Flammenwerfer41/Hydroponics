import test from "node:test";
import assert from "node:assert/strict";
import { DATABASE_TABLES } from "../scripts/backup-support.mjs";
import { restoreSnapshot } from "../scripts/snapshot-sqlite.mjs";

const schema = DATABASE_TABLES.map(t => `CREATE TABLE "${t}"(id INTEGER PRIMARY KEY);`).join("\n");
const fixture = `PRAGMA defer_foreign_keys=TRUE;
${schema}
CREATE TABLE station_events(id INTEGER REFERENCES readings(id), note TEXT);
INSERT INTO station_events VALUES (1,'테스트;''ok');
INSERT INTO readings VALUES (1);`;

test("restores out-of-order references and counts optional tables", () => {
  const counts = restoreSnapshot(Buffer.from(fixture), ":memory:");
  assert.equal(counts.station_events, 1);
  assert.equal(counts.readings, 1);
  assert.equal(counts.sensors, 0);
});

test("rejects incomplete schema, invalid SQL and dangling references", () => {
  for (const sql of ["CREATE TABLE readings(id);", fixture + "INSERT INTO", fixture + "\0", fixture + "DELETE FROM readings;"]) {
    assert.throws(() => restoreSnapshot(sql, ":memory:"));
  }
});
