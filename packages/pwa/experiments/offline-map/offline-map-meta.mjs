/**
 * Saved offline map metadata checks (ROADMAP 2026-12-27).
 *
 * Not shipped in the PWA build; no fetch or storage here. A saved
 * map must never be presented as current or as covering a place it
 * does not cover, so every check is fail-closed: missing, malformed
 * or internally inconsistent metadata describes as "not saved",
 * never as a usable map. The layer is restricted to the two GSI
 * layers whose terms were checked (pale: basic survey result,
 * real-time loading only without approval; blank: attribution
 * only, zoom at most 14), and the attribution must name GSI.
 */

import { OFFLINE_MAP_PLAN_LIMITS } from "./offline-map-plan.mjs";

const LAYERS = Object.freeze({
  pale: Object.freeze({ maxZoom: 18 }),
  blank: Object.freeze({ maxZoom: 14 }),
});

export const OFFLINE_MAP_STALE_AFTER_DAYS = 30;

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Validate saved-map metadata. Returns a frozen normalized copy,
 * or null when anything is missing or inconsistent. `nowMs` is
 * required so a future-dated save is rejected, not shown as fresh.
 */
export function validateOfflineMapMeta(meta, nowMs) {
  if (!meta || typeof meta !== "object" || !isFiniteNumber(nowMs)) return null;
  const {
    version, layer, savedAt, radiusMeters, minZoom, maxZoom,
    tileCount, byteCount, bounds, attribution,
  } = meta;
  if (version !== 1) return null;
  if (!Object.hasOwn(LAYERS, layer)) return null;
  const savedAtMs = typeof savedAt === "string" ? Date.parse(savedAt) : Number.NaN;
  if (!Number.isFinite(savedAtMs) || savedAtMs > nowMs) return null;
  const limits = OFFLINE_MAP_PLAN_LIMITS;
  if (!isFiniteNumber(radiusMeters) || radiusMeters <= 0 ||
      radiusMeters > limits.maxRadiusMeters) return null;
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) ||
      minZoom < limits.minZoom || maxZoom > limits.maxZoom ||
      maxZoom > LAYERS[layer].maxZoom || minZoom > maxZoom) return null;
  if (!Number.isInteger(tileCount) || tileCount < 1 || tileCount > limits.maxTiles) return null;
  if (!Number.isInteger(byteCount) || byteCount < 1) return null;
  if (!bounds || typeof bounds !== "object") return null;
  const { north, south, east, west } = bounds;
  if (![north, south, east, west].every(isFiniteNumber)) return null;
  if (!(south < north) || !(west < east)) return null;
  if (north > 90 || south < -90 || east > 180 || west < -180) return null;
  if (typeof attribution !== "string" || !attribution.includes("国土地理院")) return null;
  return Object.freeze({
    version, layer, savedAt, savedAtMs, radiusMeters, minZoom, maxZoom,
    tileCount, byteCount,
    bounds: Object.freeze({ north, south, east, west }),
    attribution,
  });
}

/**
 * Describe a saved map for display. Invalid metadata is
 * `{ saved: false }` with no label a caller could mistake for a
 * usable map. A valid map always carries its save date and age,
 * and is flagged stale after OFFLINE_MAP_STALE_AFTER_DAYS.
 */
export function describeOfflineMapMeta(meta, nowMs) {
  const valid = validateOfflineMapMeta(meta, nowMs);
  if (!valid) return Object.freeze({ saved: false, stale: false, label: null });
  const ageDays = Math.floor((nowMs - valid.savedAtMs) / 86400000);
  const stale = ageDays > OFFLINE_MAP_STALE_AFTER_DAYS;
  const date = new Date(valid.savedAtMs).toISOString().slice(0, 10);
  const label = `保存日: ${date}（${ageDays}日前）` +
    (stale ? "。古い保存地図のため、現在の状況と異なる場合があります" : "");
  return Object.freeze({ saved: true, stale, ageDays, label, meta: valid });
}

/** Whether the saved bounds contain a point; invalid meta covers nothing. */
export function offlineMapCovers(meta, lat, lon, nowMs) {
  const valid = validateOfflineMapMeta(meta, nowMs);
  if (!valid || !isFiniteNumber(lat) || !isFiniteNumber(lon)) return false;
  const { north, south, east, west } = valid.bounds;
  return lat >= south && lat <= north && lon >= west && lon <= east;
}
