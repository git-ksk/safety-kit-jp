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
 * success. Only tile/style/sprite resources of this profile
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

export const OFFLINE_VECTOR_DEVICE_FONT_IDB = Object.freeze({
  databaseName: "safety-kit-jp-offline-map-device-font",
  version: 1,
  metaStore: "meta",
  resourceStore: "resources",
  metaKey: "current",
});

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
function metaSnapshot(value) {
  const meta = readPlainRecord(value,
    ["profileId", "savedAt", "resourceCount", "totalBytes"]);
  if (!meta || meta.profileId !== DEVICE_FONT_PROFILE_ID ||
      typeof meta.savedAt !== "string" || meta.savedAt.length > 40 ||
      !Number.isFinite(Date.parse(meta.savedAt)) ||
      !Number.isSafeInteger(meta.resourceCount) ||
      meta.resourceCount < 1 ||
      meta.resourceCount > LIMITS.maxEntries ||
      !Number.isSafeInteger(meta.totalBytes) ||
      meta.totalBytes < 1 ||
      meta.totalBytes > LIMITS.maxTotalBytes) {
    throw new TypeError("invalid device-font meta");
  }
  return Object.freeze({ ...meta });
}
function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}
function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(
      transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(
      transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

/**
 * Create the adapter over an explicitly injected IndexedDB
 * factory. Nothing is opened until the first operation.
 */
export function createOfflineVectorDeviceFontIndexedDbStore(
  { indexedDB, databaseName = OFFLINE_VECTOR_DEVICE_FONT_IDB.databaseName } = {},
) {
  if (!indexedDB || typeof indexedDB !== "object" ||
      typeof indexedDB.open !== "function" ||
      typeof databaseName !== "string" || databaseName.length < 1 ||
      databaseName.length > 128) {
    throw new TypeError("explicit IndexedDB factory required");
  }
  const staged = new Map();
  let stagedBytes = 0;
  let busy = false;
  let databasePromise = null;

  function openDatabase() {
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(
          databaseName, OFFLINE_VECTOR_DEVICE_FONT_IDB.version);
        request.onupgradeneeded = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains(
            OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore)) {
            database.createObjectStore(
              OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore);
          }
          if (!database.objectStoreNames.contains(
            OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore)) {
            database.createObjectStore(
              OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(
          request.error ?? new Error("IndexedDB open failed"));
        request.onblocked = () =>
          reject(new Error("IndexedDB open blocked"));
      }).catch(error => {
        databasePromise = null;
        throw error;
      });
    }
    return databasePromise;
  }
  async function operation(work) {
    if (busy) throw new Error("IndexedDB adapter busy");
    busy = true;
    try {
      return await work(await openDatabase());
    } finally {
      busy = false;
    }
  }
  function clearStaged() {
    staged.clear();
    stagedBytes = 0;
  }

  return Object.freeze({
    async writeResource(kind, id, bytes) {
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
      const snapshot = metaSnapshot(meta);
      if (staged.size !== snapshot.resourceCount ||
          stagedBytes !== snapshot.totalBytes) {
        throw new Error("staged count or total mismatch");
      }
      const rows = [...staged.entries()];
      await operation(async database => {
        const transaction = database.transaction(
          [OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore,
            OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore],
          "readwrite");
        const done = transactionDone(transaction);
        const resources = transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore);
        resources.clear();
        for (const [key, row] of rows) {
          resources.put(
            { kind: row.kind, id: row.id, bytes: row.bytes }, key);
        }
        transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore)
          .put({ ...snapshot }, OFFLINE_VECTOR_DEVICE_FONT_IDB.metaKey);
        await done;
      });
      clearStaged();
    },
    async discard() {
      clearStaged();
    },
    async readSaved() {
      return operation(async database => {
        const transaction = database.transaction(
          [OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore,
            OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore],
          "readonly");
        const done = transactionDone(transaction);
        const metaRequest = transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore)
          .get(OFFLINE_VECTOR_DEVICE_FONT_IDB.metaKey);
        const keysRequest = transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore).getAllKeys();
        const rowsRequest = transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore).getAll();
        const [meta, keys, rows] = await Promise.all([
          requestResult(metaRequest),
          requestResult(keysRequest),
          requestResult(rowsRequest),
        ]);
        await done;
        if (meta === undefined && rows.length === 0) return null;
        if (meta === undefined || rows.length === 0 ||
            keys.length !== rows.length ||
            rows.length > LIMITS.maxEntries) {
          throw new Error("saved bundle state unknown");
        }
        const snapshot = metaSnapshot(meta);
        const blobs = [];
        let total = 0;
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (!row || typeof row !== "object" ||
              keys[i] !== `${row.kind}:${row.id}` ||
              !validResource(row.kind, row.id)) {
            throw new Error("saved identity mismatch");
          }
          const bytes = ownBytes(
            row.bytes, LIMITS.maxTotalBytes - total);
          total += bytes.length;
          blobs.push({ kind: row.kind, id: row.id, bytes });
        }
        if (blobs.length !== snapshot.resourceCount ||
            total !== snapshot.totalBytes) {
          throw new Error("saved inventory mismatch");
        }
        return { meta: { ...snapshot }, blobs };
      });
    },
    async deleteSaved() {
      await operation(async database => {
        const transaction = database.transaction(
          [OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore,
            OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore],
          "readwrite");
        const done = transactionDone(transaction);
        transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.metaStore).clear();
        transaction.objectStore(
          OFFLINE_VECTOR_DEVICE_FONT_IDB.resourceStore).clear();
        await done;
      });
      clearStaged();
    },
  });
}
