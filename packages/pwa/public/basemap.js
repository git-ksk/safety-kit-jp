/**
 * Development-only online basemap tile session (ROADMAP 2026-12-25).
 *
 * This module is NOT part of the published shelters-only build: the
 * build deletes it there (see scripts/build.mjs) and no published UI
 * references it. It contains no DOM code and performs no fetch by
 * itself; the caller injects fetchTile(tile, signal) so tests use a
 * local mock and no tile is ever requested implicitly.
 *
 * Bounds are the adopted design caps, not provider permissions:
 * zoom 12-18, at most 12 tiles per view, at most 2 concurrent
 * fetches, at most 64 fetch starts per page session (failures and
 * retries count, closing/reopening does not reset), at least 2s
 * between view starts. A new view or close() aborts in-flight work
 * and discards late results from the superseded generation, even if
 * the injected fetch ignores the abort signal. A failed tile may be
 * retried once, only by an explicit retry() call; there is no
 * automatic retry, prefetch, or out-of-view fetching.
 */

export const BASEMAP_LIMITS = Object.freeze({
  minZoom: 12,
  maxZoom: 18,
  initialZoom: 15,
  maxTilesPerView: 12,
  maxConcurrent: 2,
  maxSessionStarts: 64,
  minViewIntervalMs: 2000,
  maxPins: 20,
  tileSizePx: 256,
  maxViewportWidthPx: 768,
  maxViewportHeightPx: 480,
});

const TILE_ORIGIN = "https://cyberjapandata.gsi.go.jp/xyz/pale";

function checkTile(tile) {
  if (!tile || typeof tile !== "object") throw new TypeError("tile must be an object");
  const { z, x, y } = tile;
  if (!Number.isInteger(z) || z < BASEMAP_LIMITS.minZoom || z > BASEMAP_LIMITS.maxZoom) {
    throw new RangeError(`zoom must be an integer ${BASEMAP_LIMITS.minZoom}-${BASEMAP_LIMITS.maxZoom}`);
  }
  const max = 2 ** z;
  if (!Number.isInteger(x) || x < 0 || x >= max) throw new RangeError("tile x out of range");
  if (!Number.isInteger(y) || y < 0 || y >= max) throw new RangeError("tile y out of range");
  return Object.freeze({ z, x, y });
}

export function basemapTileUrl(tile) {
  const { z, x, y } = checkTile(tile);
  return `${TILE_ORIGIN}/${z}/${x}/${y}.png`;
}

/**
 * Tiles covering a viewport centred on lat/lon. Fail-closed: invalid
 * coordinates, zoom, or an oversized viewport throw instead of
 * silently fetching a different area. Tiles outside the world grid
 * (antimeridian/poles) are omitted, never wrapped or clamped.
 */
export function planBasemapTiles({ lat, lon, zoom, widthPx, heightPx } = {}) {
  if (!Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878) {
    throw new RangeError("lat out of Web Mercator range");
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError("lon out of range");
  }
  checkTile({ z: zoom, x: 0, y: 0 });
  if (!Number.isFinite(widthPx) || widthPx <= 0 || widthPx > BASEMAP_LIMITS.maxViewportWidthPx) {
    throw new RangeError("viewport width out of range");
  }
  if (!Number.isFinite(heightPx) || heightPx <= 0 || heightPx > BASEMAP_LIMITS.maxViewportHeightPx) {
    throw new RangeError("viewport height out of range");
  }
  const scale = BASEMAP_LIMITS.tileSizePx * 2 ** zoom;
  const cx = ((lon + 180) / 360) * scale;
  const sin = Math.sin((lat * Math.PI) / 180);
  const cy = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
  const x0 = Math.floor((cx - widthPx / 2) / BASEMAP_LIMITS.tileSizePx);
  const x1 = Math.floor((cx + widthPx / 2 - 1) / BASEMAP_LIMITS.tileSizePx);
  const y0 = Math.floor((cy - heightPx / 2) / BASEMAP_LIMITS.tileSizePx);
  const y1 = Math.floor((cy + heightPx / 2 - 1) / BASEMAP_LIMITS.tileSizePx);
  const max = 2 ** zoom;
  const tiles = [];
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (x < 0 || y < 0 || x >= max || y >= max) continue;
      tiles.push(Object.freeze({ z: zoom, x, y }));
    }
  }
  if (tiles.length > BASEMAP_LIMITS.maxTilesPerView) {
    throw new RangeError("viewport would exceed the per-view tile cap");
  }
  return tiles;
}

const tileKey = ({ z, x, y }) => `${z}/${x}/${y}`;

export function createBasemapSession({ fetchTile, now = Date.now } = {}) {
  if (typeof fetchTile !== "function") throw new TypeError("fetchTile must be a function");
  let generation = 0;
  let starts = 0;
  let lastViewStartAt = null;
  let controllers = new Set();
  const failed = new Map(); // tileKey -> tile, current view only
  const retried = new Set();

  function supersede() {
    generation += 1;
    for (const controller of controllers) controller.abort();
    controllers = new Set();
    return generation;
  }

  async function runTiles(tiles, gen) {
    const results = new Array(tiles.length);
    let next = 0;
    async function worker() {
      while (next < tiles.length) {
        const index = next;
        next += 1;
        const tile = tiles[index];
        const controller = new AbortController();
        controllers.add(controller);
        starts += 1;
        try {
          const value = await fetchTile(tile, controller.signal);
          results[index] = { tile, ok: true, value };
        } catch (error) {
          results[index] = { tile, ok: false, error };
        } finally {
          controllers.delete(controller);
        }
      }
    }
    const workers = Math.min(BASEMAP_LIMITS.maxConcurrent, tiles.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (gen !== generation) return null; // superseded: discard everything
    for (const result of results) {
      if (!result.ok) failed.set(tileKey(result.tile), result.tile);
    }
    return results;
  }

  return {
    get starts() { return starts; },
    get remaining() { return BASEMAP_LIMITS.maxSessionStarts - starts; },

    /** Explicit user action only; never call on load or on a timer. */
    async showView(tiles) {
      if (!Array.isArray(tiles) || tiles.length === 0) {
        throw new TypeError("tiles must be a non-empty array");
      }
      const checked = [...new Map(tiles.map((t) => {
        const tile = checkTile(t);
        return [tileKey(tile), tile];
      })).values()];
      if (checked.length > BASEMAP_LIMITS.maxTilesPerView) {
        throw new RangeError("view exceeds the per-view tile cap");
      }
      const at = now();
      if (lastViewStartAt !== null && at - lastViewStartAt < BASEMAP_LIMITS.minViewIntervalMs) {
        return { state: "too-soon", retryAfterMs: BASEMAP_LIMITS.minViewIntervalMs - (at - lastViewStartAt), results: [], skipped: checked };
      }
      const gen = supersede();
      failed.clear();
      lastViewStartAt = at;
      const allowed = checked.slice(0, Math.max(0, this.remaining));
      const skipped = checked.slice(allowed.length);
      if (allowed.length === 0) return { state: "limit-reached", results: [], skipped };
      const results = await runTiles(allowed, gen);
      if (results === null) return { state: "superseded", results: [], skipped: [] };
      const state = skipped.length > 0 ? "limit-reached"
        : results.some((r) => !r.ok) ? "partial" : "ok";
      return { state, results, skipped };
    },

    /** One explicit retry per failed tile of the current view. */
    async retry(tile) {
      const checked = checkTile(tile);
      const key = tileKey(checked);
      if (!failed.has(key) || retried.has(key)) {
        return { state: "not-retryable", results: [], skipped: [checked] };
      }
      if (this.remaining <= 0) return { state: "limit-reached", results: [], skipped: [checked] };
      retried.add(key);
      failed.delete(key);
      const gen = generation;
      const results = await runTiles([checked], gen);
      if (results === null) return { state: "superseded", results: [], skipped: [] };
      return { state: results[0].ok ? "ok" : "partial", results, skipped: [] };
    },

    /** Stop new fetches and abort in-flight ones; caps persist. */
    close() {
      supersede();
      failed.clear();
    },
  };
}
