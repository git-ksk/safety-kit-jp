/**
 * Offline map save session: completeness and byte-cap gate
 * (ROADMAP 2026-12-27, slice 4).
 *
 * Not shipped in the PWA build; no fetch, storage, or URL
 * generation here. A future fetcher records each tile it actually
 * received, with its measured byte size, into a session built from
 * a bounded tile plan. Success condition: a save may be described
 * as saved only when every planned tile was recorded exactly once
 * and the measured total stayed within the byte cap. A missing,
 * duplicated, or unplanned tile, an over-cap total, or an explicit
 * failure therefore never finalizes into metadata a caller could
 * present as a complete saved map; partial saves stay partial.
 *
 * Rejected single tiles (unknown, duplicate, non-positive size)
 * throw without poisoning the session, so the caller can correct
 * and continue. Exceeding the byte cap or calling fail() poisons
 * the session permanently: the partial data must be discarded,
 * not trimmed into a smaller "complete" map.
 */

import { OFFLINE_MAP_PLAN_LIMITS } from "./offline-map-plan.mjs";
import { validateOfflineMapMeta } from "./offline-map-meta.mjs";

export const OFFLINE_MAP_SAVE_LIMITS = Object.freeze({
  // Hard ceiling for a caller-chosen cap; tile byte sizes are only
  // known by measuring, so the cap itself is never guessed here.
  maxByteCap: 100 * 1024 * 1024,
});

const LAYER_MAX_ZOOM = Object.freeze({ pale: 18, blank: 14 });

function tileKey(tile) {
  return `${tile.z}/${tile.x}/${tile.y}`;
}

function isTile(tile) {
  return tile && typeof tile === "object" &&
    Number.isInteger(tile.z) && Number.isInteger(tile.x) &&
    Number.isInteger(tile.y) && tile.x >= 0 && tile.y >= 0 &&
    tile.x < 2 ** tile.z && tile.y < 2 ** tile.z;
}

/**
 * Create a save session for `plan` (from planOfflineMapTiles).
 * Options: `layer` ("pale" | "blank"), `attribution` naming
 * 国土地理院, and `maxBytes`, the measured-byte cap for the whole
 * save. Throws on any inconsistent plan or option.
 */
export function createOfflineMapSaveSession(plan, options) {
  const { layer, attribution, maxBytes } = options ?? {};
  const limits = OFFLINE_MAP_PLAN_LIMITS;
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.tiles) ||
      plan.tiles.length < 1 || plan.tiles.length > limits.maxTiles ||
      plan.tileCount !== plan.tiles.length) {
    throw new RangeError("plan must carry 1..maxTiles tiles with a matching tileCount");
  }
  if (!Number.isInteger(plan.minZoom) || !Number.isInteger(plan.maxZoom) ||
      plan.minZoom < limits.minZoom || plan.maxZoom > limits.maxZoom ||
      plan.minZoom > plan.maxZoom) {
    throw new RangeError("plan zooms are outside the adopted bounds");
  }
  if (!Object.hasOwn(LAYER_MAX_ZOOM, layer) ||
      plan.maxZoom > LAYER_MAX_ZOOM[layer]) {
    throw new RangeError("layer is unknown or the plan exceeds its zoom range");
  }
  if (typeof attribution !== "string" || !attribution.includes("国土地理院")) {
    throw new RangeError("attribution must name 国土地理院");
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1 ||
      maxBytes > OFFLINE_MAP_SAVE_LIMITS.maxByteCap) {
    throw new RangeError("maxBytes must be a positive integer within the hard ceiling");
  }
  const planned = new Map();
  for (const tile of plan.tiles) {
    if (!isTile(tile) || tile.z < plan.minZoom || tile.z > plan.maxZoom) {
      throw new RangeError("plan contains a tile outside its zoom range");
    }
    const key = tileKey(tile);
    if (planned.has(key)) throw new RangeError("plan contains a duplicate tile");
    planned.set(key, tile);
  }

  const received = new Map();
  let totalBytes = 0;
  let failed = false;
  let finalized = false;

  return Object.freeze({
    /** Record one actually-received tile with its measured size. */
    recordTile(tile, byteCount) {
      if (failed) throw new RangeError("save session has failed; discard the partial save");
      if (finalized) throw new RangeError("save session is already finalized");
      if (!isTile(tile) || !planned.has(tileKey(tile))) {
        throw new RangeError("tile is not part of this save plan");
      }
      if (received.has(tileKey(tile))) {
        throw new RangeError("tile was already recorded for this save");
      }
      if (!Number.isInteger(byteCount) || byteCount < 1) {
        throw new RangeError("byteCount must be a positive integer");
      }
      if (totalBytes + byteCount > maxBytes) {
        failed = true;
        throw new RangeError("save exceeds the byte cap; discard the partial save");
      }
      received.set(tileKey(tile), byteCount);
      totalBytes += byteCount;
    },
    /** Mark the save failed (fetch/storage error); it can never finalize. */
    fail() {
      failed = true;
    },
    progress() {
      return Object.freeze({
        received: received.size,
        total: planned.size,
        totalBytes,
        complete: !failed && received.size === planned.size,
        failed,
      });
    },
    /**
     * Return validated saved-map metadata, or null unless every
     * planned tile was recorded within the cap and the session did
     * not fail. `savedAt` is an ISO timestamp string.
     */
    finalize(savedAt) {
      if (failed || finalized || received.size !== planned.size) return null;
      const savedAtMs = typeof savedAt === "string" ? Date.parse(savedAt) : Number.NaN;
      if (!Number.isFinite(savedAtMs)) return null;
      const meta = validateOfflineMapMeta({
        version: 1,
        layer,
        savedAt,
        radiusMeters: plan.radiusMeters,
        minZoom: plan.minZoom,
        maxZoom: plan.maxZoom,
        tileCount: planned.size,
        byteCount: totalBytes,
        bounds: plan.bounds,
        attribution,
      }, savedAtMs);
      if (!meta) return null;
      finalized = true;
      return meta;
    },
  });
}
