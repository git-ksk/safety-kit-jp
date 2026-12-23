// Persistent update-check record for the weekly data check (Q-04).
//
// The bundled manifest only carries a record when a changed generation
// is proposed; a no-diff success or a failure must not rewrite the
// bundled data (or its retrievedAt) just to leave a trace. This script
// maintains the separate record file the next run reads back, so the
// last successful check survives across no-diff and failed runs.
// Storage transport (how the file reaches the next run) is the
// workflow's concern; this script owns only the record transition.
//
// Record file shape (version 1):
//   { version: 1, bundledRetrievedAt, record }
// where `record` is the same DataUpdateCheckRecord the manifest
// carries (never-run / succeeded / failed) and bundledRetrievedAt
// binds the record to the bundled generation it was checked against.
// A missing or malformed previous file is "unknown": a failure then
// records lastSucceededAt: null rather than inventing a past success.
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseJsonStrict } from "./verify-data.mjs";

const canonicalMs = (value) => {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
};

// Bundled retrieval times may use the older zoned ISO form the reader
// accepts; reject impossible calendar dates instead of normalizing.
const retrievalMs = (value) => {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  if (!match) return null;
  const day = Date.parse(match[1] + "T00:00:00.000Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const exactKeys = (value, keys) =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");

// Validate a stored record with the same rules the manifest reader
// applies; anything else is unknown and contributes no past success.
function validRecord(record) {
  if (exactKeys(record, ["status"]) && record.status === "never-run") return record;
  if (exactKeys(record, ["status", "attemptedAt", "checkedAt", "changed"]) &&
      record.status === "succeeded" && typeof record.changed === "boolean") {
    const attempted = canonicalMs(record.attemptedAt);
    const checked = canonicalMs(record.checkedAt);
    if (attempted !== null && checked !== null && checked >= attempted) return record;
    return null;
  }
  if (exactKeys(record, ["status", "attemptedAt", "lastSucceededAt"]) &&
      record.status === "failed") {
    const attempted = canonicalMs(record.attemptedAt);
    const last = record.lastSucceededAt === null
      ? null : canonicalMs(record.lastSucceededAt);
    if (attempted !== null &&
        (record.lastSucceededAt === null || (last !== null && last <= attempted))) {
      return record;
    }
    return null;
  }
  return null;
}

async function readPrevious(path) {
  let parsed;
  try {
    parsed = parseJsonStrict(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return null; // unreadable/malformed previous record: unknown
  }
  if (!exactKeys(parsed, ["version", "bundledRetrievedAt", "record"]) ||
      parsed.version !== 1 || retrievalMs(parsed.bundledRetrievedAt) === null) {
    return null;
  }
  return validRecord(parsed.record);
}

function lastSucceededAt(previous) {
  if (previous?.status === "succeeded") return previous.checkedAt;
  if (previous?.status === "failed") return previous.lastSucceededAt;
  return null;
}

async function main(args) {
  const [recordPath, outcome, attemptedAt, ...rest] = args;
  const usage = "usage: update-check-record.mjs <record-file> " +
    "succeeded <attemptedAt> <checkedAt> <true|false> <bundledRetrievedAt> | " +
    "failed <attemptedAt> <bundledRetrievedAt>";
  if (!recordPath || canonicalMs(attemptedAt) === null) throw new Error(usage);
  const attemptedMs = canonicalMs(attemptedAt);
  if (attemptedMs > Date.now()) throw new Error("attemptedAt is in the future");

  let record;
  let bundledRetrievedAt;
  if (outcome === "succeeded" && rest.length === 3) {
    const [checkedAt, changed, retrievedAt] = rest;
    bundledRetrievedAt = retrievedAt;
    const checkedMs = canonicalMs(checkedAt);
    const retrievedMs = retrievalMs(retrievedAt);
    if (checkedMs === null || retrievedMs === null ||
        (changed !== "true" && changed !== "false")) throw new Error(usage);
    if (checkedMs < attemptedMs || checkedMs < retrievedMs ||
        checkedMs > Date.now() ||
        (changed === "true" && retrievedMs < attemptedMs)) {
      throw new Error("invalid update-check chronology");
    }
    record = { status: "succeeded", attemptedAt, checkedAt, changed: changed === "true" };
  } else if (outcome === "failed" && rest.length === 1) {
    [bundledRetrievedAt] = rest;
    if (retrievalMs(bundledRetrievedAt) === null) throw new Error(usage);
    record = null; // filled from the previous record below
  } else {
    throw new Error(usage);
  }

  const previous = await readPrevious(recordPath);
  // A newer record must not be overwritten by an older or repeated
  // attempt (e.g. a retried job replaying an earlier outcome).
  if (previous && previous.status !== "never-run" &&
      attemptedMs <= canonicalMs(previous.attemptedAt)) {
    throw new Error("attemptedAt is not after the previous recorded attempt");
  }
  if (record === null) {
    record = { status: "failed", attemptedAt, lastSucceededAt: lastSucceededAt(previous) };
  }

  const dir = await mkdtemp(join(dirname(recordPath), ".update-check-record-"));
  try {
    const tmp = join(dir, "record.json");
    await writeFile(tmp, JSON.stringify(
      { version: 1, bundledRetrievedAt, record }, null, 2) + "\n");
    await rename(tmp, recordPath);
  } finally {
    await rm(dir, { recursive: true });
  }
  console.log(`update-check-record: ${record.status} attempt ${attemptedAt} ` +
    `(bundled retrievedAt ${bundledRetrievedAt} unchanged)`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`update-check-record: ${error.message}`);
  process.exitCode = 1;
});
