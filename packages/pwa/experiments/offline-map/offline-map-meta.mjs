/**
 * Offline map metadata candidate checks (ROADMAP 2026-12-27).
 * Not shipped in the PWA build; no fetch or storage here.
 * Metadata is untrusted, even when internally consistent. A plan
 * and declared bytes/date cannot prove any tile exists or is usable.
 * A future inventory/storage gate must verify tile identities,
 * integrity, missing tiles and actual bytes before claiming saved
 * or covered. These helpers intentionally make no such claim.
 */
import { planOfflineMapTiles, readPlainRecord } from "./offline-map-plan.mjs";

const LAYERS = Object.freeze({
  pale: Object.freeze({ maxZoom: 18 }),
  blank: Object.freeze({ maxZoom: 14 }),
});
const META_KEYS = ["version", "layer", "savedAt", "center", "radiusMeters", "minZoom", "maxZoom", "tileCount", "byteCount", "bounds", "attribution"];
const BOUNDS_KEYS = ["north", "south", "east", "west"];
const DAY_MS = 86400000;
export const OFFLINE_MAP_STALE_AFTER_DAYS = 30;

/** Strict canonical ISO UTC timestamp checked against a separate trusted clock. */
export function parseOfflineMapTimestamp(savedAt, nowMs) {
  if (!Number.isSafeInteger(nowMs) || Math.abs(nowMs) > 8640000000000000) return null;
  if (typeof savedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(savedAt)) return null;
  const ms = Date.parse(savedAt);
  return Number.isFinite(ms) && new Date(ms).toISOString() === savedAt && ms <= nowMs ? ms : null;
}

/** Return an internally consistent metadata candidate, not a saved map. */
export function validateOfflineMapMeta(meta, nowMs) {
  try {
    const record = readPlainRecord(meta, META_KEYS);
    if (!record) return null;
    const { version, layer, savedAt, radiusMeters, minZoom, maxZoom,
      tileCount, byteCount, attribution } = record;
    if (version !== 1 || typeof layer !== "string" || !Object.hasOwn(LAYERS, layer)) return null;
    const savedAtMs = parseOfflineMapTimestamp(savedAt, nowMs);
    if (savedAtMs === null) return null;
    if (!Number.isInteger(maxZoom) || maxZoom > LAYERS[layer].maxZoom) return null;
    if (!Number.isSafeInteger(tileCount) || !Number.isSafeInteger(byteCount) || byteCount < 1) return null;
    if (typeof attribution !== "string" || !attribution.includes("国土地理院")) return null;
    const center = readPlainRecord(record.center, ["lat", "lon"]);
    const bounds = readPlainRecord(record.bounds, BOUNDS_KEYS);
    if (!center || !bounds) return null;
    const plan = planOfflineMapTiles({ ...center, radiusMeters, minZoom, maxZoom });
    if (tileCount !== plan.tileCount || !BOUNDS_KEYS.every(key => bounds[key] === plan.bounds[key])) return null;
    return Object.freeze({ version, layer, savedAt, savedAtMs,
      center: Object.freeze({ ...center }), radiusMeters, minZoom, maxZoom,
      plannedTileCount: plan.tileCount, declaredByteCount: byteCount,
      plannedBounds: plan.bounds, attribution, inventoryVerified: false,
    });
  } catch {
    return null;
  }
}

/** Candidate date/age only; the label must not represent verified storage. */
export function describeOfflineMapMeta(meta, nowMs) {
  const valid = validateOfflineMapMeta(meta, nowMs);
  if (!valid) return Object.freeze({ candidate: false, inventoryVerified: false, stale: false, label: null });
  const elapsed = nowMs - valid.savedAtMs;
  const ageDays = Math.floor(elapsed / DAY_MS);
  const stale = elapsed > OFFLINE_MAP_STALE_AFTER_DAYS * DAY_MS;
  const date = valid.savedAt.slice(0, 10);
  const label = `保存日時の候補（未検証）: ${date}（${ageDays}日前）` +
    (stale ? "。30日超経過" : "") + "。実タイルの保存・欠測は未確認";
  return Object.freeze({ candidate: true, inventoryVerified: false, stale, ageDays, label, meta: valid });
}

/** Geometry of the recomputed plan only, not actual tile coverage. */
export function offlineMapPlannedBoundsContain(meta, lat, lon, nowMs) {
  const valid = validateOfflineMapMeta(meta, nowMs);
  if (!valid || !Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  const { north, south, east, west } = valid.plannedBounds;
  return lat >= south && lat <= north && lon >= west && lon <= east;
}
