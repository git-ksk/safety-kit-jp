/**
 * Offline vector-map bundle gate (ROADMAP 2026-12-28,
 * OpenFreeMap design, slice 17). Not shipped in the PWA
 * build; no fetch, storage, URL generation, or rendering
 * here.
 *
 * Success means only this: one private snapshot of the
 * canonical plan, session counters, ledger entries and resource
 * bytes, taken synchronously
 * before any await and bounded by the adopted 50,000,000
 * byte cap, passes BOTH the slice-13 Japanese glyph
 * coverage gate and the slice-15/16 sprite index/icon gate
 * (each of which re-verifies the ledger, the byte digests,
 * and the style references on that same snapshot). A caller
 * therefore cannot assemble a "complete" verdict from gates
 * run at different times over mutated inputs, and a bundle
 * whose glyphs cover Japanese but whose sprite icons are
 * missing (or vice versa) never verifies. This does not
 * prove tiles or glyphs decode, that anything was stored
 * durably, or that a map renders offline;
 * inventoryVerified and renderingVerified therefore remain
 * false. Real acquisition, persistent-storage acceptance,
 * and publication each need their own approval.
 */
import { rederiveOfflineMapPlan, readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorGlyphs } from "./offline-map-vector-glyphs.mjs";
import { verifyOfflineVectorSprite } from "./offline-map-vector-sprite.mjs";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const BLOB_KEYS = ["kind", "id", "bytes"];
const SESSION_KEYS = ["tileFetchStarts", "maxConcurrency", "receivedBytes"];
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

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false,
    styleVerified: false, glyphsVerified: false,
    spriteVerified: false, bundleVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, fontstackCount: null,
    requiredBlockCount: null, coveredBlockCount: null,
    missingBlockCount: null, iconCount: null,
    iconReferenceCount: null, missingIconCount: null,
    totalBytes: null,
    ...fields,
  });
}

function snapshotList(value, keys) {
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

// One bounded private snapshot before any await. Actual byte
// lengths are summed first so an over-cap bundle is rejected
// before anything is copied; the copies are then the only
// bytes either gate can see, so caller mutation after the
// call starts cannot change the verdict.
function snapshotInputs(entries, blobs) {
  const ledger = snapshotList(entries, ENTRY_KEYS);
  const resources = snapshotList(blobs, BLOB_KEYS);
  if (!ledger || ledger.some(entry => !entry)) {
    return { reason: "invalid-entries" };
  }
  if (!resources || resources.some(blob => !blob)) {
    return { reason: "invalid-blobs" };
  }
  try {
    let total = 0;
    for (const blob of resources) {
      if (typedArrayName.call(blob.bytes) !== "Uint8Array") {
        return { reason: "invalid-blob" };
      }
      // SharedArrayBuffer-backed views fail here: their bytes
      // could change under the gates after snapshotting.
      arrayBufferLength.call(typedArrayBuffer.call(blob.bytes));
      total += typedArrayLength.call(blob.bytes);
      if (total > OFFLINE_VECTOR_LIMITS.maxTotalBytes) {
        return { reason: "bundle-too-large" };
      }
    }
    for (const blob of resources) {
      const copy = new Uint8Array(typedArrayLength.call(blob.bytes));
      typedArraySet.call(copy, blob.bytes);
      blob.bytes = copy;
    }
    return { ledger, resources };
  } catch {
    return { reason: "invalid-blob" };
  }
}

/**
 * Verify the whole synthetic vector bundle on one snapshot.
 * Fail-closed: either gate failing keeps bundleVerified
 * false with that gate's finite reason code, while the
 * other gate's outcome is still reported so a partial pass
 * is visible as partial. inventoryVerified and
 * renderingVerified remain false.
 */
export async function verifyOfflineVectorBundle(plan, entries, session, blobs) {
  try {
    const snapshot = snapshotInputs(entries, blobs);
    if (snapshot.reason) return result({ reason: snapshot.reason });
    // The canonical plan is already deeply frozen; retain its
    // private copy rather than re-reading the caller after a gate.
    // An invalid initial plan remains invalid for both gates.
    let savedPlan = null;
    try {
      savedPlan = rederiveOfflineMapPlan(plan);
    } catch {
      // Let the existing gates report their finite failure reasons.
    }
    let savedSession = null;
    if (savedPlan) {
      try {
        savedSession = readPlainRecord(session, SESSION_KEYS);
      } catch {
        return result({ reason: "invalid-entries" });
      }
      if (savedSession) Object.freeze(savedSession);
    }
    const glyphs = await verifyOfflineVectorGlyphs(
      savedPlan, snapshot.ledger, savedSession, snapshot.resources);
    const sprite = await verifyOfflineVectorSprite(
      savedPlan, snapshot.ledger, savedSession, snapshot.resources);
    const base = {
      ledgerVerified: glyphs.ledgerVerified && sprite.ledgerVerified,
      bytesVerified: glyphs.bytesVerified && sprite.bytesVerified,
      styleVerified: glyphs.styleVerified && sprite.styleVerified,
      glyphsVerified: glyphs.glyphsVerified,
      spriteVerified: sprite.spriteVerified,
      fontstackCount: glyphs.fontstackCount,
      requiredBlockCount: glyphs.requiredBlockCount,
      coveredBlockCount: glyphs.coveredBlockCount,
      missingBlockCount: glyphs.missingBlockCount,
      iconCount: sprite.iconCount,
      iconReferenceCount: sprite.iconReferenceCount,
      missingIconCount: sprite.missingIconCount,
      totalBytes: glyphs.totalBytes ?? sprite.totalBytes,
    };
    if (!glyphs.glyphsVerified) {
      return result({ ...base, reason: glyphs.reason ?? "glyphs-not-verified" });
    }
    if (!sprite.spriteVerified) {
      return result({ ...base, reason: sprite.reason ?? "sprite-not-verified" });
    }
    return result({ ...base, bundleVerified: true });
  } catch {
    return result({ reason: "invalid-bundle" });
  }
}
