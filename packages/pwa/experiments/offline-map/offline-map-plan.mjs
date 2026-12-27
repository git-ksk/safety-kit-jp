/**
 * Offline basemap saving: tile plan only (ROADMAP 2026-12-27).
 *
 * This module is deliberately not shipped in the PWA build and
 * performs no fetch, storage, or URL generation. The tile layer is
 * still undecided: GSI pale tiles are a basic survey result in
 * the intended zoom range. Real-time attribution-only use does
 * not establish permission for offline pre-saving in a public
 * client; clarify that before any actual tile acquisition. Blank
 * tiles are only an alternative candidate, not an approved choice.
 * Either way, the plan below is the shared finite bound: an
 * explicit radius of at most 5 km, zooms 12-16, and at most 800
 * tiles. Zoom 17 is excluded because tile counts roughly quadruple
 * per added zoom (Yokohama, radius 3 km: 247 tiles for zooms
 * 12-16, plus about 676 more at zoom 17 alone).
 *
 * Fail-closed: invalid input or a plan over the tile cap throws
 * instead of returning a truncated plan that would falsely imply
 * the requested area is covered. Byte size is not estimated here;
 * tile byte sizes vary, so a future fetcher must measure actual
 * bytes and stop at its own cap rather than trust a guess.
 */

export const OFFLINE_MAP_PLAN_LIMITS = Object.freeze({
  minZoom: 12,
  maxZoom: 16,
  maxRadiusMeters: 5000,
  maxTiles: 800,
});

const EARTH_RADIUS_METERS = 6378137;
// Exact Web Mercator projection limit (the rounded decimal can
// exceed the grid by floating-point error at the north edge).
const MAX_MERCATOR_LATITUDE = Math.atan(Math.sinh(Math.PI)) * 180 / Math.PI;

// Only used after validating the geographic bounds. A closed
// boundary at 180° or the Mercator poles belongs to the edge tile;
// never emit x=n or y=-1 from inclusive endpoints/roundoff.
function tileIndex(fraction, z) {
  const n = 2 ** z;
  return Math.max(0, Math.min(n - 1, Math.floor(fraction * n)));
}

function tileX(lon, z) {
  return tileIndex((lon + 180) / 360, z);
}

function tileY(lat, z) {
  const rad = (lat * Math.PI) / 180;
  const y = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  return tileIndex(y, z);
}

/**
 * Plan the tiles intersecting the square bounding box of a circle
 * of `radiusMeters` around (lat, lon), for every zoom in
 * [minZoom, maxZoom]. Returns a frozen plan; throws TypeError or
 * RangeError on any input outside the adopted bounds.
 */
export function planOfflineMapTiles(input) {
  const { lat, lon, radiusMeters, minZoom, maxZoom } = input ?? {};
  const { minZoom: zoomFloor, maxZoom: zoomCeil, maxRadiusMeters, maxTiles } =
    OFFLINE_MAP_PLAN_LIMITS;
  if (!Number.isFinite(lat) || Math.abs(lat) > MAX_MERCATOR_LATITUDE) {
    throw new RangeError("lat must be a finite Web Mercator latitude");
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError("lon must be finite and within -180..180");
  }
  if (!Number.isFinite(radiusMeters) || radiusMeters < 1 || radiusMeters > maxRadiusMeters) {
    throw new RangeError(`radiusMeters must be within 1..${maxRadiusMeters}`);
  }
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) ||
      minZoom < zoomFloor || maxZoom > zoomCeil || minZoom > maxZoom) {
    throw new RangeError(`zooms must be integers with ${zoomFloor} <= minZoom <= maxZoom <= ${zoomCeil}`);
  }
  const dLat = (radiusMeters / EARTH_RADIUS_METERS) * (180 / Math.PI);
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  const bounds = {
    north: lat + dLat,
    south: lat - dLat,
    east: lon + dLon,
    west: lon - dLon,
  };
  if (bounds.north > MAX_MERCATOR_LATITUDE || bounds.south < -MAX_MERCATOR_LATITUDE ||
      bounds.east > 180 || bounds.west < -180) {
    throw new RangeError("requested area crosses the tile grid edge");
  }
  const tiles = [];
  const perZoom = {};
  for (let z = minZoom; z <= maxZoom; z += 1) {
    const x0 = tileX(bounds.west, z);
    const x1 = tileX(bounds.east, z);
    const y0 = tileY(bounds.north, z);
    const y1 = tileY(bounds.south, z);
    perZoom[z] = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (tiles.length + perZoom[z] > maxTiles) {
      throw new RangeError(`tile plan exceeds the ${maxTiles}-tile cap`);
    }
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        tiles.push(Object.freeze({ z, x, y }));
      }
    }
  }
  return Object.freeze({
    tiles: Object.freeze(tiles),
    tileCount: tiles.length,
    perZoom: Object.freeze(perZoom),
    center: Object.freeze({ lat, lon }),
    radiusMeters,
    minZoom,
    maxZoom,
    bounds: Object.freeze(bounds),
  });
}

// Read exact own data fields from a plain record. Used only for
// JSON-shaped untrusted planning / metadata, not executable values.
export function readPlainRecord(value, keys) {
  if (!value || typeof value !== "object") return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== keys.length) return null;
  const copy = Object.create(null);
  for (const key of keys) {
    if (!Object.hasOwn(descriptors, key)) return null;
    const d = descriptors[key];
    if (!d.enumerable || !Object.hasOwn(d, "value")) return null;
    copy[key] = d.value;
  }
  return copy;
}

// Never consume caller-supplied tile/bounds/count data. Recompute
// and require exact equality to the bounded, immutable canonical
// plan (including order); reject all altered plans before any I/O.
export function rederiveOfflineMapPlan(value) {
  try {
    const raw = readPlainRecord(value, ["center", "radiusMeters", "minZoom", "maxZoom", "tiles", "tileCount", "perZoom", "bounds"]);
    if (!raw) throw new RangeError();
    const center = readPlainRecord(raw.center, ["lat", "lon"]);
    if (!center) throw new RangeError();
    const plan = planOfflineMapTiles({ ...center, radiusMeters: raw.radiusMeters, minZoom: raw.minZoom, maxZoom: raw.maxZoom });
    const bounds = readPlainRecord(raw.bounds, Object.keys(plan.bounds));
    const perZoom = readPlainRecord(raw.perZoom, Object.keys(plan.perZoom));
    if (!bounds || !perZoom || raw.tileCount !== plan.tileCount ||
        !Object.keys(plan.bounds).every(k => bounds[k] === plan.bounds[k]) ||
        !Object.keys(plan.perZoom).every(k => perZoom[k] === plan.perZoom[k]) ||
        !Array.isArray(raw.tiles) || raw.tiles.length !== plan.tiles.length ||
        Reflect.ownKeys(raw.tiles).length !== plan.tiles.length + 1) throw new RangeError();
    for (let i = 0; i < plan.tiles.length; i++) {
      const d = Object.getOwnPropertyDescriptor(raw.tiles, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) throw new RangeError();
      const tile = readPlainRecord(d.value, ["z", "x", "y"]);
      if (!tile || !["z", "x", "y"].every(k => tile[k] === plan.tiles[i][k])) throw new RangeError();
    }
    return plan;
  } catch {
    throw new RangeError("plan does not match canonical bounded tile keys, bounds and count");
  }
}
