/**
 * Offline map inventory gate (ROADMAP 2026-12-27, slice 6).
 * Not shipped in the PWA build; no fetch or storage here.
 *
 * A metadata candidate alone never proves a saved map (see
 * offline-map-meta.mjs). This gate additionally requires an
 * inventory ledger that covers the recomputed plan exactly:
 * every planned tile once, no extras or duplicates, a positive
 * measured byte count and a well-formed SHA-256 digest per tile,
 * and a byte total matching the declared count within the save
 * cap. Even then only the ledger is verified: the digest is not
 * recomputed over image bytes here, so imagery integrity,
 * decodability and offline display remain unverified.
 */
import { planOfflineMapTiles, readPlainRecord } from "./offline-map-plan.mjs";
import { validateOfflineMapMeta } from "./offline-map-meta.mjs";
import { OFFLINE_MAP_SAVE_LIMITS } from "./offline-map-save.mjs";

const ENTRY_KEYS = ["z", "x", "y", "byteCount", "sha256"];
const tileKey = tile => `${tile.z}/${tile.x}/${tile.y}`;

function result(fields) {
  return Object.freeze({ inventoryVerified: false, imageryVerified: false,
    reason: null, tileCount: null, entryCount: null,
    missingCount: null, extraCount: null, duplicateCount: null,
    totalBytes: null, ...fields });
}

/**
 * Verify an untrusted inventory ledger against the metadata
 * candidate's recomputed plan. Fail-closed: any malformed,
 * missing, extra, duplicated or byte-inconsistent entry keeps
 * inventoryVerified false with a finite reason code.
 */
export function verifyOfflineMapInventory(meta, entries, nowMs) {
  try {
    const candidate = validateOfflineMapMeta(meta, nowMs);
    if (!candidate) return result({ reason: "invalid-meta" });
    const plan = planOfflineMapTiles({ ...candidate.center,
      radiusMeters: candidate.radiusMeters,
      minZoom: candidate.minZoom, maxZoom: candidate.maxZoom });
    const planned = new Set(plan.tiles.map(tileKey));
    if (!Array.isArray(entries) ||
        Reflect.ownKeys(entries).length !== entries.length + 1) {
      return result({ reason: "invalid-entries", tileCount: plan.tileCount });
    }
    const seen = new Set();
    let extraCount = 0, duplicateCount = 0, totalBytes = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(entries, String(i));
      const entry = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, ENTRY_KEYS) : null;
      if (!entry || ![entry.z, entry.x, entry.y].every(Number.isInteger) ||
          !Number.isSafeInteger(entry.byteCount) || entry.byteCount < 1 ||
          typeof entry.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        return result({ reason: "invalid-entry", tileCount: plan.tileCount,
          entryCount: entries.length });
      }
      const key = tileKey(entry);
      if (!planned.has(key)) extraCount += 1;
      else if (seen.has(key)) duplicateCount += 1;
      else seen.add(key);
      totalBytes += entry.byteCount;
      if (!Number.isSafeInteger(totalBytes)) {
        return result({ reason: "byte-mismatch", tileCount: plan.tileCount,
          entryCount: entries.length });
      }
    }
    const counts = { tileCount: plan.tileCount, entryCount: entries.length,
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
    return result({ inventoryVerified: true, ...counts });
  } catch {
    return result({ reason: "invalid-entries" });
  }
}
