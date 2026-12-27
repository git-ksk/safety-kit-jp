/**
 * Pure orchestration over an INJECTED fake/test adapter. No actual
 * network, URL, browser storage or deployment here. Adapter must
 * isolate a single staging area from its old committed state and
 * atomically replace it on commit(rawMeta); caller must exclusively
 * own this adapter identity and not invoke it via another wrapper.
 * No real storage/atomicity/inventory or imagery guarantee. A commit
 * rejection may be post-effect and is explicitly outcome-unknown.
 * Timeouts bound observation, never cancel an underlying operation.
 * In that case permanently fence the same adapter identity: no new
 * save/delete and no conflicting discard. A real adapter needs its
 * own durable transaction/lease, recovery and inventory proof.
 */
import { createOfflineMapSaveSession } from "./offline-map-save.mjs";
import { parseOfflineMapTimestamp } from "./offline-map-meta.mjs";

export const OFFLINE_MAP_STORE_LIMITS = Object.freeze({ maxConcurrency: 8, defaultConcurrency: 4,
  defaultOperationTimeoutMs: 5000, defaultCleanupTimeoutMs: 5000, maxTimeoutMs: 30000 });
const owners = new WeakMap(); // same-process, exact adapter identity only
const tileKey = tile => `${tile.z}/${tile.x}/${tile.y}`;
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength").get;

class AdapterTimeout extends Error {
  constructor(label) { super(`${label} timed out; adapter fenced, outcome may be unknown`); this.name = "OfflineMapAdapterTimeout"; }
}
export class OfflineMapOutcomeUnknownError extends Error {
  constructor(label, cause) { super(`${label} outcome unknown; adapter fenced, do not assume rollback`, { cause }); this.name = "OfflineMapOutcomeUnknownError"; }
}
function checkTimeout(value) {
  if (!Number.isInteger(value) || value < 1 || value > OFFLINE_MAP_STORE_LIMITS.maxTimeoutMs) throw new RangeError("timeout outside 1..maxTimeoutMs");
}
function acquire(store) {
  if (owners.has(store)) throw new Error("adapter is busy or fenced; do not reuse");
  const lease = { fenced: false }; owners.set(store, lease); return lease;
}
function release(store, lease) { if (!lease.fenced && owners.get(store) === lease) owners.delete(store); }
async function bounded(label, operation, ms, lease) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => { lease.fenced = true; reject(new AdapterTimeout(label)); }, ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function discardAfterSettled(store, timeout, lease) {
  // A timed-out in-flight operation may still mutate staging: never
  // start discard or reuse its adapter as though work had stopped.
  if (lease.fenced) return;
  try { await bounded("discard", () => store.discard(), timeout, lease); }
  catch { lease.fenced = true; }
}

export async function saveOfflineMap(options) {
  const { plan, layer, attribution, maxBytes, fetchTile, store, savedAt, nowMs,
    concurrency = OFFLINE_MAP_STORE_LIMITS.defaultConcurrency,
    operationTimeoutMs = OFFLINE_MAP_STORE_LIMITS.defaultOperationTimeoutMs,
    cleanupTimeoutMs = OFFLINE_MAP_STORE_LIMITS.defaultCleanupTimeoutMs } = options ?? {};
  if (typeof fetchTile !== "function" || !store || typeof store !== "object" ||
      typeof store.writeTile !== "function" || typeof store.commit !== "function" || typeof store.discard !== "function") throw new TypeError("fetchTile and staging adapter required");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > OFFLINE_MAP_STORE_LIMITS.maxConcurrency) throw new RangeError("concurrency outside adopted range");
  checkTimeout(operationTimeoutMs); checkTimeout(cleanupTimeoutMs);
  if (parseOfflineMapTimestamp(savedAt, nowMs) === null) throw new RangeError("invalid or future timestamp");
  const session = createOfflineMapSaveSession(plan, { layer, attribution, maxBytes });
  const tiles = session.plan.tiles; // exclusively consume rederived frozen plan
  const lease = acquire(store);
  try {
    let nextIndex = 0, failed = false, failure;
    async function worker() {
      while (!failed && nextIndex < tiles.length) {
        const tile = tiles[nextIndex++];
        try {
          const bytes = await bounded("fetch", () => fetchTile(tile), operationTimeoutMs, lease);
          if (!(bytes instanceof Uint8Array)) throw new RangeError("invalid tile bytes");
          const size = byteLengthOf.call(bytes);
          if (failed) return;
          // There is no await between checking/charging the cap and
          // reserving it. Other workers cannot stage over the total.
          session.recordTile(tile, size);
          // Copy before handing off so mutable fetched bytes cannot
          // change staging through aliases (byte tally isn't PNG QA).
          const staged = new Uint8Array(bytes);
          if (staged.byteLength !== size) throw new RangeError("tile byte count changed before staging");
          await bounded("write", () => store.writeTile(tileKey(tile), staged), operationTimeoutMs, lease);
        } catch (error) {
          if (!failed) { failed = true; failure = error; }
          session.fail(); return;
        }
      }
    }
    // All started workers settle before ordinary precommit cleanup.
    // An underlying timed-out operation can outlive its worker;
    // the permanent fence then prevents discard and reuse.
    await Promise.all(Array.from({ length: Math.min(concurrency, tiles.length) }, worker));
    if (failed) { await discardAfterSettled(store, cleanupTimeoutMs, lease); throw failure; }
    const result = session.finalize(savedAt, nowMs);
    if (!result) { session.fail(); await discardAfterSettled(store, cleanupTimeoutMs, lease); throw new RangeError("save tally incomplete"); }
    try { await bounded("commit", () => store.commit(result.rawMeta), operationTimeoutMs, lease); }
    catch (error) { lease.fenced = true; throw new OfflineMapOutcomeUnknownError("commit", error); }
    // Commit acknowledgement in a mock does not prove real inventory.
    return result.candidate;
  } finally { release(store, lease); }
}

/** Mock adapter acknowledgement only. On ambiguous failure fence it. */
export async function deleteOfflineMap(store, operationTimeoutMs = OFFLINE_MAP_STORE_LIMITS.defaultOperationTimeoutMs) {
  if (!store || typeof store !== "object" || typeof store.deleteSaved !== "function") throw new TypeError("store adapter with deleteSaved required");
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    try { await bounded("delete", () => store.deleteSaved(), operationTimeoutMs, lease); }
    catch (error) { lease.fenced = true; throw new OfflineMapOutcomeUnknownError("delete", error); }
    return true;
  } finally { release(store, lease); }
}
