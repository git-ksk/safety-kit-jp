/**
 * Offline map save orchestration over an injected store
 * (ROADMAP 2026-12-27, slice 5).
 *
 * Not shipped in the PWA build; no fetch, storage, or URL
 * generation here. The caller injects `fetchTile(tile)` returning
 * the tile bytes and a `store` adapter with staging semantics:
 *
 *   writeTile(key, bytes)  stage one tile, invisible to readers
 *   commit(meta)           atomically replace the previous save
 *                          with the staged tiles and metadata
 *   discard()              drop the staged tiles
 *   deleteSaved()          remove the saved map entirely
 *
 * Success condition: the previous save is replaced only after
 * every planned tile was fetched, staged, and recorded within the
 * byte cap (see offline-map-save.mjs). Any failure before commit
 * discards the staging area and leaves the previous save intact,
 * so a half-finished save is never presented as a saved map and
 * never destroys the last good one. Cleanup that never returns
 * must not swallow the original error: discard is raced against
 * `cleanupTimeoutMs` and the original error is always rethrown.
 */

import { createOfflineMapSaveSession } from "./offline-map-save.mjs";

export const OFFLINE_MAP_STORE_LIMITS = Object.freeze({
  maxConcurrency: 8,
  defaultConcurrency: 4,
  defaultCleanupTimeoutMs: 5000,
});

function tileKey(tile) {
  return `${tile.z}/${tile.x}/${tile.y}`;
}

async function discardBestEffort(store, cleanupTimeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => store.discard()),
      new Promise((resolve) => { timer = setTimeout(resolve, cleanupTimeoutMs); }),
    ]);
  } catch {
    // The original error is what the caller must see.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch and stage every tile in `plan`, then commit atomically.
 * Returns the validated saved-map metadata. Throws the original
 * fetch/storage/cap error after discarding the staging area.
 */
export async function saveOfflineMap(options) {
  const {
    plan, layer, attribution, maxBytes, fetchTile, store, savedAt,
    concurrency = OFFLINE_MAP_STORE_LIMITS.defaultConcurrency,
    cleanupTimeoutMs = OFFLINE_MAP_STORE_LIMITS.defaultCleanupTimeoutMs,
  } = options ?? {};
  if (typeof fetchTile !== "function" || !store ||
      typeof store.writeTile !== "function" ||
      typeof store.commit !== "function" ||
      typeof store.discard !== "function") {
    throw new TypeError("fetchTile and a staging store adapter are required");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 ||
      concurrency > OFFLINE_MAP_STORE_LIMITS.maxConcurrency) {
    throw new RangeError(
      `concurrency must be within 1..${OFFLINE_MAP_STORE_LIMITS.maxConcurrency}`);
  }
  if (!Number.isFinite(cleanupTimeoutMs) || cleanupTimeoutMs < 0) {
    throw new RangeError("cleanupTimeoutMs must be a non-negative number");
  }
  const session = createOfflineMapSaveSession(plan, { layer, attribution, maxBytes });

  let nextIndex = 0;
  let failure = null;
  async function worker() {
    while (!failure && nextIndex < plan.tiles.length) {
      const tile = plan.tiles[nextIndex];
      nextIndex += 1;
      try {
        const bytes = await fetchTile(tile);
        if (!(bytes instanceof Uint8Array) || bytes.length < 1) {
          throw new RangeError(`tile ${tileKey(tile)} returned no bytes`);
        }
        if (failure) return;
        await store.writeTile(tileKey(tile), bytes);
        session.recordTile(tile, bytes.length);
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, plan.tiles.length) }, worker));

  if (failure) {
    session.fail();
    await discardBestEffort(store, cleanupTimeoutMs);
    throw failure;
  }
  const meta = session.finalize(savedAt);
  if (!meta) {
    const error = new RangeError("save did not complete; previous save kept");
    await discardBestEffort(store, cleanupTimeoutMs);
    throw error;
  }
  try {
    await store.commit(meta);
  } catch (error) {
    await discardBestEffort(store, cleanupTimeoutMs);
    throw error;
  }
  return meta;
}

/**
 * Delete the saved map through the adapter. Errors propagate:
 * a failed deletion is never reported as deleted.
 */
export async function deleteOfflineMap(store) {
  if (!store || typeof store.deleteSaved !== "function") {
    throw new TypeError("a store adapter with deleteSaved is required");
  }
  await store.deleteSaved();
  return true;
}
