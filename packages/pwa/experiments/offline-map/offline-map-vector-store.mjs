/**
 * Offline vector-map write/delete failure gate (ROADMAP
 * 2026-12-28, OpenFreeMap design, slice 20). Not shipped in
 * the PWA build; no fetch, URL generation, rendering, or
 * real storage here. Orchestration runs over an INJECTED
 * fake/test adapter only.
 *
 * Success ("saved": true) means only this: the slice-17
 * bundle gate verified the synthetic resources on one
 * snapshot, the declared saved-at timestamp is canonical
 * UTC and not in the future against a separate trusted
 * clock, every verified resource copy was handed to the
 * adapter's staging area, and the adapter acknowledged
 * commit. An unverified bundle or invalid saved-at never
 * touches the adapter, so no partial or unverified map can
 * replace the previously committed state. A pre-commit
 * write failure discards staging and rethrows the original
 * error even when discard itself fails or never finishes;
 * a commit or delete failure may be post-effect and is
 * reported as outcome-unknown, never as rolled back.
 * Timeouts bound observation, never cancel an underlying
 * operation, so a timed-out adapter identity is fenced
 * permanently: no new save/delete and no conflicting
 * discard. This does not prove anything was stored
 * durably or that a map renders offline;
 * inventoryVerified and renderingVerified therefore
 * remain false. Real acquisition, persistent-storage
 * acceptance, and publication each need their own
 * approval.
 */
import { parseOfflineMapTimestamp } from "./offline-map-meta.mjs";
import { verifyOfflineVectorBundle } from "./offline-map-vector-bundle.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";

export const OFFLINE_VECTOR_STORE_LIMITS = Object.freeze({
  defaultOperationTimeoutMs: 5000,
  defaultCleanupTimeoutMs: 5000,
  maxTimeoutMs: 30000,
});
const owners = new WeakMap(); // same-process, exact adapter identity only
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(
  typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(
  typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(
  typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

class AdapterTimeout extends Error {
  constructor(label) {
    super(`${label} timed out; adapter fenced, outcome may be unknown`);
    this.name = "OfflineVectorAdapterTimeout";
  }
}
export class OfflineVectorOutcomeUnknownError extends Error {
  constructor(label, cause) {
    super(`${label} outcome unknown; adapter fenced, do not assume rollback`,
      { cause });
    this.name = "OfflineVectorOutcomeUnknownError";
  }
}
function checkTimeout(value) {
  if (!Number.isInteger(value) || value < 1 ||
      value > OFFLINE_VECTOR_STORE_LIMITS.maxTimeoutMs) {
    throw new RangeError("timeout outside 1..maxTimeoutMs");
  }
}
function acquire(store) {
  if (owners.has(store)) {
    throw new Error("adapter is busy or fenced; do not reuse");
  }
  const lease = { fenced: false };
  owners.set(store, lease);
  return lease;
}
function release(store, lease) {
  if (!lease.fenced && owners.get(store) === lease) owners.delete(store);
}
async function bounded(label, operation, ms, lease) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          lease.fenced = true;
          reject(new AdapterTimeout(label));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function discardAfterSettled(store, timeout, lease) {
  // A timed-out in-flight write may still mutate staging:
  // never start discard or reuse its adapter as though
  // work had stopped. Discard failure fences the adapter
  // but must never mask the original write error.
  if (lease.fenced) return;
  try {
    await bounded("discard", () => store.discard(), timeout, lease);
  } catch {
    lease.fenced = true;
  }
}

// Private copies taken synchronously before any await, so
// the bytes staged are exactly the bytes the bundle gate
// verifies and later caller mutation cannot change them.
// Returns null for anything the bundle gate would reject;
// the gate itself then supplies the finite reason code.
function snapshotBlobs(blobs) {
  if (!Array.isArray(blobs)) return null;
  const count = Object.getOwnPropertyDescriptor(blobs, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(blobs).length !== count + 1) return null;
  const snapshot = [];
  let total = 0;
  try {
    for (let i = 0; i < count; i += 1) {
      const d = Object.getOwnPropertyDescriptor(blobs, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return null;
      const blob = d.value;
      if (!blob || typeof blob !== "object") return null;
      const proto = Object.getPrototypeOf(blob);
      if (proto !== Object.prototype && proto !== null) return null;
      const descriptors = Object.getOwnPropertyDescriptors(blob);
      if (Reflect.ownKeys(descriptors).length !== 3) return null;
      const record = Object.create(null);
      for (const key of ["kind", "id", "bytes"]) {
        const descriptor = descriptors[key];
        if (!descriptor || !descriptor.enumerable ||
            !Object.hasOwn(descriptor, "value")) return null;
        record[key] = descriptor.value;
      }
      if (typeof record.kind !== "string" ||
          typeof record.id !== "string") return null;
      if (typedArrayName.call(record.bytes) !== "Uint8Array") return null;
      // SharedArrayBuffer-backed views fail here: their
      // bytes could change after verification.
      arrayBufferLength.call(typedArrayBuffer.call(record.bytes));
      total += typedArrayLength.call(record.bytes);
      if (total > OFFLINE_VECTOR_LIMITS.maxTotalBytes) return null;
      snapshot.push(record);
    }
    for (const record of snapshot) {
      const copy = new Uint8Array(typedArrayLength.call(record.bytes));
      typedArraySet.call(copy, record.bytes);
      record.bytes = copy;
    }
  } catch {
    return null;
  }
  return snapshot;
}

function result(fields) {
  return Object.freeze({
    saved: false,
    bundleVerified: false,
    inventoryVerified: false,
    renderingVerified: false,
    reason: null,
    savedAt: null,
    resourceCount: null,
    totalBytes: null,
    ...fields,
  });
}

/**
 * Stage and commit a synthetic vector bundle through an
 * injected adapter. Fail-closed: an unverified bundle or
 * invalid saved-at returns saved:false without touching
 * the adapter. Pre-commit write failures discard staging
 * and rethrow the original error; commit failures throw
 * OfflineVectorOutcomeUnknownError. A commit
 * acknowledgement in a mock does not prove real inventory.
 */
export async function saveOfflineVectorBundle(options) {
  const {
    plan, entries, session, blobs, savedAt, nowMs, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
    cleanupTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultCleanupTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object" ||
      typeof store.writeResource !== "function" ||
      typeof store.commit !== "function" ||
      typeof store.discard !== "function") {
    throw new TypeError("staging adapter required");
  }
  checkTimeout(operationTimeoutMs);
  checkTimeout(cleanupTimeoutMs);
  // Snapshot synchronously, before the first await.
  const snapshot = snapshotBlobs(blobs);
  const savedAtValid = parseOfflineMapTimestamp(savedAt, nowMs) !== null;
  const bundle = await verifyOfflineVectorBundle(
    plan, entries, session, snapshot ?? blobs);
  if (!bundle.bundleVerified || snapshot === null) {
    return result({
      bundleVerified: false,
      reason: bundle.reason ?? "bundle-not-verified",
      totalBytes: bundle.totalBytes,
    });
  }
  if (!savedAtValid) {
    return result({
      bundleVerified: true,
      reason: "invalid-saved-at",
      totalBytes: bundle.totalBytes,
    });
  }
  const lease = acquire(store);
  try {
    for (const record of snapshot) {
      // Stage a fresh copy so adapter-side mutation of a
      // staged buffer cannot reach the verified snapshot.
      const staged = new Uint8Array(record.bytes);
      try {
        await bounded("write",
          () => store.writeResource(record.kind, record.id, staged),
          operationTimeoutMs, lease);
      } catch (error) {
        await discardAfterSettled(store, cleanupTimeoutMs, lease);
        throw error;
      }
    }
    const meta = Object.freeze({
      savedAt,
      resourceCount: snapshot.length,
      totalBytes: bundle.totalBytes,
    });
    try {
      await bounded("commit", () => store.commit(meta),
        operationTimeoutMs, lease);
    } catch (error) {
      lease.fenced = true;
      throw new OfflineVectorOutcomeUnknownError("commit", error);
    }
    return result({
      saved: true,
      bundleVerified: true,
      savedAt,
      resourceCount: snapshot.length,
      totalBytes: bundle.totalBytes,
    });
  } finally {
    release(store, lease);
  }
}

/** Mock adapter acknowledgement only. On ambiguous failure fence it. */
export async function deleteOfflineVectorBundle(
  store,
  operationTimeoutMs =
    OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
) {
  if (!store || typeof store !== "object" ||
      typeof store.deleteSaved !== "function") {
    throw new TypeError("store adapter with deleteSaved required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    try {
      await bounded("delete", () => store.deleteSaved(),
        operationTimeoutMs, lease);
    } catch (error) {
      lease.fenced = true;
      throw new OfflineVectorOutcomeUnknownError("delete", error);
    }
    return true;
  } finally {
    release(store, lease);
  }
}
