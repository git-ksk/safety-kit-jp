// Persistent update-check record for the weekly data check (Q-04).
//
// The bundled manifest only carries a record when a changed generation
// is proposed; a no-diff success or a failure must not rewrite the
// bundled data (or its retrievedAt) just to leave a trace. This script
// maintains the separate record file the next run reads back, so the
// last successful check survives across no-diff and failed runs.
// Storage transport (how the file reaches the next run) is the
// workflow's concern; this script owns only the record transition and
// expects the workflow to serialize writers.
//
// Record file shape (version 1):
//   { version: 1, bundledRetrievedAt, record }
// where `record` is the same DataUpdateCheckRecord the manifest
// carries (never-run / succeeded / failed) and bundledRetrievedAt
// binds the record to the bundled generation it was checked against.
// A failure carries a validated prior success only for the same bound
// generation (from the sidecar and/or the adopted bundled manifest). A missing or malformed previous file contributes no success.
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
  if (!match || match[0] !== value) return null;
  const day = Date.parse(match[1] + "T00:00:00.000Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const exactKeys = (value, keys) =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// Apply the manifest reader's timestamp rules and check the envelope's
// generation binding before a stored result can inform a transition.
function validRecord(record, retrievedAt, now) {
  const retrieved = retrievalMs(retrievedAt);
  if (retrieved === null || retrieved > now) return false;
  if (exactKeys(record, ["status"]) && record.status === "never-run") return true;
  if (exactKeys(record, ["status", "attemptedAt", "checkedAt", "changed"]) &&
      record.status === "succeeded" && typeof record.changed === "boolean") {
    const attempted = canonicalMs(record.attemptedAt);
    const checked = canonicalMs(record.checkedAt);
    return attempted !== null && checked !== null && checked >= attempted &&
      checked >= retrieved && checked <= now &&
      (!record.changed || (canonicalMs(retrievedAt) !== null && attempted <= retrieved));
  }
  if (exactKeys(record, ["status", "attemptedAt", "lastSucceededAt"]) &&
      record.status === "failed") {
    const attempted = canonicalMs(record.attemptedAt);
    const last = canonicalMs(record.lastSucceededAt);
    return attempted !== null && retrieved <= attempted && attempted <= now &&
      (record.lastSucceededAt === null || (last !== null && retrieved <= last && last <= attempted));
  }
  return false;
}

async function readPrevious(path, now) {
  let contents;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error; // Never overwrite a record we could not read.
  }
  let parsed;
  try {
    parsed = parseJsonStrict(contents);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!exactKeys(parsed, ["version", "bundledRetrievedAt", "record"]) ||
      parsed.version !== 1 || !validRecord(parsed.record, parsed.bundledRetrievedAt, now)) {
    return null;
  }
  return parsed;
}

function lastSucceededAt(previous) {
  if (previous?.status === "succeeded") return previous.checkedAt;
  if (previous?.status === "failed") return previous.lastSucceededAt;
  return null;
}

async function main(args) {
  const position = args.indexOf("--bundled-manifest");
  const bundledManifest = position >= 0 && position === args.length - 2 ? args[position + 1] : null;
  const [recordPath, outcome, attemptedAt, ...rest] =
    bundledManifest ? args.slice(0, position) : args;
  const usage = "usage: update-check-record.mjs <record-file> " +
    "succeeded <attemptedAt> <checkedAt> <true|false> <bundledRetrievedAt> | " +
    "failed <attemptedAt> <bundledRetrievedAt>; " +
    "optional: --bundled-manifest <published-manifest>";
  if (!recordPath || canonicalMs(attemptedAt) === null) throw new Error(usage);
  const attemptedMs = canonicalMs(attemptedAt);
  const now = Date.now();
  if (attemptedMs > now) throw new Error("attemptedAt is in the future");

  let record;
  let bundledRetrievedAt;
  if (outcome === "succeeded" && rest.length === 3) {
    const [checkedAt, changed, retrievedAt] = rest;
    bundledRetrievedAt = retrievedAt;
    if (changed !== "true" && changed !== "false") throw new Error(usage);
    record = { status: "succeeded", attemptedAt, checkedAt, changed: changed === "true" };
  } else if (outcome === "failed" && rest.length === 1) {
    [bundledRetrievedAt] = rest;
    record = { status: "failed", attemptedAt, lastSucceededAt: null };
  } else {
    throw new Error(usage);
  }

  if (!validRecord(record, bundledRetrievedAt, now)) {
    throw new Error("invalid update-check chronology or timestamp format");
  }

  const previous = await readPrevious(recordPath, now);
  const prior = previous?.record;
  let publishedRecord = null;
  if (bundledManifest) {
    const manifest = parseJsonStrict(await readFile(bundledManifest, "utf8"));
    if (manifest?.retrievedAt !== bundledRetrievedAt) {
      throw new Error("bundled manifest generation mismatch");
    }
    if (validRecord(manifest.updateCheck, bundledRetrievedAt, now)) {
      publishedRecord = manifest.updateCheck;
    }
  }
  // Older, repeated, or overlapping attempts must not overwrite a
  // validated newer result (e.g. a retried job replaying an outcome).
  for (const earlier of [prior, publishedRecord]) {
    const success = lastSucceededAt(earlier);
    if (earlier && earlier.status !== "never-run" &&
        (attemptedMs <= canonicalMs(earlier.attemptedAt) ||
          (success !== null && attemptedMs < canonicalMs(success)))) {
      throw new Error("attemptedAt is not after the previous recorded attempt or overlaps its success");
    }
  }
  if (record.status === "failed") {
    const successes = [lastSucceededAt(publishedRecord)];
    if (previous?.bundledRetrievedAt === bundledRetrievedAt) {
      successes.push(lastSucceededAt(prior));
    }
    record.lastSucceededAt = successes.filter(Boolean).sort().at(-1) ?? null;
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
