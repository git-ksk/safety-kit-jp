/** Synthetic transactional fixture for the offline store contract.
 * The browser IndexedDB factory is deliberately disconnected. This models
 * separate handles, session-owned staging and atomic replacement, but does
 * NOT establish cross-tab browser isolation, persistence, quota or eviction.
 * No browser database is opened by this module.
 */
import { OFFLINE_VECTOR_LIMITS as LIMITS } from "./offline-map-vector-ledger.mjs";
import { readPlainRecord } from "./offline-map-plan.mjs";

const backends = new WeakMap();
const stores = new WeakMap();
const kinds = new Set(["tile", "style", "sprite", "glyph"]);
const typed = Object.getPrototypeOf(Uint8Array.prototype);
const name = Object.getOwnPropertyDescriptor(typed, Symbol.toStringTag).get;
const length = Object.getOwnPropertyDescriptor(typed, "byteLength").get;
const buffer = Object.getOwnPropertyDescriptor(typed, "buffer").get;
const abLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const faults = new Set(["commit", "same-count-stage", "stage-bytes", "read-bytes", "read-meta"]);
export const OFFLINE_VECTOR_IDB_LIMITS = Object.freeze({ syntheticOnly: true });

/** Opaque private fixture backend; only fixed failure injections are public. */
export function createOfflineVectorFixtureBackend() {
  const state = { stages: new Map(), saved: null, busy: false, owner: null, fenced: false, fault: null };
  const backend = Object.freeze({ failOnce(kind) {
    if (!faults.has(kind) || state.fenced || state.fault !== null) throw new TypeError("invalid fixture fault");
    state.fault = kind;
  } });
  backends.set(backend, state);
  return backend;
}
function takeFault(state, kind) {
  if (state.fault !== kind) return false;
  state.fault = null; return true;
}
function requireAccess(state, owner) {
  if (state.fenced || state.busy || (state.owner !== null && state.owner !== owner))
    throw new Error("fixture store busy or fenced");
}
async function operation(state, owner, work) {
  requireAccess(state, owner); state.busy = true;
  try { return await work(); }
  finally { state.busy = false; }
}
function ownBytes(value, remaining) {
  if (name.call(value) !== "Uint8Array") throw new TypeError("invalid resource bytes");
  abLength.call(buffer.call(value));
  const n = length.call(value);
  if (n < 1 || n > remaining) throw new RangeError("resource byte cap exceeded");
  const copy = new Uint8Array(n); typed.set.call(copy, value);
  if (length.call(value) !== n) throw new TypeError("resource bytes changed");
  return copy;
}
async function digest(bytes) {
  const raw = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return [...raw].map(b => b.toString(16).padStart(2, "0")).join("");
}
function validResource(kind, id) {
  return kinds.has(kind) && typeof id === "string" && id.length > 0 && id.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(id);
}
function metaSnapshot(value) {
  // Glyph profile meta has three keys; device-font meta adds
  // its profile id. No other shape is staged.
  const m = readPlainRecord(value, ["savedAt", "resourceCount", "totalBytes"]) ??
    readPlainRecord(value, ["profileId", "savedAt", "resourceCount", "totalBytes"]);
  if (!m || (Object.hasOwn(m, "profileId") &&
      (typeof m.profileId !== "string" || m.profileId.length < 1 ||
       m.profileId.length > 64 || /[\u0000-\u001f\u007f]/.test(m.profileId))) ||
      typeof m.savedAt !== "string" || m.savedAt.length > 40 || !Number.isFinite(Date.parse(m.savedAt)) ||
      !Number.isSafeInteger(m.resourceCount) || m.resourceCount < 1 || m.resourceCount > LIMITS.maxEntries ||
      !Number.isSafeInteger(m.totalBytes) || m.totalBytes < 1 || m.totalBytes > LIMITS.maxTotalBytes)
    throw new TypeError("invalid fixture meta");
  return Object.freeze({ ...m });
}
function stageOf(state, owner) { return state.stages.get(owner) ?? { rows: new Map(), total: 0 }; }
function totals(state) {
  let count = 0, bytes = 0;
  for (const stage of state.stages.values()) { count += stage.rows.size; bytes += stage.total; }
  return { count, bytes };
}

function adapter(state, owner) {
  const expected = new Map();
  function clearOwn() { state.stages.delete(owner); expected.clear(); }
  const run = work => {
    if (!stores.has(store)) throw new Error("fixture session closed");
    return operation(state, owner, work);
  };
  const store = Object.freeze({
    async writeResource(kind, id, bytes) {
      return run(async () => {
        if (!validResource(kind, id)) throw new TypeError("invalid staged resource");
        const key = `${kind}:${id}`, stage = stageOf(state, owner), aggregate = totals(state);
        if (stage.rows.has(key) || expected.has(key)) throw new Error("duplicate staged resource");
        if (aggregate.count >= LIMITS.maxEntries) throw new RangeError("staging resource cap exceeded");
        const copy = ownBytes(bytes, LIMITS.maxTotalBytes - aggregate.bytes);
        const sha256 = await digest(copy);
        // In this fixture every committed row has separate session-local
        // expected metadata. No shared staging clear or last-writer merging.
        stage.rows.set(key, { kind, id, bytes: copy }); stage.total += copy.length;
        expected.set(key, Object.freeze({ kind, id, byteCount: copy.length, sha256 }));
        state.stages.set(owner, stage);
      });
    },
    async commit(meta) {
      return run(async () => {
        const m = metaSnapshot(meta), stage = stageOf(state, owner);
        if (expected.size !== m.resourceCount || stage.rows.size !== m.resourceCount || stage.total !== m.totalBytes)
          throw new Error("staged count or total mismatch");
        const next = new Map(); let total = 0, count = 0;
        const foreignKey = takeFault(state, "same-count-stage");
        const changedBytes = takeFault(state, "stage-bytes");
        // Bounded cursor-style pass; charge each record before private
        // copy and compare exact metadata+digest, not merely row count.
        for (const [originalKey, row] of stage.rows) {
          if (++count > LIMITS.maxEntries) throw new RangeError("fixture row cap exceeded");
          const key = foreignKey && count === 1 ? "tile:foreign" : originalKey;
          const wanted = expected.get(key);
          if (!wanted || key !== `${row.kind}:${row.id}` || next.has(key) ||
              !validResource(row.kind, row.id) || wanted.kind !== row.kind || wanted.id !== row.id)
            throw new Error("staged identity mismatch");
          const bytes = ownBytes(row.bytes, LIMITS.maxTotalBytes - total);
          if (changedBytes && count === 1) bytes[0] ^= 0xff;
          if (bytes.length !== wanted.byteCount || await digest(bytes) !== wanted.sha256)
            throw new Error("staged digest mismatch");
          total += bytes.length; next.set(key, { kind: row.kind, id: row.id, bytes });
        }
        if (next.size !== expected.size || count !== m.resourceCount || total !== m.totalBytes)
          throw new Error("staged inventory mismatch");
        if (takeFault(state, "commit")) throw new Error("fixture commit failed");
        // One atomic in-memory transaction commit, prior saved preserved
        // on every error before this point. Not a real IDB commit witness.
        state.saved = { meta: m, rows: next }; clearOwn();
      });
    },
    async discard() { return run(async () => { clearOwn(); }); },
    async readSaved() {
      return run(async () => {
        if (!state.saved) return null;
        const { meta, rows } = state.saved;
        const blobs = []; let total = 0;
        if (rows.size < 1 || rows.size > LIMITS.maxEntries) throw new Error("saved row cap exceeded");
        for (const [key, row] of rows) {
          if (blobs.length >= LIMITS.maxEntries || key !== `${row.kind}:${row.id}` || !validResource(row.kind, row.id))
            throw new Error("saved identity mismatch");
          const bytes = ownBytes(row.bytes, LIMITS.maxTotalBytes - total);
          total += bytes.length; blobs.push({ kind: row.kind, id: row.id, bytes });
        }
        if (blobs.length !== meta.resourceCount || total !== meta.totalBytes) throw new Error("saved inventory mismatch");
        if (takeFault(state, "read-bytes")) blobs[0].bytes[0] ^= 0xff;
        return { meta: takeFault(state, "read-meta") ? {} : { ...meta }, blobs };
      });
    },
    async deleteSaved() { return run(async () => { state.saved = null; clearOwn(); }); },
  });
  stores.set(store, { state, owner });
  return store;
}

/** Explicit fixture factory only. A real browser factory is rejected before
 * any property access/open. Existing store adapter contract is preserved. */
export function createOfflineVectorIndexedDbStore({ fixtureBackend, indexedDB } = {}) {
  const state = backends.get(fixtureBackend);
  if (indexedDB !== undefined || !state) throw new TypeError("synthetic fixture backend required; browser storage unapproved");
  return adapter(state, Object.freeze({}));
}

/** Exclusive flow lease spanning acquisition, save and readback, including
 * across separate fixture handles. A private session facade prevents other
 * calls to the original handle from interposing between the two operations. */
export function beginOfflineVectorFixtureAcceptance(store) {
  const authority = stores.get(store);
  if (!authority) throw new TypeError("synthetic fixture store required");
  const { state, owner } = authority;
  requireAccess(state, owner);
  if (state.owner !== null || state.stages.has(owner)) throw new Error("fixture store busy or staged");
  const session = Object.freeze({}); state.owner = session;
  const scoped = adapter(state, session);
  let released = false;
  return Object.freeze({ store: scoped, release() {
    if (released) return;
    released = true;
    // Unsettled async operations cannot be interpreted as rollback. No
    // new handle may use a backend whose operation remains ambiguous.
    stores.delete(scoped);
    if (state.busy || state.owner !== session) { state.fenced = true; return; }
    state.stages.delete(session); state.owner = null;
  } });
}
