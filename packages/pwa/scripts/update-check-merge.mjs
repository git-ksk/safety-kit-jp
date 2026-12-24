// Q-04 slice 9: fold the separate update-check record file
// (update-check.json, written by the weekly check next to the bundled
// manifest) into the manifest the PWA build distributes, so the PWA
// shows a no-diff success or a later failure exactly like CLI/MCP do
// through the data loader. This mirrors loadSeparateUpdateCheck in
// @safety-kit-jp/data: the sidecar is adopted only when it is bound
// to this manifest's exact retrievedAt, passes the same fail-closed
// validation as a manifest record, and does not replace a tied or
// newer attempt or overlap a known success. Anything else returns
// null and the bundled record (or its absence = unknown) stands: a
// broken or foreign-generation sidecar must neither invent a success
// nor erase a valid bundled one, and retrievedAt never changes.
import { dataUpdateCheck } from "../public/logic.js";

function hasExactKeys(v, keys) {
  const actual = Object.keys(v).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((k, i) => k === expected[i]);
}

// Bundled retrieval times may use the older zoned ISO form the reader
// accepts; reject impossible calendar dates instead of normalizing
// (mirrors updateCheckRetrievalTime in public/logic.js).
function retrievalMs(value, nowMs) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  if (!match || match[0] !== value) return null;
  const day = Date.parse(match[1] + "T00:00:00.000Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= nowMs ? ms : null;
}

export function mergeSeparateUpdateCheck(manifest, envelope, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (Number.isNaN(nowMs) || typeof envelope !== "object" || envelope === null ||
      Array.isArray(envelope)) {
    return null;
  }
  if (!hasExactKeys(envelope, ["version", "bundledRetrievedAt", "record"]) ||
      envelope.version !== 1 ||
      envelope.bundledRetrievedAt !== manifest?.retrievedAt) {
    return null;
  }
  // The writer requires an actual, non-future generation for every
  // sidecar status, including never-run.
  const retrieved = retrievalMs(manifest.retrievedAt, nowMs);
  if (retrieved === null) return null;
  const check = dataUpdateCheck(
    { retrievedAt: manifest.retrievedAt, updateCheck: envelope.record }, now);
  if (check.status === "unknown") return null;
  if (check.status === "failed") {
    // The writer binds a failure to its generation: neither the
    // attempt nor the preserved success may predate the bundle.
    if (Date.parse(check.attemptedAt) < retrieved ||
        (check.lastSucceededAt !== null &&
          Date.parse(check.lastSucceededAt) < retrieved)) {
      return null;
    }
  }
  // A malformed bundled record reads as unknown in the app; it does
  // not block a valid sidecar (mirrors the data loader, which drops
  // the malformed record before merging).
  const current = manifest.updateCheck === undefined
    ? { status: "unknown" }
    : dataUpdateCheck(manifest, now);
  if (current.status === "unknown") return check;
  if (check.status === "never-run" || current.status === "never-run") {
    return current.status === "never-run" && check.status !== "never-run"
      ? check
      : null;
  }
  // The sidecar writer rejects older, repeated, and overlapping
  // attempts. Apply that rule across the manifest and sidecar too.
  // On a tie retain the manifest.
  const attemptedMs = Date.parse(check.attemptedAt);
  if (attemptedMs <= Date.parse(current.attemptedAt)) return null;
  const currentSuccess = current.status === "succeeded"
    ? current.checkedAt : current.lastSucceededAt;
  if (currentSuccess !== null && attemptedMs < Date.parse(currentSuccess)) return null;
  if (check.status === "failed" && currentSuccess !== null &&
      Date.parse(currentSuccess) >= retrieved &&
      (check.lastSucceededAt === null ||
        Date.parse(currentSuccess) > Date.parse(check.lastSucceededAt))) {
    // Retain the newest valid success of this exact generation,
    // without changing the failure itself.
    return { ...check, lastSucceededAt: currentSuccess };
  }
  return check;
}
