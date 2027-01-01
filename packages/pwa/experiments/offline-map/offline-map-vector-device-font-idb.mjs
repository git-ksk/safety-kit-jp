/**
 * Device-font offline vector-map real IndexedDB adapter
 * (ROADMAP 2026-12-31, device-font-6.23.1-v1). Not shipped in
 * the PWA build and never opened implicitly: the caller must
 * explicitly inject an IndexedDB factory (in a browser
 * experiment, globalThis.indexedDB) after the user's
 * real-fetch / persistent-save acceptance approval. No fetch,
 * URL generation, rendering, or publication here.
 *
 * This implements the same staging adapter contract as the
 * synthetic fixture (writeResource / commit / discard /
 * readSaved / deleteSaved) so the existing save and readback
 * gates run unchanged over durable storage. Staging is held
 * privately in memory; commit replaces the previous saved
 * bundle in ONE readwrite transaction (meta record plus every
 * resource), so a quota error or abort leaves the previous
 * saved bundle intact and is reported as a failure, never as
 * success. The storage-only scope ("storage-only-v1", Issue
 * #440 F5) uses a dedicated database and a meta record that
 * names the scope with icon-reference coverage and rendering
 * explicitly unverified; a strict meta is refused by the
 * storage-only adapter and a storage-only meta by the strict
 * adapter, so neither save can be read as the other. Only
 * tile/style/sprite resources of this profile
 * are staged: a glyph resource or a foreign-profile meta is
 * rejected before any transaction starts. readSaved is a
 * separate readonly transaction; a meta record without its
 * resources (or resources without meta) is an unknown state
 * and throws instead of looking like an empty or complete
 * save. Durability, eviction, and cross-tab behaviour are
 * the browser's; this adapter proves none of them.
 */
import { OFFLINE_VECTOR_LIMITS as LIMITS }
  from "./offline-map-vector-ledger.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";
import { readPlainRecord } from "./offline-map-plan.mjs";
import { parseOfflineMapTimestamp } from "./offline-map-meta.mjs";
import { OfflineVectorOutcomeUnknownError }
  from "./offline-map-vector-store.mjs";
import { OFFLINE_VECTOR_STORAGE_ONLY_SCOPE }
  from "./offline-map-vector-device-font-sprite.mjs";

export const OFFLINE_VECTOR_DEVICE_FONT_IDB = Object.freeze({
  databaseName: "safety-kit-jp-offline-map-device-font",
  version: 1,
  metaStore: "meta",
  resourceStore: "resources",
  metaKey: "current",
});

// Dedicated storage-only database: a storage-only bundle never
// shares a database (or a meta shape) with the strict bundle,
// so a strict read-back or renderer can never consume it.
export const OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB = Object.freeze({
  databaseName: "safety-kit-jp-offline-map-device-font-storage-only-v1",
  version: 1,
  metaStore: "meta",
  resourceStore: "resources",
  metaKey: "current",
  scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE,
});

// Only a genuine transaction onabort produces this typed outcome. It
// extends the outcome-unknown error so existing callers that conservatively
// check instanceof keep their contract, while the save/acceptance gates can
// distinguish an acknowledged rollback from an unconfirmed commit.
class OfflineVectorDeviceFontIdbAbortError
  extends OfflineVectorOutcomeUnknownError {
  constructor(cause) {
    super("commit", cause);
    this.name = "OfflineVectorDeviceFontIdbAbortError";
  }
}

// Issuance is private, only from the actual commit transaction's onabort
// handler, and tied to the exact immutable adapter object. Save and the
// acceptance gate consume separate one-use proofs; names/classes alone
// and captured errors from other adapters never grant rollback authority.
const commitAborts = new WeakMap(), acknowledgedSaveAborts = new WeakMap();
export function acknowledgeOfflineVectorDeviceFontCommitAbort(error, store) {
  if (!store || commitAborts.get(error) !== store) return false;
  commitAborts.delete(error);
  acknowledgedSaveAborts.set(error, store);
  return true;
}
export function consumeOfflineVectorDeviceFontSaveAbort(error, store) {
  if (!store || acknowledgedSaveAborts.get(error) !== store) return false;
  acknowledgedSaveAborts.delete(error);
  return true;
}

const kinds = new Set(["tile", "style", "sprite"]);
const typed = Object.getPrototypeOf(Uint8Array.prototype);
const typedName = Object.getOwnPropertyDescriptor(
  typed, Symbol.toStringTag).get;
const typedLength = Object.getOwnPropertyDescriptor(
  typed, "byteLength").get;
const typedBuffer = Object.getOwnPropertyDescriptor(
  typed, "buffer").get;
const bufferLength = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype, "byteLength").get;

function validResource(kind, id) {
  return kinds.has(kind) && typeof id === "string" &&
    id.length > 0 && id.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(id);
}
function ownBytes(value, remaining) {
  if (typedName.call(value) !== "Uint8Array") {
    throw new TypeError("invalid resource bytes");
  }
  bufferLength.call(typedBuffer.call(value));
  const size = typedLength.call(value);
  if (size < 1 || size > remaining) {
    throw new RangeError("resource byte cap exceeded");
  }
  const copy = new Uint8Array(size);
  typed.set.call(copy, value);
  if (typedLength.call(value) !== size) {
    throw new TypeError("resource bytes changed");
  }
  return copy;
}
const META_KEYS = ["profileId", "savedAt", "resourceCount", "totalBytes"];
const STORAGE_ONLY_META_KEYS = ["profileId", "scope", "savedAt",
  "resourceCount", "totalBytes", "planDigest", "entriesDigest",
  "iconReferenceCoverageVerified", "renderingVerified"];
function metaSnapshot(value, storageOnly = false) {
  const meta = readPlainRecord(value,
    storageOnly ? STORAGE_ONLY_META_KEYS : META_KEYS);
  if (!meta || meta.profileId !== DEVICE_FONT_PROFILE_ID ||
      parseOfflineMapTimestamp(meta.savedAt, 8640000000000000) === null ||
      !Number.isSafeInteger(meta.resourceCount) ||
      meta.resourceCount < 1 ||
      meta.resourceCount > LIMITS.maxEntries ||
      !Number.isSafeInteger(meta.totalBytes) ||
      meta.totalBytes < 1 ||
      meta.totalBytes > LIMITS.maxTotalBytes ||
      (storageOnly &&
        (meta.scope !== OFFLINE_VECTOR_STORAGE_ONLY_SCOPE ||
          !/^[a-f0-9]{64}$/.test(meta.planDigest ?? "") ||
          !/^[a-f0-9]{64}$/.test(meta.entriesDigest ?? "") ||
          meta.iconReferenceCoverageVerified !== false ||
          meta.renderingVerified !== false))) {
    throw new TypeError("invalid device-font meta");
  }
  return Object.freeze({ ...meta });
}
// An error event can bubble from a request before the final abort. Treat
// complete/abort as the only terminal events; one promise owns the outcome.
// Keep follow-up requests inside the request callback's active transaction.
function runTransaction(database, mode, start, commitStore = null) {
  const transaction = database.transaction(
    [OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore,
      OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore], mode);
  return new Promise((resolve, reject) => {
    let failure, result;
    const fail = error => {
      if (failure !== undefined) return;
      failure = error ?? new Error("IndexedDB operation failed");
      try {
        transaction.abort();
      } catch {
        // If already finishing, wait for its terminal event; never report
        // success after an enqueue, validation, or request failure.
      }
    };
    const run = callback => {
      if (failure !== undefined) return;
      try { callback(); } catch (error) { fail(error); }
    };
    const request = (operation, callback) => {
      const req = operation();
      req.onerror = () => fail(req.error);
      req.onsuccess = () => run(() => callback?.(req.result));
    };
    transaction.oncomplete = () => {
      if (failure !== undefined) reject(failure);
      else resolve(result);
    };
    transaction.onabort = () => {
      const cause = failure ??
        transaction.error ?? new Error("IndexedDB transaction aborted");
      if (commitStore === null) reject(cause);
      else {
        const acknowledged = new OfflineVectorDeviceFontIdbAbortError(cause);
        commitAborts.set(acknowledged, commitStore);
        reject(acknowledged);
      }
    };
    run(() => {
      const meta = transaction.objectStore(OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore);
      const resources = transaction.objectStore(OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore);
      for (const store of [meta, resources]) {
        if (store.keyPath !== null || store.autoIncrement !== false) {
          throw new Error("unexpected IndexedDB store schema");
        }
      }
      start({ meta, resources, request, finish: value => { result = value; } });
    });
  });
}

/**
 * Create the adapter over an explicitly injected IndexedDB
 * factory. Nothing is opened until the first operation.
 */
export function createOfflineVectorDeviceFontIndexedDbStore(
  { indexedDB, databaseName, scope } = {},
) {
  const storageOnly = scope === OFFLINE_VECTOR_STORAGE_ONLY_SCOPE;
  if (scope !== undefined && !storageOnly) {
    throw new TypeError("unknown storage scope");
  }
  const config = storageOnly
    ? OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB
    : OFFLINE_VECTOR_DEVICE_FONT_IDB;
  const name = databaseName ?? config.databaseName;
  // The two scopes never share a database: naming the other
  // scope's database is refused before anything is opened.
  const otherName = storageOnly
    ? OFFLINE_VECTOR_DEVICE_FONT_IDB.databaseName
    : OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB.databaseName;
  if (!indexedDB || typeof indexedDB !== "object" ||
      typeof indexedDB.open !== "function" ||
      typeof name !== "string" || name.length < 1 ||
      name.length > 128 || name === otherName) {
    throw new TypeError("explicit IndexedDB factory required");
  }
  const staged = new Map();
  let stagedBytes = 0;
  let busy = false;
  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(
        name, config.version);
      let blocked = false;
      request.onupgradeneeded = () => {
        if (blocked) {
          request.transaction.abort();
          return;
        }
        try {
          const database = request.result;
          for (const store of [OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore,
            OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore]) {
            if (!database.objectStoreNames.contains(store)) {
              database.createObjectStore(store);
            }
          }
        } catch {
          request.transaction.abort();
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        if (blocked) database.close();
        else {
          database.onversionchange = () => database.close();
          resolve(database);
        }
      };
      request.onerror = () => reject(
        request.error ?? new Error("IndexedDB open failed"));
      request.onblocked = () => {
        blocked = true;
        reject(new Error("IndexedDB open blocked"));
      };
    });
  }
  async function operation(work) {
    if (busy) throw new Error("IndexedDB adapter busy");
    busy = true;
    let database;
    try {
      database = await openDatabase();
      return await work(database);
    } finally {
      try { database?.close(); } finally { busy = false; }
    }
  }
  function clearStaged() {
    staged.clear();
    stagedBytes = 0;
  }

  const adapter = Object.freeze({
    async writeResource(kind, id, bytes) {
      if (busy) throw new Error("IndexedDB adapter busy");
      if (!validResource(kind, id)) {
        throw new TypeError("invalid staged resource");
      }
      const key = `${kind}:${id}`;
      if (staged.has(key)) throw new Error("duplicate staged resource");
      if (staged.size >= LIMITS.maxEntries) {
        throw new RangeError("staging resource cap exceeded");
      }
      const copy = ownBytes(bytes, LIMITS.maxTotalBytes - stagedBytes);
      staged.set(key, { kind, id, bytes: copy });
      stagedBytes += copy.length;
    },
    async commit(meta) {
      const snapshot = metaSnapshot(meta, storageOnly);
      if (staged.size !== snapshot.resourceCount ||
          stagedBytes !== snapshot.totalBytes) {
        throw new Error("staged count or total mismatch");
      }
      const rows = [...staged.entries()];
      try {
        await operation(database => runTransaction(database, "readwrite",
          ({ meta, resources, request }) => {
            request(() => resources.clear());
            for (const [key, row] of rows) {
              request(() => resources.put(
                { kind: row.kind, id: row.id, bytes: row.bytes }, key));
            }
            request(() => meta.put({ ...snapshot },
              OFFLINE_VECTOR_DEVICE_FONT_IDB.metaKey));
          }, adapter));
      } catch (error) {
        // A genuine onabort rollback is acknowledged, so the staging
        // left in this adapter is safe to drop before rethrowing.
        if (commitAborts.get(error) === adapter) clearStaged();
        throw error;
      }
      clearStaged();
    },
    async discard() {
      if (busy) throw new Error("IndexedDB adapter busy");
      clearStaged();
    },
    async readSaved() {
      return operation(database => runTransaction(database, "readonly",
        ({ meta, resources, request, finish }) => {
          request(() => meta.count(), metaCount => {
            if (metaCount !== 0 && metaCount !== 1) {
              throw new Error("saved bundle state unknown");
            }
            request(() => meta.get(OFFLINE_VECTOR_DEVICE_FONT_IDB.metaKey),
              storedMeta => {
                if ((storedMeta === undefined) !== (metaCount === 0)) {
                  throw new Error("saved bundle state unknown");
                }
                const snapshot = storedMeta === undefined
                  ? null : metaSnapshot(storedMeta, storageOnly);
                request(() => resources.count(), count => {
                  if (!snapshot && count === 0) {
                    finish(null);
                    return;
                  }
                  if (!snapshot || count === 0) {
                    throw new Error("saved bundle state unknown");
                  }
                  if (count !== snapshot.resourceCount) {
                    throw new Error("saved inventory mismatch");
                  }
                  const blobs = [];
                  const seen = new Set();
                  let total = 0;
                  // No getAll: only one row is inspected at a time, and copies
                  // are charged against the already bounded declared total.
                  request(() => resources.openCursor(), cursor => {
                    if (cursor === null) {
                      if (blobs.length !== count || total !== snapshot.totalBytes) {
                        throw new Error("saved inventory mismatch");
                      }
                      finish({ meta: { ...snapshot }, blobs });
                      return;
                    }
                    if (blobs.length >= count) {
                      throw new Error("saved inventory mismatch");
                    }
                    const row = readPlainRecord(cursor.value, ["kind", "id", "bytes"]);
                    if (!row || !validResource(row.kind, row.id) ||
                        cursor.key !== row.kind + ":" + row.id || seen.has(cursor.key)) {
                      throw new Error("saved identity mismatch");
                    }
                    const bytes = ownBytes(row.bytes, snapshot.totalBytes - total);
                    seen.add(cursor.key);
                    total += bytes.length;
                    blobs.push({ kind: row.kind, id: row.id, bytes });
                    cursor.continue();
                  });
                });
              });
          });
        }));
    },
    async deleteSaved() {
      await operation(database => runTransaction(database, "readwrite",
        ({ meta, resources, request }) => {
          request(() => meta.clear());
          request(() => resources.clear());
        }));
      clearStaged();
    },
  });
  return adapter;
}
