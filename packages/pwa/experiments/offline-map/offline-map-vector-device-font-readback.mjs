/**
 * Device-font offline vector-map save readback (ROADMAP
 * 2026-12-31, device-font-6.23.1-v1 fifth stage). Not shipped
 * in the PWA build; no fetch, URL generation, or rendering
 * here, and no real storage: reads go through an INJECTED
 * trusted fake/test adapter only, whose readSaved is an own
 * callable data property.
 *
 * Success ("readbackVerified": true, and inventoryVerified in
 * the same synthetic-adapter sense as the glyph profile's
 * slice 21) means only this: one read returned a meta record
 * naming this exact profile, a canonical-UTC saved-at that is
 * not in the future, and a resource count and total bytes
 * matching the read-back bytes; those very bytes pass the
 * device-font sprite gate (ledger against the built manifest,
 * every byte length and SHA-256 recomputed, sprite indexes
 * parsed from the stored bytes, the prepared style candidate
 * derived from the stored style bytes, zero glyph resources).
 * A bundle saved under another profile, a flipped byte, a
 * missing or extra resource, or a meta mismatch never reports
 * verified readback. A read failure propagates the original
 * error (it is not an empty store); a read timeout fences the
 * adapter identity across both vector profiles. This proves
 * nothing about durable real
 * storage, tile decoding, or offline rendering with device
 * fonts; glyphsVerified, bundleVerified, and
 * renderingVerified remain false. The storage-only read-back
 * (scope "storage-only-v1", Issue #440 F5) is separate: it
 * requires the explicit scope and a storage-only meta,
 * re-verifies the stored bytes through the storage-only
 * sprite gate, and recomputes the plan/ledger digests from
 * the expected plan and ledger. It sets only
 * storageOnlyReadbackVerified/storageOnlyInventoryVerified,
 * never registers a verified snapshot for rendering, and a
 * strict bundle fails it (and vice versa). Real acquisition,
 * persistent-storage acceptance, real rendering, and
 * publication each need their own approval.
 */
import { parseOfflineMapTimestamp } from "./offline-map-meta.mjs";
import { readPlainRecord, rederiveOfflineMapPlan }
  from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS }
  from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorDeviceFontSprite,
  verifyOfflineVectorDeviceFontStorageOnlySprite,
  OFFLINE_VECTOR_STORAGE_ONLY_SCOPE }
  from "./offline-map-vector-device-font-sprite.mjs";
import { storageOnlyEntriesDigestText }
  from "./offline-map-vector-device-font-save.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";
import {
  acquireOfflineVectorAdapter as acquire,
  releaseOfflineVectorAdapter as release,
} from "./offline-map-vector-adapter-lease.mjs";

export const OFFLINE_VECTOR_DEVICE_FONT_READBACK_LIMITS = Object.freeze({
  defaultOperationTimeoutMs: 5000,
  maxTimeoutMs: 30000,
});
const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const SESSION_KEYS = ["tileFetchStarts", "maxConcurrency", "receivedBytes"];
const META_KEYS = ["profileId", "savedAt", "resourceCount", "totalBytes"];
const STORAGE_ONLY_META_KEYS = ["profileId", "scope", "savedAt",
  "resourceCount", "totalBytes", "planDigest", "entriesDigest",
  "iconReferenceCoverageVerified", "renderingVerified"];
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

// Verified snapshots keyed by the exact result object that
// proved them, so a downstream offline consumer uses the same
// private copies that passed verification instead of re-reading
// the store (where the bundle could have changed in between).
// Taking is one-shot; an untaken snapshot is released with its
// result. This is an in-process receipt, not storage authority.
const verifiedSnapshots = new WeakMap();
export function takeOfflineVectorDeviceFontVerifiedSnapshot(result) {
  if (!result || typeof result !== "object") return null;
  const snapshot = verifiedSnapshots.get(result) ?? null;
  verifiedSnapshots.delete(result);
  return snapshot;
}

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false,
    spriteVerified: false, readbackVerified: false,
    profileId: DEVICE_FONT_PROFILE_ID,
    glyphsVerified: false, bundleVerified: false,
    inventoryVerified: false, renderingVerified: false,
    scope: null, storageOnlyReadbackVerified: false,
    storageOnlyInventoryVerified: false,
    iconReferenceCoverageVerified: false,
    reason: null, savedAt: null, resourceCount: null,
    totalBytes: null, iconCount: null,
    ...fields,
  });
}

function checkTimeout(value) {
  if (!Number.isInteger(value) || value < 1 ||
      value > OFFLINE_VECTOR_DEVICE_FONT_READBACK_LIMITS.maxTimeoutMs) {
    throw new RangeError("timeout outside 1..maxTimeoutMs");
  }
}

async function boundedRead(operation, ms, lease) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          lease.fenced = true;
          const error = new Error(
            "read timed out; adapter fenced, outcome may be unknown");
          error.name = "OfflineVectorAdapterTimeout";
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Bounded plain snapshot of a caller list, taken before the
// read await so mutation during the read cannot move the
// expectation the read-back bytes are checked against.
function snapshotRecords(value, keys) {
  if (!Array.isArray(value)) return null;
  const count = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(value).length !== count + 1) return null;
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    snapshot.push(d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, keys) : null);
  }
  return snapshot;
}

// Private copy of the stored record, taken synchronously when
// the read resolves: meta scalars plus one bounded copy of
// every resource byte view, so later adapter-side mutation of
// the returned views cannot change what is verified.
function snapshotStored(stored, storageOnly = false) {
  try {
    if (stored === null) return { empty: true };
    const record = readPlainRecord(stored, ["meta", "blobs"]);
    if (!record) return { reason: "invalid-stored-bundle" };
    const meta = readPlainRecord(record.meta,
      storageOnly ? STORAGE_ONLY_META_KEYS : META_KEYS);
    if (!meta) return { reason: "invalid-stored-bundle" };
    const blobs = record.blobs;
    if (!Array.isArray(blobs)) return { reason: "invalid-stored-bundle" };
    const count = Object.getOwnPropertyDescriptor(blobs, "length")?.value;
    if (!Number.isSafeInteger(count) || count < 0 ||
        count > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(blobs).length !== count + 1) {
      return { reason: "invalid-stored-bundle" };
    }
    const snapshot = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const d = Object.getOwnPropertyDescriptor(blobs, String(i));
      const blob = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, ["kind", "id", "bytes"]) : null;
      if (!blob || typeof blob.kind !== "string" ||
          typeof blob.id !== "string" ||
          typedArrayName.call(blob.bytes) !== "Uint8Array") {
        return { reason: "invalid-stored-bundle" };
      }
      // SharedArrayBuffer-backed views fail here.
      arrayBufferLength.call(typedArrayBuffer.call(blob.bytes));
      const size = typedArrayLength.call(blob.bytes);
      if (size > OFFLINE_VECTOR_LIMITS.maxTotalBytes - total) {
        return { reason: "bundle-too-large" };
      }
      const copy = new Uint8Array(size);
      typedArraySet.call(copy, blob.bytes);
      if (typedArrayLength.call(copy) !== size ||
          typedArrayLength.call(blob.bytes) !== size) {
        return { reason: "invalid-stored-bundle" };
      }
      total += size;
      snapshot.push({ kind: blob.kind, id: blob.id, bytes: copy });
    }
    return { meta, snapshot };
  } catch {
    return { reason: "invalid-stored-bundle" };
  }
}

/**
 * Read back through the injected adapter and verify the stored
 * device-font inventory. Fail-closed: an absent bundle, a
 * foreign profile id, a flipped byte, a glyph resource, a
 * missing requested icon, or a meta mismatch keeps
 * readbackVerified false with a finite reason code. The
 * expected plan, ledger, and session are captured before the
 * read; the stored bytes are snapshotted before verification.
 */
async function verifyStoredBundle(options, storageOnly) {
  const {
    plan: planValue, resources, entries, session: sessionValue,
    nowMs, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_DEVICE_FONT_READBACK_LIMITS.defaultOperationTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("read adapter required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    let plan;
    try {
      plan = rederiveOfflineMapPlan(planValue);
    } catch {
      return result({ reason: "invalid-plan" });
    }
    const ledger = snapshotRecords(entries, ENTRY_KEYS);
    if (!ledger || ledger.some(entry => !entry)) {
      return result({ reason: "invalid-entries" });
    }
    const session = readPlainRecord(sessionValue, SESSION_KEYS);
    if (!session) return result({ reason: "invalid-session" });
    const descriptor = Object.getOwnPropertyDescriptor(store, "readSaved");
    if (!descriptor || !Object.hasOwn(descriptor, "value") ||
        typeof descriptor.value !== "function") {
      throw new TypeError("adapter must have callable data properties");
    }
    const stored = await boundedRead(
      () => Reflect.apply(descriptor.value, store, []),
      operationTimeoutMs, lease);
    const { empty, meta, snapshot, reason } =
      snapshotStored(stored, storageOnly);
    if (empty) return result({ reason: "no-saved-bundle" });
    if (!snapshot) return result({ reason });
    // The prepared style candidate must come from the stored
    // style bytes themselves, not from a caller-supplied style.
    const styleBlobs = snapshot.filter(
      blob => blob.kind === "style" && blob.id === "liberty");
    const sprite = storageOnly
      ? await verifyOfflineVectorDeviceFontStorageOnlySprite(
          plan, resources, ledger, session, snapshot,
          styleBlobs.length === 1 ? styleBlobs[0].bytes : null)
      : await verifyOfflineVectorDeviceFontSprite(
          plan, resources, ledger, session, snapshot,
          styleBlobs.length === 1 ? styleBlobs[0].bytes : null);
    const base = {
      ledgerVerified: sprite.ledgerVerified,
      bytesVerified: sprite.bytesVerified,
      spriteVerified: sprite.spriteVerified,
      totalBytes: sprite.totalBytes,
      iconCount: sprite.iconCount,
      ...(storageOnly
        ? { scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE } : {}),
    };
    const spriteOk = storageOnly
      ? sprite.storageOnlySpriteVerified : sprite.spriteVerified;
    if (!spriteOk) {
      return result({ ...base, reason: sprite.reason ?? "sprite-not-verified" });
    }
    let metaMatches =
      meta.profileId === DEVICE_FONT_PROFILE_ID &&
      parseOfflineMapTimestamp(meta.savedAt, nowMs) !== null &&
      meta.resourceCount === snapshot.length &&
      meta.totalBytes === sprite.totalBytes;
    if (storageOnly && metaMatches) {
      // Recompute the plan/ledger digests from the expected
      // plan and ledger snapshot; meta self-declaration alone
      // never verifies. The stored bytes themselves were just
      // re-hashed against that ledger by the sprite gate.
      const subtle = globalThis.crypto?.subtle;
      const digestOf = async text => {
        if (!subtle || typeof subtle.digest !== "function") return null;
        const digest = await subtle.digest(
          "SHA-256", new TextEncoder().encode(text));
        return [...new Uint8Array(digest)]
          .map(byte => byte.toString(16).padStart(2, "0")).join("");
      };
      const planDigest = await digestOf(JSON.stringify(plan));
      const entriesDigest = await digestOf(
        storageOnlyEntriesDigestText(ledger));
      metaMatches =
        meta.scope === OFFLINE_VECTOR_STORAGE_ONLY_SCOPE &&
        meta.iconReferenceCoverageVerified === false &&
        meta.renderingVerified === false &&
        planDigest !== null && meta.planDigest === planDigest &&
        entriesDigest !== null && meta.entriesDigest === entriesDigest;
    }
    if (!metaMatches) {
      return result({ ...base, reason: "stored-meta-mismatch" });
    }
    if (storageOnly) {
      // No verified snapshot is registered: a storage-only
      // bundle can never become a rendering receipt.
      return result({
        ...base,
        storageOnlyReadbackVerified: true,
        storageOnlyInventoryVerified: true,
        savedAt: meta.savedAt,
        resourceCount: snapshot.length,
      });
    }
    const verified = result({
      ...base,
      readbackVerified: true,
      inventoryVerified: true,
      savedAt: meta.savedAt,
      resourceCount: snapshot.length,
    });
    verifiedSnapshots.set(verified, Object.freeze({
      plan, blobs: Object.freeze(snapshot),
      savedAt: meta.savedAt, totalBytes: sprite.totalBytes,
    }));
    return verified;
  } finally {
    release(store, lease);
  }
}

export function verifyOfflineVectorDeviceFontStoredBundle(options) {
  return verifyStoredBundle(options, false);
}

/**
 * Storage-only read-back (scope "storage-only-v1"). The
 * explicit scope is required; without it the store is not
 * read. Success sets only the storage-only flags.
 */
export async function verifyOfflineVectorDeviceFontStorageOnlyStoredBundle(
  options) {
  if (options?.scope !== OFFLINE_VECTOR_STORAGE_ONLY_SCOPE) {
    return result({ reason: "invalid-storage-scope" });
  }
  return verifyStoredBundle(options, true);
}
