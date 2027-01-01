/**
 * Device-font offline vector-map save gate (ROADMAP 2026-12-31,
 * device-font-6.23.1-v1). Not shipped in the PWA build; no
 * fetch, URL generation, rendering, or real storage here.
 * Orchestration runs over an INJECTED trusted fake/test
 * adapter only, sharing the adapter identity lease with both
 * vector profiles.
 *
 * Success ("saved": true) means only this: before the first
 * await, this gate fixed a private snapshot of the bundle
 * inputs -- the canonical plan rederived from the supplied
 * plan, frozen copies of the ledger entries and session read
 * through strict own-data descriptors (dense arrays, exact
 * own-key counts, no accessor, sparse, or extra properties,
 * and no getter ever called), the resources after the same
 * strict descriptor validation (the built manifest itself is
 * frozen and identity-bound, so its original reference is
 * kept for the verifier), and copies of every blob -- and
 * the device-font sprite gate verified that snapshot (built
 * manifest, ledger, every SHA-256, sprite indexes, style
 * candidate derived from the stored style bytes, zero glyph
 * resources), the declared saved-at is
 * canonical UTC and not in the future, every verified copy
 * was staged, and the adapter acknowledged commit of a meta
 * record naming this exact profile. An unverified bundle or
 * invalid saved-at never touches the adapter. A pre-commit
 * write failure discards staging and rethrows the original
 * error even when discard fails or never finishes; a commit
 * failure may be post-effect and is outcome-unknown, never
 * rolled back. Timeouts fence the adapter identity. This
 * proves no durable storage or rendering; inventoryVerified
 * and renderingVerified remain false after save alone. The
 * storage-only save (scope "storage-only-v1", Issue #440 F5)
 * is a separate entry point: it requires the explicit scope,
 * verifies through the storage-only sprite gate, and commits
 * a meta naming the scope, the plan/ledger digests, and
 * icon-reference coverage and rendering as unverified. Those
 * digests hash digest texts generated synchronously from the
 * pre-await snapshot, so caller mutation during any later
 * await cannot rebind the meta to a different plan or ledger
 * than the one verified. It never sets spriteVerified. Real
 * acquisition, persistent-storage acceptance, real
 * rendering, and publication each need their own approval.
 */
import { parseOfflineMapTimestamp } from "./offline-map-meta.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorDeviceFontSprite,
  verifyOfflineVectorDeviceFontStorageOnlySprite,
  OFFLINE_VECTOR_STORAGE_ONLY_SCOPE }
  from "./offline-map-vector-device-font-sprite.mjs";
import { readPlainRecord, rederiveOfflineMapPlan }
  from "./offline-map-plan.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";
import { OfflineVectorOutcomeUnknownError }
  from "./offline-map-vector-store.mjs";
import { acknowledgeOfflineVectorDeviceFontCommitAbort }
  from "./offline-map-vector-device-font-idb.mjs";
import {
  acquireOfflineVectorAdapter as acquire,
  releaseOfflineVectorAdapter as release,
} from "./offline-map-vector-adapter-lease.mjs";

export const OFFLINE_VECTOR_DEVICE_FONT_SAVE_LIMITS = Object.freeze({
  defaultOperationTimeoutMs: 5000,
  defaultCleanupTimeoutMs: 5000,
  maxTimeoutMs: 30000,
});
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
function checkTimeout(value) {
  if (!Number.isInteger(value) || value < 1 ||
      value > OFFLINE_VECTOR_DEVICE_FONT_SAVE_LIMITS.maxTimeoutMs) {
    throw new RangeError("timeout outside 1..maxTimeoutMs");
  }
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
async function discardAfterSettled(discard, timeout, lease) {
  if (lease.fenced) return;
  try {
    await bounded("discard", discard, timeout, lease);
  } catch {
    lease.fenced = true;
  }
}
function adapterMethods(store, names) {
  const methods = Object.create(null);
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(store, name);
    if (!descriptor || !Object.hasOwn(descriptor, "value") ||
        typeof descriptor.value !== "function") {
      throw new TypeError("adapter must have callable data properties");
    }
    methods[name] = descriptor.value;
  }
  return methods;
}
// Private bounded snapshot, same discipline as the glyph
// profile's save: charge each length before copying so later
// caller mutation cannot bypass the aggregate cap.
function snapshotBlobs(blobs) {
  try {
    if (!Array.isArray(blobs)) return { reason: "invalid-blobs" };
    const count = Object.getOwnPropertyDescriptor(blobs, "length")?.value;
    if (!Number.isSafeInteger(count) || count < 0 ||
        count > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(blobs).length !== count + 1) {
      return { reason: "invalid-blobs" };
    }
    const snapshot = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const d = Object.getOwnPropertyDescriptor(blobs, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) {
        return { reason: "invalid-blobs" };
      }
      const blob = d.value;
      if (!blob || typeof blob !== "object") return { reason: "invalid-blobs" };
      const proto = Object.getPrototypeOf(blob);
      if (proto !== Object.prototype && proto !== null) {
        return { reason: "invalid-blobs" };
      }
      const descriptors = Object.getOwnPropertyDescriptors(blob);
      if (Reflect.ownKeys(descriptors).length !== 3) {
        return { reason: "invalid-blobs" };
      }
      const record = Object.create(null);
      for (const key of ["kind", "id", "bytes"]) {
        const descriptor = descriptors[key];
        if (!descriptor || !descriptor.enumerable ||
            !Object.hasOwn(descriptor, "value")) {
          return { reason: "invalid-blobs" };
        }
        record[key] = descriptor.value;
      }
      if (typeof record.kind !== "string" || typeof record.id !== "string" ||
          typedArrayName.call(record.bytes) !== "Uint8Array") {
        return { reason: "invalid-blob" };
      }
      arrayBufferLength.call(typedArrayBuffer.call(record.bytes));
      const size = typedArrayLength.call(record.bytes);
      if (size > OFFLINE_VECTOR_LIMITS.maxTotalBytes - total) {
        return { reason: "bundle-too-large" };
      }
      const copy = new Uint8Array(size);
      typedArraySet.call(copy, record.bytes);
      if (typedArrayLength.call(copy) !== size ||
          typedArrayLength.call(record.bytes) !== size) {
        return { reason: "invalid-blob" };
      }
      total += size;
      record.bytes = copy;
      snapshot.push(record);
    }
    return { snapshot };
  } catch {
    return { reason: "invalid-blob" };
  }
}
// Strict private snapshot of a record list (ledger entries or
// the resource manifest): a dense array whose own keys are
// exactly the indexes plus "length", every index an enumerable
// own data descriptor, and every element an exact plain record
// copied through readPlainRecord. Accessor, sparse, or
// extra-property shapes return null without any getter being
// called; the copies and the list are frozen.
function snapshotRecordList(value, keys) {
  try {
    if (!Array.isArray(value)) return null;
    const count = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (!Number.isSafeInteger(count) || count < 0 ||
        count > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(value).length !== count + 1) {
      return null;
    }
    const snapshot = [];
    for (let i = 0; i < count; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return null;
      const record = readPlainRecord(d.value, keys);
      if (!record) return null;
      snapshot.push(Object.freeze(record));
    }
    return Object.freeze(snapshot);
  } catch {
    return null;
  }
}
// Fix every verifier input before the first await. A component
// that fails strict snapshot validation becomes a null sentinel
// handed to the verifier, which reports its existing reason
// code (invalid-plan / invalid-entries / invalid-resources /
// invalid-session) in its existing priority order; blob
// snapshot failure is reported before this runs, so
// invalid-blobs keeps first priority. The built resource
// manifest is frozen and bound by identity in a WeakMap, so
// after strict validation its original reference -- never a
// copy -- is what the verifier receives.
function snapshotBundleInputs(plan, resources, entries, session) {
  let canonicalPlan = null;
  try {
    canonicalPlan = rederiveOfflineMapPlan(plan);
  } catch {
    canonicalPlan = null;
  }
  const ledger = snapshotRecordList(
    entries, ["kind", "id", "byteCount", "sha256"]);
  const manifest = snapshotRecordList(resources, ["kind", "id", "url"])
    ? resources : null;
  let sessionSnapshot = null;
  try {
    const record = readPlainRecord(session,
      ["tileFetchStarts", "maxConcurrency", "receivedBytes"]);
    sessionSnapshot = record ? Object.freeze(record) : null;
  } catch {
    sessionSnapshot = null;
  }
  return { canonicalPlan, ledger, manifest, sessionSnapshot };
}
function result(fields) {
  return Object.freeze({
    saved: false,
    spriteVerified: false,
    scope: null,
    storageOnlySaved: false,
    iconReferenceCoverageVerified: false,
    profileId: DEVICE_FONT_PROFILE_ID,
    inventoryVerified: false,
    renderingVerified: false,
    reason: null,
    savedAt: null,
    resourceCount: null,
    totalBytes: null,
    ...fields,
  });
}

async function sha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const digest = await subtle.digest(
    "SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Canonical ledger text bound into the storage-only meta, so
// read-back can prove the stored bundle is the exact ledger
// (every key, byte count, and raw SHA-256) that was saved.
export function storageOnlyEntriesDigestText(entries) {
  return JSON.stringify(entries.map(entry => [
    entry.kind, entry.id, entry.byteCount, entry.sha256]));
}

/**
 * Stage and commit a synthetic device-font bundle through an
 * injected adapter. Fail-closed: an unverified bundle or
 * invalid saved-at returns saved:false without touching the
 * adapter. Pre-commit write failures discard staging and
 * rethrow the original error; commit failures throw
 * OfflineVectorOutcomeUnknownError.
 */
async function saveDeviceFontBundle(options, storageOnly) {
  const {
    plan, resources, entries, session, blobs, savedAt, nowMs, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_DEVICE_FONT_SAVE_LIMITS.defaultOperationTimeoutMs,
    cleanupTimeoutMs =
      OFFLINE_VECTOR_DEVICE_FONT_SAVE_LIMITS.defaultCleanupTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("staging adapter required");
  }
  checkTimeout(operationTimeoutMs);
  checkTimeout(cleanupTimeoutMs);
  const lease = acquire(store);
  try {
    const { snapshot, reason } = snapshotBlobs(blobs);
    if (!snapshot) return result({
      ...(storageOnly ? { scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE } : {}),
      reason });
    const savedAtValid = parseOfflineMapTimestamp(savedAt, nowMs) !== null;
    // Fix the private snapshot of every verifier input, and
    // the storage-only digest texts derived from it, before
    // the first await: caller mutation while verification or
    // hashing is in flight cannot swap the verified plan,
    // ledger, resources, or session, nor rebind the meta
    // digests to records other than the verified snapshot.
    const { canonicalPlan, ledger, manifest, sessionSnapshot } =
      snapshotBundleInputs(plan, resources, entries, session);
    let planDigestText = null, entriesDigestText = null;
    if (storageOnly) {
      try {
        planDigestText = canonicalPlan
          ? JSON.stringify(canonicalPlan) : null;
        // Only primitive ledger fields are serialized, so no
        // caller toJSON/toString runs here; non-primitive
        // fields fail verification with their own reason code.
        entriesDigestText = ledger && ledger.every(entry =>
          typeof entry.kind === "string" &&
          typeof entry.id === "string" &&
          Number.isSafeInteger(entry.byteCount) &&
          typeof entry.sha256 === "string")
          ? storageOnlyEntriesDigestText(ledger) : null;
      } catch {
        // Non-JSON ledger field values fail verification with
        // their own reason code; no digest text is kept.
        planDigestText = entriesDigestText = null;
      }
    }
    const styleBlobs = snapshot.filter(
      blob => blob.kind === "style" && blob.id === "liberty");
    const sprite = storageOnly
      ? await verifyOfflineVectorDeviceFontStorageOnlySprite(
          canonicalPlan, manifest, ledger, sessionSnapshot, snapshot,
          styleBlobs.length === 1 ? styleBlobs[0].bytes : null)
      : await verifyOfflineVectorDeviceFontSprite(
          canonicalPlan, manifest, ledger, sessionSnapshot, snapshot,
          styleBlobs.length === 1 ? styleBlobs[0].bytes : null);
    const spriteOk = storageOnly
      ? sprite.storageOnlySpriteVerified : sprite.spriteVerified;
    const scopeFields = storageOnly
      ? { scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE } : {};
    if (!spriteOk) {
      return result({
        ...scopeFields,
        reason: sprite.reason ?? "sprite-not-verified",
        totalBytes: sprite.totalBytes,
      });
    }
    if (!savedAtValid) {
      return result({
        ...scopeFields,
        spriteVerified: !storageOnly,
        reason: "invalid-saved-at",
        totalBytes: sprite.totalBytes,
      });
    }
    let planDigest = null, entriesDigest = null;
    if (storageOnly) {
      // Hash only the digest texts fixed from the pre-await
      // snapshot; the caller's plan/entries are never re-read.
      planDigest = planDigestText ? await sha256Hex(planDigestText) : null;
      entriesDigest = entriesDigestText
        ? await sha256Hex(entriesDigestText) : null;
      if (!planDigest || !entriesDigest) {
        return result({ ...scopeFields, reason: "digest-unavailable",
          totalBytes: sprite.totalBytes });
      }
    }
    const methods = adapterMethods(store, ["writeResource", "commit", "discard"]);
    let meta, success;
    try {
      for (const record of snapshot) {
        const staged = new Uint8Array(record.bytes);
        await bounded("write",
          () => Reflect.apply(methods.writeResource, store,
            [record.kind, record.id, staged]), operationTimeoutMs, lease);
      }
      meta = Object.freeze(storageOnly ? {
        profileId: DEVICE_FONT_PROFILE_ID,
        scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE,
        savedAt,
        resourceCount: snapshot.length,
        totalBytes: sprite.totalBytes,
        planDigest,
        entriesDigest,
        iconReferenceCoverageVerified: false,
        renderingVerified: false,
      } : {
        profileId: DEVICE_FONT_PROFILE_ID,
        savedAt,
        resourceCount: snapshot.length,
        totalBytes: sprite.totalBytes,
      });
      success = result({
        saved: true,
        spriteVerified: !storageOnly,
        ...(storageOnly ? {
          scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE,
          storageOnlySaved: true,
        } : {}),
        savedAt,
        resourceCount: snapshot.length,
        totalBytes: sprite.totalBytes,
      });
    } catch (error) {
      await discardAfterSettled(
        () => Reflect.apply(methods.discard, store, []), cleanupTimeoutMs, lease);
      throw error;
    }
    try {
      await bounded("commit", () => Reflect.apply(methods.commit, store, [meta]),
        operationTimeoutMs, lease);
    } catch (error) {
      // Only the adapter's genuine onabort typed outcome is an
      // acknowledged rollback safe to retry; every other commit
      // failure stays conservative and fences the adapter identity.
      if (acknowledgeOfflineVectorDeviceFontCommitAbort(error, store))
        throw error;
      lease.fenced = true;
      throw new OfflineVectorOutcomeUnknownError("commit", error);
    }
    return success;
  } finally {
    release(store, lease);
  }
}

export function saveOfflineVectorDeviceFontBundle(options) {
  return saveDeviceFontBundle(options, false);
}

/**
 * Storage-only save (scope "storage-only-v1"). The explicit
 * scope is required; without it nothing is staged or
 * committed. Success sets storageOnlySaved only --
 * spriteVerified, inventoryVerified, icon-reference
 * coverage, and rendering stay unverified, and the bundle
 * belongs in the dedicated storage-only database.
 */
export async function saveOfflineVectorDeviceFontStorageOnlyBundle(options) {
  if (options?.scope !== OFFLINE_VECTOR_STORAGE_ONLY_SCOPE) {
    return result({ reason: "invalid-storage-scope" });
  }
  return saveDeviceFontBundle(options, true);
}
