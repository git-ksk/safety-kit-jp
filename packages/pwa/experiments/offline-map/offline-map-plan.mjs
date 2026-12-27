/**
 * Offline basemap saving: tile plan only (ROADMAP 2026-12-27).
 *
 * This module is deliberately not shipped in the PWA build and
 * performs no fetch, storage, or URL generation. The tile layer is
 * still undecided: GSI pale tiles (zoom 12-18) are a basic survey
 * result whose no-application route covers real-time loading with
 * attribution, not prefetching copies onto a device, so a public
 * saving feature needs the Survey Act article 29 reproduction
 * approval question settled first. GSI blank tiles (zoom 5-14) are
 * outside the basic survey results and need attribution only, but
 * show administrative boundaries and place names without roads.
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
const MAX_MERCATOR_LATITUDE = 85.05112878;

function tileX(lon, z) {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}

function tileY(lat, z) {
  const rad = (lat * Math.PI) / 180;
  const y = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  return Math.floor(y * 2 ** z);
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
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0 || radiusMeters > maxRadiusMeters) {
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
    radiusMeters,
    minZoom,
    maxZoom,
    bounds: Object.freeze(bounds),
  });
}
