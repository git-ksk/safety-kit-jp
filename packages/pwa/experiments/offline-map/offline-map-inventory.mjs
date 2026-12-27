/**
 * Offline map inventory gate (ROADMAP 2026-12-27, slice 6).
 * Not shipped in the PWA build; no fetch or storage here.
 *
 * A metadata candidate alone never proves a saved map (see
 * offline-map-meta.mjs). This gate additionally requires an
 * inventory ledger that covers the recomputed plan exactly:
 * every planned tile once, no extras or duplicates, a positive
 * declared byte count and a well-formed SHA-256 string per tile,
 * and declared counts totaling the metadata count within the
 * hard 100 MiB ceiling (not a session-specific cap). This verifies
 * only the ledger: neither actual bytes nor digests over actual
 * bytes are checked here. Durable inventory, imagery integrity,
 * decodability and offline display remain unverified.
 */
import { OFFLINE_MAP_PLAN_LIMITS, planOfflineMapTiles, readPlainRecord } from "./offline-map-plan.mjs";
import { validateOfflineMapMeta } from "./offline-map-meta.mjs";
import { OFFLINE_MAP_SAVE_LIMITS } from "./offline-map-save.mjs";

const ENTRY_KEYS = ["z", "x", "y", "byteCount", "sha256"];
const tileKey = tile => `${tile.z}/${tile.x}/${tile.y}`;

function result(fields) {
  return Object.freeze({ ledgerVerified: false, inventoryVerified: false, imageryVerified: false,
    reason: null, tileCount: null, entryCount: null,
    missingCount: null, extraCount: null, duplicateCount: null,
    totalBytes: null, ...fields });
}

/**
 * Verify an untrusted inventory ledger against the metadata
 * candidate's recomputed plan. Fail-closed: any malformed,
 * missing, extra, duplicated or byte-inconsistent entry keeps
 * ledgerVerified false with a finite reason code. The
 * inventoryVerified and imageryVerified flags remain false.
 */
export function verifyOfflineMapInventory(meta, entries, nowMs) {
  try {
    const candidate = validateOfflineMapMeta(meta, nowMs);
    if (!candidate) return result({ reason: "invalid-meta" });
    const plan = planOfflineMapTiles({ ...candidate.center,
      radiusMeters: candidate.radiusMeters,
      minZoom: candidate.minZoom, maxZoom: candidate.maxZoom });
    const planned = new Set(plan.tiles.map(tileKey));
    if (!Array.isArray(entries)) {
      return result({ reason: "invalid-entries", tileCount: plan.tileCount });
    }
    // Bound the untrusted ledger before enumerating keys or touching entries.
    const entryCount = Object.getOwnPropertyDescriptor(entries, "length")?.value;
    if (!Number.isSafeInteger(entryCount) || entryCount < 0 ||
        entryCount > OFFLINE_MAP_PLAN_LIMITS.maxTiles ||
        Reflect.ownKeys(entries).length !== entryCount + 1) {
      return result({ reason: "invalid-entries", tileCount: plan.tileCount });
    }
    const seen = new Set();
    let extraCount = 0, duplicateCount = 0, totalBytes = 0;
    for (let i = 0; i < entryCount; i += 1) {
      const d = Object.getOwnPropertyDescriptor(entries, String(i));
      const entry = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, ENTRY_KEYS) : null;
      if (!entry || ![entry.z, entry.x, entry.y].every(Number.isInteger) ||
          !Number.isSafeInteger(entry.byteCount) || entry.byteCount < 1 ||
          typeof entry.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        return result({ reason: "invalid-entry", tileCount: plan.tileCount,
          entryCount });
      }
      const key = tileKey(entry);
      if (!planned.has(key)) extraCount += 1;
      else if (seen.has(key)) duplicateCount += 1;
      else seen.add(key);
      totalBytes += entry.byteCount;
      if (!Number.isSafeInteger(totalBytes)) {
        return result({ reason: "byte-mismatch", tileCount: plan.tileCount,
          entryCount });
      }
    }
    const counts = { tileCount: plan.tileCount, entryCount,
      missingCount: plan.tileCount - seen.size, extraCount, duplicateCount,
      totalBytes };
    if (counts.missingCount > 0 || extraCount > 0 || duplicateCount > 0) {
      return result({ reason: "inventory-incomplete", ...counts });
    }
    if (candidate.declaredByteCount > OFFLINE_MAP_SAVE_LIMITS.maxByteCap) {
      return result({ reason: "byte-cap-exceeded", ...counts });
    }
    if (totalBytes !== candidate.declaredByteCount) {
      return result({ reason: "byte-mismatch", ...counts });
    }
    return result({ ledgerVerified: true, ...counts });
  } catch {
    return result({ reason: "invalid-entries" });
  }
}
