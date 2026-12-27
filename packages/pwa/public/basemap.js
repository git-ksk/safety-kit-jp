/**
 * Online basemap tile session (ROADMAP 2026-12-25), shared by the
 * full build and the published shelters-only build.
 *
 * It contains no DOM code and performs no fetch by
 * itself; the caller injects fetchTile(tile, signal) so tests use a
 * local mock. A tile view starts only from the explicit display
 * button or, under the 2026-12-27 map-first adoption, from the
 * auto-show decision below after a search (opt-out setting, online
 * only, same caps); never from page load or a timer.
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
  panStepXPx: 256,
  panStepYPx: 192,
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

/**
 * Whether a finished search may auto-show the basemap (2026-12-27
 * map-first adoption). Fail-closed: every condition must be the
 * boolean true, so a missing toggle, an unknown online state, or a
 * results clear (groups null) can never start a tile fetch. The
 * reason names the first blocker for status text and tests; it is
 * not shown to users verbatim.
 */
export function decideBasemapAutoShow(input) {
  const {
    autoEnabled, online, hasResults, hasCoordinates, alreadyVisible,
    suppressedByClose,
  } = input ?? {};
  const blocked = (reason) => Object.freeze({ show: false, reason });
  if (hasResults !== true) return blocked("no-results");
  if (autoEnabled !== true) return blocked("disabled");
  if (suppressedByClose === true) return blocked("closed-by-user");
  if (alreadyVisible === true) return blocked("already-visible");
  if (online !== true) return blocked("offline");
  if (hasCoordinates !== true) return blocked("no-coordinates");
  return Object.freeze({ show: true, reason: "show" });
}

export function basemapTileUrl(tile) {
  const { z, x, y } = checkTile(tile);
  return `${TILE_ORIGIN}/${z}/${x}/${y}.png`;
}

/**
 * Geographic bounds of one tile, the exact inverse of the Web
 * Mercator planning above. This is what a renderer (Leaflet
 * imageOverlay) needs to place an already-fetched, PNG-validated
 * tile without Leaflet's own tile layer, which would fetch outside
 * the session caps. Pure geometry: no fetch, and invalid tiles are
 * rejected exactly as basemapTileUrl rejects them. Adjacent tiles
 * share an edge, so a rectangle of tiles has no gaps or overlaps.
 */
export function basemapTileBounds(tile) {
  const { z, x, y } = checkTile(tile);
  const n = 2 ** z;
  const latAt = (row) =>
    Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / n))) * 180 / Math.PI;
  return Object.freeze({
    north: latAt(y),
    south: latAt(y + 1),
    west: (x / n) * 360 - 180,
    east: ((x + 1) / n) * 360 - 180,
  });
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
  const x1 = Math.ceil((cx + widthPx / 2) / BASEMAP_LIMITS.tileSizePx) - 1;
  const y0 = Math.floor((cy - heightPx / 2) / BASEMAP_LIMITS.tileSizePx);
  const y1 = Math.ceil((cy + heightPx / 2) / BASEMAP_LIMITS.tileSizePx) - 1;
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

/**
 * Pin candidates from the currently displayed search results, in
 * displayed order. The index is the zero-based position in the
 * displayed list (list number = index + 1), never compacted. At most BASEMAP_LIMITS.maxPins facilities become
 * pins; valid facilities beyond the cap are counted as overflow and
 * facilities without a usable name/coordinate are counted as invalid,
 * so the UI can state both instead of silently dropping them. The
 * input list is never mutated or reordered, and nothing here sends
 * facility data anywhere: pins are drawn on-device only.
 */
export function planBasemapPins(facilities) {
  if (!Array.isArray(facilities)) throw new TypeError("facilities must be an array");
  const pins = [];
  let overflow = 0;
  let invalid = 0;
  const hasName = (name) => typeof name === "string" && name.trim() !== "";
  for (let index = 0; index < facilities.length; index += 1) {
    // Match app.js's displayed facility groups (and its old-flat-hit
    // fallback). The first member is the same nearest designation as
    // the list and schematic; an invalid first member never licenses
    // guessing a replacement from a different designation.
    const facility = Object.hasOwn(facilities, index) ? facilities[index] : undefined;
    const grouped = Array.isArray(facility?.members);
    const representative = grouped
      ? Object.hasOwn(facility.members, 0) ? facility.members[0] : undefined
      : facility;
    const { name: representativeName, lat, lon } = representative ?? {};
    const multiple = grouped && facility.members.length > 1;
    if (!hasName(representativeName) || (multiple && !hasName(facility.name)) ||
        !Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180) {
      invalid += 1;
      continue;
    }
    if (pins.length >= BASEMAP_LIMITS.maxPins) {
      overflow += 1;
      continue;
    }
    // Keep names as unescaped text, not markup. Any renderer must
    // assign the label through textContent (never an HTML string).
    const name = multiple && facility.name !== representativeName
      ? `${facility.name}（最寄りの指定：${representativeName}）`
      : representativeName;
    pins.push(Object.freeze({ index, name, lat, lon }));
  }
  return Object.freeze({
    pins: Object.freeze(pins),
    total: facilities.length,
    overflow,
    invalid,
  });
}

/**
 * Project planned pins onto the fetched tile rectangle as fractions
 * (left/top in [0,1)) for on-device overlay rendering. Pins outside
 * the rectangle are counted, never clamped to an edge (a clamped pin
 * would assert a wrong position) and never trigger more fetching.
 * The tile set must be one complete rectangle at one zoom; anything
 * else throws instead of guessing the geometry.
 */
export function projectBasemapPins(pins, tiles) {
  if (!Array.isArray(pins)) throw new TypeError("pins must be an array");
  if (!Array.isArray(tiles) || tiles.length === 0) {
    throw new TypeError("tiles must be a non-empty array");
  }
  const checked = tiles.map(checkTile);
  const zoom = checked[0].z;
  if (checked.some((tile) => tile.z !== zoom)) {
    throw new RangeError("tiles must share one zoom");
  }
  const xs = checked.map((tile) => tile.x);
  const ys = checked.map((tile) => tile.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const keys = new Set(checked.map((tile) => tile.x + "/" + tile.y));
  if (keys.size !== checked.length ||
      checked.length !== (maxX - minX + 1) * (maxY - minY + 1)) {
    throw new RangeError("tiles must form a complete rectangle");
  }
  const scale = BASEMAP_LIMITS.tileSizePx * 2 ** zoom;
  const leftPx = minX * BASEMAP_LIMITS.tileSizePx;
  const topPx = minY * BASEMAP_LIMITS.tileSizePx;
  const widthPx = (maxX - minX + 1) * BASEMAP_LIMITS.tileSizePx;
  const heightPx = (maxY - minY + 1) * BASEMAP_LIMITS.tileSizePx;
  const positioned = [];
  let outside = 0;
  for (const pin of pins) {
    const { index, name, lat, lon } = pin ?? {};
    if (!Number.isInteger(index) || index < 0 ||
        typeof name !== "string" || name.trim() === "" ||
        !Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new TypeError("pin must carry a valid index, name and coordinate");
    }
    const sin = Math.sin((lat * Math.PI) / 180);
    const px = ((lon + 180) / 360) * scale;
    const py = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
    const left = (px - leftPx) / widthPx;
    const top = (py - topPx) / heightPx;
    if (left < 0 || left >= 1 || top < 0 || top >= 1) {
      outside += 1;
      continue;
    }
    positioned.push(Object.freeze({ index, name, lat, lon, left, top }));
  }
  return Object.freeze({ positioned: Object.freeze(positioned), outside });
}

/**
 * Centre after an explicit pan by dxPx/dyPx screen pixels at one zoom
 * (east/south positive). Fail-closed like planBasemapTiles: invalid
 * input or a result outside the Web Mercator world throws instead of
 * wrapping or clamping, so the caller keeps the current view and
 * starts no fetch. Pure geometry; fetching stays with the session.
 */
export function shiftBasemapCenter({ lat, lon, zoom, dxPx, dyPx } = {}) {
  if (!Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878) {
    throw new RangeError("lat out of Web Mercator range");
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError("lon out of range");
  }
  checkTile({ z: zoom, x: 0, y: 0 });
  if (!Number.isFinite(dxPx) || Math.abs(dxPx) > BASEMAP_LIMITS.maxViewportWidthPx ||
      !Number.isFinite(dyPx) || Math.abs(dyPx) > BASEMAP_LIMITS.maxViewportHeightPx ||
      (dxPx === 0 && dyPx === 0)) {
    throw new RangeError("pan step out of range");
  }
  const scale = BASEMAP_LIMITS.tileSizePx * 2 ** zoom;
  const sin = Math.sin((lat * Math.PI) / 180);
  const cx = ((lon + 180) / 360) * scale + dxPx;
  const cy = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale + dyPx;
  const nextLon = (cx / scale) * 360 - 180;
  const nextLat = Math.atan(Math.sinh(Math.PI * (1 - (2 * cy) / scale))) * 180 / Math.PI;
  if (!(nextLat >= -85.05112878 && nextLat <= 85.05112878) ||
      !(nextLon >= -180 && nextLon <= 180)) {
    throw new RangeError("pan would leave the Web Mercator world");
  }
  return Object.freeze({ lat: nextLat, lon: nextLon });
}

/**
 * Validate a device GPS fix for the on-device blue dot (2026-12-27
 * map-first adoption). Returns null for anything unusable instead of
 * guessing; a missing/invalid accuracy keeps the dot but drops the
 * accuracy circle (accuracyMeters null), never a fabricated radius.
 * The coordinate itself is only ever drawn locally.
 */
export function planBasemapLocation(input) {
  const { lat, lon, accuracyMeters } = input ?? {};
  if (!Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878 ||
      !Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  return Object.freeze({
    lat, lon,
    accuracyMeters: Number.isFinite(accuracyMeters) && accuracyMeters >= 0
      ? accuracyMeters : null,
  });
}

/**
 * Project the blue dot onto the fetched tile rectangle. Returns null
 * when the fix is outside the rectangle (never clamped to an edge).
 * accuracyRadiusFraction is the accuracy radius as a fraction of the
 * view width, or null when accuracy is unknown; a value above 1
 * means the circle is larger than the view and must not be drawn at
 * a silently reduced size.
 */
export function projectBasemapLocation(location, tiles) {
  const planned = planBasemapLocation(location);
  if (!planned) throw new TypeError("location must carry a valid coordinate");
  const { positioned } = projectBasemapPins(
    [{ index: 0, name: "current-location", lat: planned.lat, lon: planned.lon }],
    tiles);
  if (positioned.length === 0) return null;
  const zoom = tiles[0].z;
  const widthPx = new Set(tiles.map((tile) => tile.x)).size *
    BASEMAP_LIMITS.tileSizePx;
  const metersPerPixel = 156543.03392 *
    Math.cos((planned.lat * Math.PI) / 180) / 2 ** zoom;
  return Object.freeze({
    left: positioned[0].left,
    top: positioned[0].top,
    accuracyRadiusFraction: planned.accuracyMeters === null
      ? null : planned.accuracyMeters / metersPerPixel / widthPx,
  });
}

/**
 * The schematic relative-position map is the fallback for when the
 * basemap cannot be used (offline, fetch failure, closed, auto
 * display off), not a second always-on map (2026-12-27 map-first
 * adoption). It shows only when a schematic was actually drawn and
 * no usable basemap view is on screen; anything unknown keeps the
 * schematic visible rather than hiding the only position cue.
 */
export function decideSchematicVisible({ hasSchematic, mapUsable } = {}) {
  return hasSchematic === true && mapUsable !== true;
}

const tileKey = ({ z, x, y }) => `${z}/${x}/${y}`;

export function createBasemapSession({ fetchTile, now = () => performance.now() } = {}) {
  if (typeof fetchTile !== "function") throw new TypeError("fetchTile must be a function");
  let generation = 0;
  let starts = 0;
  let lastViewStartAt = null;
  // One queue and slot count for the entire page session, including requests
  // from superseded views that have not settled after abort().
  const controllers = new Set();
  const pending = [];
  let pumping = false;
  const failed = new Map(); // tileKey -> last actual failure, page session
  const retried = new Set(); // consumed explicit retries, page session
  const retryPending = new Map();
  let currentKeys = new Set();
  let viewStarted = false;

  function supersede() {
    const gen = ++generation;
    currentKeys = new Set();
    viewStarted = false;
    retryPending.clear();
    for (const job of pending.splice(0)) job.resolve(null);
    for (const controller of [...controllers]) controller.abort();
    return gen;
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (pending.length > 0) {
        const job = pending[0];
        if (job.gen !== generation) {
          pending.shift().resolve(null);
          continue;
        }
        const key = tileKey(job.tile);
        // Returning to a viewport is not permission to retry a known failure.
        if (!job.retry && failed.has(key)) {
          pending.shift().resolve(failed.get(key));
          continue;
        }
        if (starts >= BASEMAP_LIMITS.maxSessionStarts) {
          pending.shift().resolve({ tile: job.tile, skipped: true });
          continue;
        }
        if (controllers.size >= BASEMAP_LIMITS.maxConcurrent) break;
        pending.shift();
        const controller = new AbortController();
        controllers.add(controller);
        starts += 1;
        if (job.retry) retried.add(key);
        // Includes a view whose first actual request is an explicit retry
        // of an earlier failure (all ordinary requests were suppressed).
        if (!viewStarted) {
          viewStarted = true;
          lastViewStartAt = now();
        }
        // A slot is released only when the injected fetch settles, even
        // when it ignores abort. Never start an old generation's queued work.
        (async () => {
          try {
            const value = await fetchTile(job.tile, controller.signal);
            if (job.gen === generation && !controller.signal.aborted) failed.delete(key);
            job.resolve({ tile: job.tile, ok: true, value });
          } catch (error) {
            const cancelled = controller.signal.aborted || error?.name === "AbortError";
            const result = { tile: job.tile, ok: false, error };
            if (cancelled) result.cancelled = true;
            else if (job.gen === generation) failed.set(key, result);
            job.resolve(result);
          } finally {
            controllers.delete(controller);
            pump();
          }
        })();
      }
    } finally {
      pumping = false;
    }
  }

  async function runTiles(tiles, gen, retry = false) {
    const promises = tiles.map((tile) => new Promise((resolve) => {
      pending.push({ tile, gen, resolve, retry });
    }));
    pump();
    const settled = await Promise.all(promises);
    if (gen !== generation) return null;
    const results = settled.filter((r) => !r.skipped);
    const skipped = settled.filter((r) => r.skipped).map((r) => r.tile);
    return { results, skipped };
  }

  function checkedView(tiles) {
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
    return checked;
  }

  function viewDelay(at) {
    return lastViewStartAt === null ? 0
      : Math.max(0, BASEMAP_LIMITS.minViewIntervalMs - (at - lastViewStartAt));
  }

  async function beginView(checked, at) {
    const gen = supersede();
    if (gen !== generation) return { state: "superseded", results: [], skipped: [] };
    currentKeys = new Set(checked.map(tileKey));
    lastViewStartAt = at;
    // The shared queue records the first actual network start as well.
    const settled = await runTiles(checked, gen);
    if (settled === null || gen !== generation) return { state: "superseded", results: [], skipped: [] };
    const { results, skipped } = settled;
    const state = skipped.length > 0 ? "limit-reached"
      : results.some((r) => !r.ok) ? "partial" : "ok";
    return { state, results, skipped };
  }

  return {
    get starts() { return starts; },
    get remaining() { return BASEMAP_LIMITS.maxSessionStarts - starts; },
    get viewRetryAfterMs() { return viewDelay(now()); },

    /** Explicit display action: a too-soon request still invalidates prior work. */
    async showView(tiles) {
      const checked = checkedView(tiles);
      const at = now();
      const retryAfterMs = viewDelay(at);
      if (retryAfterMs > 0) {
        const gen = supersede();
        if (gen !== generation) return { state: "superseded", results: [], skipped: [] };
        return { state: "too-soon", retryAfterMs, results: [], skipped: checked };
      }
      return beginView(checked, at);
    },

    /**
     * Explicit browsing action. Admit synchronously using the same
     * clock as the actual first network start; refusal cannot clear
     * generation, retry state, or the already-displayed viewport.
     */
    tryMoveView(tiles) {
      const checked = checkedView(tiles);
      const at = now();
      if (starts >= BASEMAP_LIMITS.maxSessionStarts) return { state: "limit-reached" };
      const retryAfterMs = viewDelay(at);
      if (retryAfterMs > 0) return { state: "too-soon", retryAfterMs };
      return { state: "started", result: beginView(checked, at) };
    },

    /** One explicit retry per failed tile of the current view. */
    async retry(tile) {
      const checked = checkTile(tile);
      const key = tileKey(checked);
      if (!currentKeys.has(key) || !failed.has(key) || retried.has(key) || retryPending.has(key)) {
        return { state: "not-retryable", results: [], skipped: [checked] };
      }
      if (starts >= BASEMAP_LIMITS.maxSessionStarts) return { state: "limit-reached", results: [], skipped: [checked] };
      const gen = generation;
      retryPending.set(key, gen);
      let settled;
      try {
        settled = await runTiles([checked], gen, true);
      } finally {
        if (retryPending.get(key) === gen) retryPending.delete(key);
      }
      if (settled === null || gen !== generation) return { state: "superseded", results: [], skipped: [] };
      const { results, skipped } = settled;
      if (skipped.length > 0) return { state: "limit-reached", results, skipped };
      return { state: results[0].ok ? "ok" : "partial", results, skipped };
    },

    /** Stop new fetches and abort in-flight ones; caps persist. */
    close() {
      supersede();
    },
  };
}
