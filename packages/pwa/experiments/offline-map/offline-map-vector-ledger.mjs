/**
 * Offline vector-map resource ledger (ROADMAP 2026-12-28,
 * OpenFreeMap design, slice 10). Not shipped in the PWA build;
 * no fetch, storage, URL generation, or rendering here.
 *
 * Success means only this: a synthetic ledger covers the
 * recomputed bounded tile plan exactly once, names at least one
 * style, sprite, and glyph resource, and stays inside the
 * adopted session caps (at most 800 tile fetch starts counting
 * failures and retries, at most 4 concurrent requests across
 * all resources, and at most 50,000,000 received and stored
 * bytes in total). It does not prove that any real resource
 * was fetched, stored durably, decodes, renders Japanese
 * labels offline, or may be published; real acquisition,
 * persistent-storage acceptance, and publication each need
 * their own approval. The earlier PNG experiment's 100 MiB
 * ceiling is deliberately not reused here.
 */
import { rederiveOfflineMapPlan, readPlainRecord } from "./offline-map-plan.mjs";

export const OFFLINE_VECTOR_LIMITS = Object.freeze({
  maxTileFetchStarts: 800,
  maxTotalBytes: 50_000_000,
  maxConcurrency: 4,
  // Finite bound so an untrusted ledger is rejected before it
  // is enumerated: 800 tiles plus style/sprite/glyph entries.
  maxEntries: 2048,
});

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const SESSION_KEYS = ["tileFetchStarts", "maxConcurrency", "receivedBytes"];
const RESOURCE_KINDS = ["style", "sprite", "glyph"];
const KINDS = new Set(["tile", ...RESOURCE_KINDS]);

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, inventoryVerified: false, renderingVerified: false,
    reason: null, tileCount: null, entryCount: null,
    missingTileCount: null, extraTileCount: null, duplicateCount: null,
    resourceCounts: null, missingResourceKinds: null, totalBytes: null,
    ...fields,
  });
}

/**
 * Verify an untrusted synthetic vector-resource ledger against
 * the canonical recomputed plan and the observed session caps.
 * Fail-closed: malformed, missing, extra, or duplicated
 * entries, a missing required resource kind, or any cap
 * breach keeps ledgerVerified false with a finite reason code.
 * inventoryVerified and renderingVerified remain false.
 */
export function verifyOfflineVectorLedger(planValue, entries, sessionValue) {
  let plan;
  try {
    plan = rederiveOfflineMapPlan(planValue);
  } catch {
    return result({ reason: "invalid-plan" });
  }
  try {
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
    const planned = new Set(plan.tiles.map(tile => `${tile.z}/${tile.x}/${tile.y}`));
    const seen = new Set();
    const resourceCounts = { style: 0, sprite: 0, glyph: 0 };
    let extraTileCount = 0, duplicateCount = 0, totalBytes = 0;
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
        if (entry.kind === "tile") {
          if (!planned.has(entry.id)) extraTileCount += 1;
        } else {
          resourceCounts[entry.kind] += 1;
        }
      }
      totalBytes += entry.byteCount;
      if (!Number.isSafeInteger(totalBytes)) {
        return result({ reason: "byte-cap-exceeded", tileCount: plan.tileCount, entryCount });
      }
    }
    const seenTiles = [...seen].filter(key => key.startsWith("tile:")).length;
    const missingResourceKinds = Object.freeze(
      RESOURCE_KINDS.filter(kind => resourceCounts[kind] === 0));
    const counts = {
      tileCount: plan.tileCount, entryCount,
      missingTileCount: plan.tileCount - (seenTiles - extraTileCount),
      extraTileCount, duplicateCount,
      resourceCounts: Object.freeze(resourceCounts),
      missingResourceKinds, totalBytes,
    };
    if (counts.missingTileCount > 0 || extraTileCount > 0 || duplicateCount > 0 ||
        missingResourceKinds.length > 0) {
      return result({ reason: "ledger-incomplete", ...counts });
    }
    // A complete ledger cannot have been obtained with fewer
    // tile fetch starts than planned tiles, nor with no request
    // ever in flight; understated session figures fail closed
    // just as understated received bytes do below.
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
