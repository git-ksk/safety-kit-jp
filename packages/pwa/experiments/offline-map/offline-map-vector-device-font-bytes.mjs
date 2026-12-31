/**
 * Device-font offline vector-map resource bytes (ROADMAP
 * 2026-12-31, device-font-6.23.1-v1 third stage). Not shipped
 * in the PWA build; no fetch, storage, URL generation, or
 * rendering here.
 *
 * Success means only this: the device-font ledger verifies
 * against the built device-font manifest for the canonical
 * plan and the adopted caps, and the actual bytes supplied in
 * memory cover every ledger entry (one style, four sprite
 * resources, every planned tile once, and zero glyph
 * resources) exactly once, with each byte length equal to the
 * declared count and each SHA-256 recomputed from the supplied
 * bytes equal to the ledger digest. It does not prove that any
 * resource decodes, that the sprite or style is valid, that
 * Japanese labels render offline with device fonts, or that
 * anything was fetched or stored durably; glyphsVerified,
 * bundleVerified, inventoryVerified, and renderingVerified
 * therefore remain false. Real acquisition, persistent-storage
 * acceptance, real rendering, and publication each need their
 * own approval.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorDeviceFontLedger }
  from "./offline-map-vector-device-font-ledger.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const BLOB_KEYS = ["kind", "id", "bytes"];
const KINDS = new Set(["tile", "style", "sprite", "glyph"]);
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false,
    profileId: DEVICE_FONT_PROFILE_ID,
    glyphsVerified: false, bundleVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, entryCount: null, blobCount: null,
    missingCount: null, extraCount: null, duplicateCount: null,
    mismatchCount: null, totalBytes: null,
    ...fields,
  });
}

// Bounded plain snapshot of the untrusted ledger, so the ledger
// gate and the byte expectations below read the same values even
// if the caller mutates its array after verification starts.
function snapshotEntries(entries) {
  if (!Array.isArray(entries)) return null;
  const count = Object.getOwnPropertyDescriptor(entries, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(entries).length !== count + 1) return null;
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(entries, String(i));
    snapshot.push(d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, ENTRY_KEYS) : null);
  }
  return snapshot;
}

function blobByteLength(bytes) {
  try {
    if (typedArrayName.call(bytes) !== "Uint8Array") return null;
    // Require an ordinary ArrayBuffer, not shared memory that can
    // mutate during the synchronous copy. These getters ignore
    // instance properties, so a forged length cannot pass.
    arrayBufferLength.call(typedArrayBuffer.call(bytes));
    return typedArrayLength.call(bytes);
  } catch {
    return null;
  }
}

function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify supplied resource bytes against a device-font ledger
 * that itself verifies. Fail-closed: an unverified ledger,
 * malformed, missing, extra (including any glyph blob), or
 * duplicated blobs, a byte-length mismatch, or any recomputed
 * digest differing from the ledger keeps bytesVerified false
 * with a finite reason code. Entries and bytes are copied
 * synchronously before the first await, so later caller
 * mutation cannot change the outcome.
 */
export async function verifyOfflineVectorDeviceFontBytes(
  plan, resources, entries, session, blobs) {
  try {
    const snapshot = snapshotEntries(entries);
    const ledger = verifyOfflineVectorDeviceFontLedger(
      plan, resources, snapshot ?? entries, session);
    if (!ledger.ledgerVerified) {
      return result({ reason: ledger.reason ?? "invalid-entries",
        entryCount: ledger.entryCount, totalBytes: ledger.totalBytes });
    }
    const base = { ledgerVerified: true, entryCount: ledger.entryCount,
      totalBytes: ledger.totalBytes };
    const expected = new Map(
      snapshot.map(entry => [`${entry.kind}:${entry.id}`, entry]));
    if (!Array.isArray(blobs)) {
      return result({ ...base, reason: "invalid-blobs" });
    }
    // Bound the untrusted blob list before enumerating or touching it.
    const blobCount = Object.getOwnPropertyDescriptor(blobs, "length")?.value;
    if (!Number.isSafeInteger(blobCount) || blobCount < 0 ||
        blobCount > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(blobs).length !== blobCount + 1) {
      return result({ ...base, reason: "invalid-blobs" });
    }
    const seen = new Set();
    const copies = [];
    let extraCount = 0, duplicateCount = 0, copiedBytes = 0;
    for (let i = 0; i < blobCount; i += 1) {
      const d = Object.getOwnPropertyDescriptor(blobs, String(i));
      const blob = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, BLOB_KEYS) : null;
      const byteLength = blob ? blobByteLength(blob.bytes) : null;
      if (!blob || !KINDS.has(blob.kind) ||
          typeof blob.id !== "string" || blob.id.length < 1 ||
          blob.id.length > 128 || /[\u0000-\u001f\u007f]/.test(blob.id) ||
          byteLength === null) {
        return result({ ...base, reason: "invalid-blob", blobCount });
      }
      const key = `${blob.kind}:${blob.id}`;
      const claim = expected.get(key);
      // A glyph blob is never expected in this profile; it is
      // counted as extra so the wrong profile cannot pass.
      if (!claim) { extraCount += 1; continue; }
      if (seen.has(key)) { duplicateCount += 1; continue; }
      seen.add(key);
      // The verified ledger total is already capped at
      // 50,000,000 bytes, so copying only length-matching
      // expected blobs stays inside that bound.
      if (byteLength !== claim.byteCount ||
          byteLength > ledger.totalBytes - copiedBytes) {
        return result({ ...base, reason: "byte-mismatch", blobCount });
      }
      const bytes = new Uint8Array(byteLength);
      typedArraySet.call(bytes, blob.bytes);
      if (typedArrayLength.call(bytes) !== claim.byteCount) {
        return result({ ...base, reason: "byte-mismatch", blobCount });
      }
      copiedBytes += byteLength;
      copies.push({ sha256: claim.sha256, bytes });
    }
    const counts = { blobCount, missingCount: expected.size - seen.size,
      extraCount, duplicateCount };
    if (counts.missingCount > 0 || extraCount > 0 || duplicateCount > 0) {
      return result({ ...base, reason: "bytes-incomplete", ...counts });
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      return result({ ...base, reason: "digest-unavailable", ...counts });
    }
    let mismatchCount = 0;
    for (const copy of copies) {
      const digest = hex(await subtle.digest("SHA-256", copy.bytes));
      if (digest !== copy.sha256) mismatchCount += 1;
    }
    if (mismatchCount > 0) {
      return result({ ...base, reason: "digest-mismatch",
        mismatchCount, ...counts });
    }
    return result({ ...base, bytesVerified: true, mismatchCount: 0, ...counts });
  } catch {
    return result({ reason: "invalid-blobs" });
  }
}
