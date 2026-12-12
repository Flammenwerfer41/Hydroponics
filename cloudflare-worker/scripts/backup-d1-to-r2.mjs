import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactMetadata,
  cloudflareAccessHeaders,
  gzipArtifact,
  jstDateParts,
  previousJstDate
} from "./backup-support.mjs";
import { restoreSnapshot } from "./snapshot-sqlite.mjs";

const DATABASE = process.env.HYDRO_BACKUP_DATABASE || "hydroponics";
const BUCKET = process.env.HYDRO_BACKUP_BUCKET || "hydroponics-backups";
const HISTORY_URL = process.env.HYDRO_HISTORY_URL ||
  "https://hydroponics-jma-weather.flammenwerfer41.workers.dev";
const DRY_RUN = process.argv.includes("--dry-run");
const LOCAL_SOURCE = process.argv.includes("--local");
const sourceIndex = process.argv.indexOf("--source-dir");
const SOURCE_DIRECTORY = sourceIndex >= 0 ? process.argv[sourceIndex + 1] : null;
const outputIndex = process.argv.indexOf("--output-dir");
const OUTPUT_DIRECTORY = outputIndex >= 0 ? process.argv[outputIndex + 1] : null;
const WRANGLER = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

function wrangler(args, options = {}) {
  try {
    return execFileSync(process.execPath, [WRANGLER, ...args], {
      cwd: new URL("..", import.meta.url),
      encoding: options.encoding ?? "utf8",
      env: process.env,
      stdio: options.stdio ?? ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    if (args[0] === "d1") throw new Error(`D1 export failed (exit ${error.status})`);
    const detail = [error?.stdout, error?.stderr].filter(Boolean).join("\n").trim();
    throw new Error(detail || `Wrangler command failed: ${args.slice(0, 3).join(" ")}`);
  }
}

function putObject(key, file, contentType) {
  if (DRY_RUN) return;
  const args = [
    "r2", "object", "put", `${BUCKET}/${key}`,
    "--file", file,
    "--content-type", contentType,
    "--remote"
  ];
  wrangler(args, { stdio: "inherit" });
}

function validateSql(sql) {
  const text = sql.toString("utf8");
  if (sql.length < 256 || !text.includes("CREATE TABLE") || !text.includes("readings")) {
    throw new Error("D1 export is incomplete or does not contain the expected schema");
  }
}

async function sensorExport(date) {
  const response = await fetch(`${HISTORY_URL}/admin/api/export.json?date=${date}`, {
    headers: cloudflareAccessHeaders(process.env.CF_ACCESS_CLIENT_ID, process.env.CF_ACCESS_CLIENT_SECRET)
  });
  if (!response.ok) throw new Error(`Sensor export failed with HTTP ${response.status}`);
  return response.json();
}

function sensorPath(date) {
  return `sensor/daily/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.json.gz`;
}

async function fillMissing(input, yesterday, temporary) {
  const dates = [...new Set(input.split(",").map(date => date.trim()))];
  if (dates.length > 14 || dates.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    date > yesterday || new Date(date).toISOString().slice(0, 10) !== date)) {
    throw new Error("Expected up to 14 completed calendar dates");
  }
  for (const date of dates) {
    const key = sensorPath(date);
    const file = join(temporary, date + ".gz");
    try {
      wrangler(["r2", "object", "get", `${BUCKET}/${key}`, "--remote", "--file", file]);
      console.log("Already archived:", date);
      continue;
    } catch (error) {
      if (!error.message.includes("The specified key does not exist")) throw error;
    }
    const data = await sensorExport(date);
    const start = Date.parse(date + "T00:00:00+09:00");
    if (!Array.isArray(data.readings) || !data.readings.length || data.count !== data.readings.length ||
        !data.readings.every(row => {
          const elapsed = Date.parse(row.measured_at) - start;
          return elapsed >= 0 && elapsed < 86400000;
        })) throw new Error("Invalid sensor archive: " + date);
    writeFileSync(file, gzipArtifact(Buffer.from(JSON.stringify(data, null, 2) + "\n")));
    putObject(key, file, "application/gzip");
    console.log("Validated sensor archive:", date, data.count);
  }
}

async function main() {
  if (LOCAL_SOURCE && !SOURCE_DIRECTORY) {
    throw new Error("--local requires --source-dir <Wrangler project directory>");
  }
  if (OUTPUT_DIRECTORY && existsSync(OUTPUT_DIRECTORY)) {
    throw new Error("--output-dir must point to a new directory");
  }
  const now = new Date();
  const generatedAt = now.toISOString();
  const { year, month, day, weekday } = jstDateParts(now);
  const stamp = generatedAt.replaceAll(":", "-").replace(".", "-");
  const yesterday = previousJstDate(now);
  const temporary = mkdtempSync(join(tmpdir(), "hydroponics-backup-"));

  try {
    if (process.env.HYDRO_SENSOR_DATES) {
      return await fillMissing(process.env.HYDRO_SENSOR_DATES, yesterday, temporary);
    }
    const sqlPath = join(temporary, "hydroponics.sql");
    const exportArguments = [
      "d1", "export", DATABASE,
      "--output", sqlPath,
      "--skip-confirmation"
    ];
    if (LOCAL_SOURCE) exportArguments.push("--local", "--cwd", SOURCE_DIRECTORY);
    else exportArguments.push("--remote");
    console.time("D1 export");
    wrangler(exportArguments); // Never log signed download URLs.
    console.timeEnd("D1 export");

    const sql = readFileSync(sqlPath);
    validateSql(sql);
    console.log("SQL bytes:", sql.length);
    console.time("SQLite restore and validation");
    const tableCounts = restoreSnapshot(sql, join(temporary, "validation.sqlite"));
    console.timeEnd("SQLite restore and validation");
    console.time("Compression");
    const sqlArchive = gzipArtifact(sql);
    const sqlArchivePath = `${sqlPath}.gz`;
    writeFileSync(sqlArchivePath, sqlArchive);

    console.timeEnd("Compression");
    console.time("Sensor export");

    const sensorObject = await sensorExport(yesterday);
    const sensorJson = Buffer.from(`${JSON.stringify(sensorObject, null, 2)}\n`, "utf8");
    const sensorArchive = gzipArtifact(sensorJson);
    const sensorArchivePath = join(temporary, "sensor.json.gz");
    writeFileSync(sensorArchivePath, sensorArchive);
    console.timeEnd("Sensor export");

    const dailySqlKey = `d1/daily/${year}/${month}/${day}/hydroponics-${stamp}.sql.gz`;
    const sensorKey = sensorPath(yesterday);
    const manifestKey = `manifests/daily/${year}/${month}/${day}/manifest-${stamp}.json`;
    const artifacts = {
      database: artifactMetadata(sql, sqlArchive, dailySqlKey, "application/sql"),
      sensor: artifactMetadata(sensorJson, sensorArchive, sensorKey, "application/json")
    };

    const manifest = {
      schema_version: 1,
      generated_at: generatedAt,
      timezone: "Asia/Tokyo",
      database: DATABASE,
      source: "Cloudflare D1",
      snapshot_table_counts: tableCounts,
      sensor_archive_date: yesterday,
      artifacts
    };
    const manifestPath = join(temporary, "manifest.json");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    if (OUTPUT_DIRECTORY) {
      mkdirSync(OUTPUT_DIRECTORY, { recursive: false });
      copyFileSync(sqlArchivePath, join(OUTPUT_DIRECTORY, "database.sql.gz"));
      copyFileSync(sensorArchivePath, join(OUTPUT_DIRECTORY, "sensor.json.gz"));
      copyFileSync(manifestPath, join(OUTPUT_DIRECTORY, "manifest.json"));
    }

    console.time("R2 publication");
    putObject(dailySqlKey, sqlArchivePath, "application/gzip");
    putObject(sensorKey, sensorArchivePath, "application/gzip");
    putObject(manifestKey, manifestPath, "application/json");
    putObject("manifests/latest.json", manifestPath, "application/json");

    if (weekday === "Sun") {
      const weeklySqlKey = `d1/weekly/${year}/${month}/${day}/hydroponics-${stamp}.sql.gz`;
      const weeklyManifest = structuredClone(manifest);
      weeklyManifest.artifacts.database.key = weeklySqlKey;
      const weeklyManifestPath = join(temporary, "weekly-manifest.json");
      writeFileSync(weeklyManifestPath, `${JSON.stringify(weeklyManifest, null, 2)}\n`, "utf8");
      putObject(weeklySqlKey, sqlArchivePath, "application/gzip");
      putObject(`manifests/weekly/${year}/${month}/${day}/manifest-${stamp}.json`, weeklyManifestPath, "application/json");
      putObject("manifests/latest-weekly.json", weeklyManifestPath, "application/json");
    }

    console.timeEnd("R2 publication");
    console.log(JSON.stringify({
      status: DRY_RUN ? "validated" : "uploaded",
      source_mode: LOCAL_SOURCE ? "local" : "remote",
      bucket: BUCKET,
      output_directory: OUTPUT_DIRECTORY,
      manifest: manifestKey,
      table_counts: tableCounts,
      artifacts
    }, null, 2));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
