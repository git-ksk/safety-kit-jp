/**
 * Pure offline-map byte-tally session, not actual imagery/inventory.
 * No I/O or URL generation, not shipped. Canonical plan identities
 * are rederived; reserve each measured/mock byte count before any
 * staged write. All planned keys and the cap must match, but a tally
 * cannot establish real tile integrity, availability or storage.
 */
import { rederiveOfflineMapPlan, readPlainRecord } from "./offline-map-plan.mjs";
import { validateOfflineMapMeta } from "./offline-map-meta.mjs";

export const OFFLINE_MAP_SAVE_LIMITS = Object.freeze({ maxByteCap: 100 * 1024 * 1024 });
const LAYER_MAX_ZOOM = Object.freeze({ pale: 18, blank: 14 });
const tileKey = tile => `${tile.z}/${tile.x}/${tile.y}`;

export function createOfflineMapSaveSession(input, options) {
  const plan = rederiveOfflineMapPlan(input);
  const { layer, attribution, maxBytes } = options ?? {};
  if (typeof layer !== "string" || !Object.hasOwn(LAYER_MAX_ZOOM, layer) || plan.maxZoom > LAYER_MAX_ZOOM[layer]) {
    throw new RangeError("layer is unknown or the plan exceeds its zoom range");
  }
  if (typeof attribution !== "string" || !attribution.includes("国土地理院")) throw new RangeError("attribution must name 国土地理院");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > OFFLINE_MAP_SAVE_LIMITS.maxByteCap) throw new RangeError("maxBytes must be a positive integer within the hard ceiling");
  const planned = new Set(plan.tiles.map(tileKey));
  const reserved = new Set();
  let totalBytes = 0, failed = false, finalized = false;
  return Object.freeze({
    plan,
    /** Synchronously reserve canonical key and byte count BEFORE adapter write. */
    recordTile(tile, byteCount) {
      if (failed || finalized) throw new RangeError("save tally is closed");
      const value = readPlainRecord(tile, ["z", "x", "y"]);
      if (!value || ![value.z,value.x,value.y].every(Number.isInteger) || !planned.has(tileKey(value))) throw new RangeError("tile is not part of this save plan");
      const key = tileKey(value);
      if (reserved.has(key)) throw new RangeError("tile was already reserved");
      if (!Number.isSafeInteger(byteCount) || byteCount < 1) throw new RangeError("byteCount must be a positive integer");
      if (byteCount > maxBytes - totalBytes) { failed = true; throw new RangeError("save exceeds the byte cap; discard the partial tally"); }
      reserved.add(key); totalBytes += byteCount;
    },
    fail() { failed = true; },
    progress() { return Object.freeze({ reserved: reserved.size, total: planned.size, totalBytes, tallyComplete: !failed && reserved.size === planned.size, failed }); },
    /** Return canonical raw metadata for storage AND a derived unverified candidate view.
     *  A caller must separately supply a trusted nowMs, not the claimed save date.
     */
    finalize(savedAt, nowMs) {
      if (failed || finalized || reserved.size !== planned.size) return null;
      const rawMeta = Object.freeze({ version: 1, layer, savedAt, center: plan.center, radiusMeters: plan.radiusMeters,
        minZoom: plan.minZoom, maxZoom: plan.maxZoom, tileCount: planned.size, byteCount: totalBytes, bounds: plan.bounds, attribution });
      const candidate = validateOfflineMapMeta(rawMeta, nowMs);
      if (!candidate) return null;
      finalized = true;
      return Object.freeze({ rawMeta, candidate });
    },
  });
}
