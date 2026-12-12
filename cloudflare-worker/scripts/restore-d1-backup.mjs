import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { compareTableCounts, verifyArtifact } from "./backup-support.mjs";
import { restoreSnapshot } from "./snapshot-sqlite.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const manifestArgument = argument("--manifest");
const archiveArgument = argument("--archive");
const persistenceArgument = argument("--persist-to");
if (!manifestArgument || !archiveArgument || !persistenceArgument) {
  console.error("Usage: node scripts/restore-d1-backup.mjs --manifest <file> --archive <file> --persist-to <new-directory>");
  process.exit(2);
}

const manifestPath = resolve(manifestArgument);
const archivePath = resolve(archiveArgument);
const persistencePath = resolve(persistenceArgument);
if (existsSync(persistencePath)) {
  console.error("Restore target already exists; choose a new directory to prevent accidental overwrite");
  process.exit(2);
}

let created = false;
try {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const archive = readFileSync(archivePath);
  const sql = verifyArtifact(archive, manifest?.artifacts?.database);
  mkdirSync(persistencePath, { recursive: false });
  created = true;
  const restoredCounts = restoreSnapshot(sql, join(persistencePath, "snapshot.sqlite"));
  const mismatches = compareTableCounts(manifest.snapshot_table_counts, restoredCounts);
  if (mismatches.length) {
    throw new Error(`Restore row-count comparison failed: ${JSON.stringify(mismatches)}`);
  }

  console.log(JSON.stringify({
    status: "verified",
    restored_to: persistencePath,
    table_counts: restoredCounts
  }, null, 2));
} catch (error) {
  if (created) rmSync(persistencePath, { recursive: true, force: true });
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
