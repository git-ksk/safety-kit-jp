/**
 * Device-font offline vector-map resource ledger (ROADMAP
 * 2026-12-31, device-font-6.23.1-v1 second stage). Not shipped
 * in the PWA build; no fetch, storage, URL generation, or
 * rendering here.
 *
 * Success means only this: a synthetic ledger covers exactly
 * the built device-font resource manifest for the canonical
 * plan (one style, four sprite resources, every planned tile
 * once, and zero glyph resources) and stays inside the adopted
 * session caps (at most 800 tile fetch starts counting failures
 * and retries, at most 4 concurrent requests across all
 * resources, and at most 50,000,000 received and stored bytes
 * in total). This is a separate profile from the glyph-required
 * ledger in offline-map-vector-ledger.mjs: neither profile's
 * success satisfies the other, and a glyph entry here is
 * rejected rather than counted. It does not prove that any
 * real resource was fetched, that bytes match their digests,
 * that anything was stored durably, decodes, renders Japanese
 * labels with device fonts offline, or may be published;
 * glyphsVerified, bundleVerified, inventoryVerified, and
 * renderingVerified remain false.
 */
import { rederiveOfflineMapPlan, readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { isBuiltOfflineVectorDeviceFontResourceList }
  from "./offline-map-vector-resources.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const SESSION_KEYS = ["tileFetchStarts", "maxConcurrency", "receivedBytes"];
const KINDS = new Set(["tile", "style", "sprite", "glyph"]);

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, profileId: DEVICE_FONT_PROFILE_ID,
    glyphsVerified: false, bundleVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, tileCount: null, entryCount: null,
    missingCount: null, extraCount: null, duplicateCount: null,
    resourceCounts: null, totalBytes: null,
    ...fields,
  });
}

/**
 * Verify an untrusted synthetic device-font ledger against the
 * built device-font manifest for the canonical plan and the
 * observed session caps. Fail-closed: a manifest that was not
 * built for this plan, malformed/missing/extra/duplicated
 * entries, any glyph entry, or any cap breach keeps
 * ledgerVerified false with a finite reason code.
 */
export function verifyOfflineVectorDeviceFontLedger(
  planValue, resources, entries, sessionValue) {
  let plan;
  try {
    plan = rederiveOfflineMapPlan(planValue);
  } catch {
    return result({ reason: "invalid-plan" });
  }
  try {
    if (!isBuiltOfflineVectorDeviceFontResourceList(plan, resources)) {
      return result({ reason: "invalid-resources", tileCount: plan.tileCount });
    }
    const session = readPlainRecord(sessionValue, SESSION_KEYS);
    if (!session ||
        !Number.isSafeInteger(session.tileFetchStarts) || session.tileFetchStarts < 0 ||
        !Number.isSafeInteger(session.maxConcurrency) || session.maxConcurrency < 0 ||
        !Number.isSafeInteger(session.receivedBytes) || session.receivedBytes < 0) {
      return result({ reason: "invalid-session", tileCount: plan.tileCount });
    }
    if (!Array.isArray(entries)) {
      return result({ reason: "invalid-entries", tileCount: plan.tileCount });
    }
    // Bound the untrusted ledger before enumerating keys or touching entries.
    const entryCount = Object.getOwnPropertyDescriptor(entries, "length")?.value;
    if (!Number.isSafeInteger(entryCount) || entryCount < 0 ||
        entryCount > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(entries).length !== entryCount + 1) {
      return result({ reason: "invalid-entries", tileCount: plan.tileCount });
    }
    const expected = new Set(resources.map(r => `${r.kind}:${r.id}`));
    const seen = new Set();
    const resourceCounts = { style: 0, sprite: 0, glyph: 0, tile: 0 };
    let extraCount = 0, duplicateCount = 0, glyphCount = 0, totalBytes = 0;
    for (let i = 0; i < entryCount; i += 1) {
      const d = Object.getOwnPropertyDescriptor(entries, String(i));
      const entry = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, ENTRY_KEYS) : null;
      if (!entry || !KINDS.has(entry.kind) ||
          typeof entry.id !== "string" || entry.id.length < 1 || entry.id.length > 128 ||
          /[\u0000-\u001f\u007f]/.test(entry.id) ||
          !Number.isSafeInteger(entry.byteCount) || entry.byteCount < 1 ||
          typeof entry.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        return result({ reason: "invalid-entry", tileCount: plan.tileCount, entryCount });
      }
      const key = `${entry.kind}:${entry.id}`;
      if (seen.has(key)) {
        duplicateCount += 1;
      } else {
        seen.add(key);
        resourceCounts[entry.kind] += 1;
        if (entry.kind === "glyph") glyphCount += 1;
        if (!expected.has(key)) extraCount += 1;
      }
      totalBytes += entry.byteCount;
      if (!Number.isSafeInteger(totalBytes)) {
        return result({ reason: "byte-cap-exceeded", tileCount: plan.tileCount, entryCount });
      }
    }
    const missingCount = [...expected].filter(key => !seen.has(key)).length;
    const counts = {
      tileCount: plan.tileCount, entryCount,
      missingCount, extraCount, duplicateCount,
      resourceCounts: Object.freeze(resourceCounts), totalBytes,
    };
    // The device-font profile fetches no glyph resources; one
    // appearing in the ledger means the wrong profile ran.
    if (glyphCount > 0) {
      return result({ reason: "unexpected-glyph", ...counts });
    }
    if (missingCount > 0 || extraCount > 0 || duplicateCount > 0) {
      return result({ reason: "ledger-incomplete", ...counts });
    }
    // A complete ledger cannot have been obtained with fewer
    // tile fetch starts than planned tiles, nor with no request
    // ever in flight; understated session figures fail closed.
    if (session.tileFetchStarts < plan.tileCount ||
        session.maxConcurrency < 1) {
      return result({ reason: "session-understated", ...counts });
    }
    if (session.tileFetchStarts > OFFLINE_VECTOR_LIMITS.maxTileFetchStarts) {
      return result({ reason: "fetch-start-cap-exceeded", ...counts });
    }
    if (session.maxConcurrency > OFFLINE_VECTOR_LIMITS.maxConcurrency) {
      return result({ reason: "concurrency-cap-exceeded", ...counts });
    }
    if (totalBytes > OFFLINE_VECTOR_LIMITS.maxTotalBytes ||
        session.receivedBytes > OFFLINE_VECTOR_LIMITS.maxTotalBytes) {
      return result({ reason: "byte-cap-exceeded", ...counts });
    }
    // Received bytes include failed and retried transfers, so
    // they can exceed the stored ledger but never understate it.
    if (session.receivedBytes < totalBytes) {
      return result({ reason: "received-byte-mismatch", ...counts });
    }
    return result({ ledgerVerified: true, ...counts });
  } catch {
    return result({ reason: "invalid-entries", tileCount: plan.tileCount });
  }
}
