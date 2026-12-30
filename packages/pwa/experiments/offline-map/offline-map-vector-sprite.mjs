/**
 * Offline vector-map sprite index (ROADMAP 2026-12-28,
 * OpenFreeMap design, slices 15-16). Not shipped in the PWA
 * build; no fetch, storage, URL generation, or rendering here.
 *
 * Success means only this: the slice-12 style verification
 * passes, the sprite resource the style points at is the
 * index entry in the ledger (slice 32: up to three sheet
 * companions "<index>.png" / "<index>@2x.json" /
 * "<index>@2x.png" may accompany it, digest-verified by
 * the byte gate but not decoded here; any other extra
 * sprite entry fails closed), and the very bytes the
 * byte gate digest-verified parse as a bounded sprite index:
 * at least one named icon, every icon a plain record with
 * positive integer width/height and non-negative integer x/y
 * inside bounded synthetic sheet extents, a required pixelRatio of 1 or 2,
 * an optional boolean sdf flag, no other keys, and no two
 * icon rectangles overlapping (touching edges are fine), so
 * an HTML error page or a corrupt index whose digest happens
 * to match the ledger cannot verify as a usable sprite.
 * Only compact ECMAScript JSON.stringify output is accepted in this
 * finite synthetic subset, excluding duplicate names and alternative
 * encodings. This is not validation of general provider sprite JSON.
 * Slice 16 adds: every static icon-image name a style layer
 * requests must exist in that index, and a template or
 * expression icon-image (whose names cannot be enumerated
 * here) fails closed as unhandled rather than verifying.
 * This does not prove the sprite image itself exists or
 * decodes, that tiles or glyphs decode, or that anything renders
 * offline; inventoryVerified and renderingVerified therefore
 * remain false. Real acquisition, persistent-storage
 * acceptance, and publication each need their own approval.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorStyle } from "./offline-map-vector-style.mjs";

export const OFFLINE_VECTOR_SPRITE_LIMITS = Object.freeze({
  maxSpriteIndexBytes: 1_000_000,
  maxIcons: 1024,
  maxIconNameChars: 128,
  maxIconEdge: 4096,
  maxSheetEdge: 16384,
});

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const BLOB_KEYS = ["kind", "id", "bytes"];
const ICON_KEYS = new Set(["width", "height", "x", "y", "pixelRatio", "sdf"]);
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false,
    styleVerified: false, spriteVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, spriteId: null, spriteCompanionCount: null,
    iconCount: null,
    iconReferenceCount: null, missingIconCount: null,
    unhandledIconReferenceCount: null,
    sheetWidth: null, sheetHeight: null, totalBytes: null,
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

// One bounded plain snapshot before any await. The single
// sprite blob is copied here and that private copy is both
// what the byte gate digest-verifies and what the index
// parser reads, so caller mutation after the call starts
// cannot swap the parsed bytes for unverified ones.
function snapshotInputs(entries, blobs) {
  const ledger = snapshotList(entries, ENTRY_KEYS);
  const resources = snapshotList(blobs, BLOB_KEYS);
  if (!ledger || ledger.some(entry => !entry)) {
    return { reason: "invalid-entries" };
  }
  if (!resources || resources.some(blob => !blob)) {
    return { reason: "invalid-blobs" };
  }
  const spriteEntries = ledger.filter(entry => entry.kind === "sprite");
  const spriteBlobs = resources.filter(blob => blob.kind === "sprite");
  // One index entry, optionally with its sheet companions.
  // The index is the entry every other sprite id extends by
  // exactly one known suffix; ambiguity fails closed.
  const suffixes = [".png", "@2x.json", "@2x.png"];
  const indexCandidates = spriteEntries.filter(candidate =>
    typeof candidate.id === "string" &&
    spriteEntries.every(entry => entry === candidate ||
      (typeof entry.id === "string" &&
        suffixes.some(suffix =>
          entry.id === `${candidate.id}${suffix}`))));
  if (spriteEntries.length < 1 || spriteEntries.length > 4 ||
      spriteEntries.length !== spriteBlobs.length ||
      indexCandidates.length !== 1) {
    return { reason: "invalid-sprite-count" };
  }
  const entry = indexCandidates[0];
  const blob = spriteBlobs.find(item => item.id === entry.id);
  if (!blob) return { reason: "invalid-sprite-count" };
  if (typeof entry.id !== "string" || blob.id !== entry.id) {
    return { reason: "invalid-sprite-blob" };
  }
  try {
    if (typedArrayName.call(blob.bytes) !== "Uint8Array") {
      return { reason: "invalid-sprite-blob" };
    }
    arrayBufferLength.call(typedArrayBuffer.call(blob.bytes));
    const byteLength = typedArrayLength.call(blob.bytes);
    if (byteLength < 1 || byteLength !== entry.byteCount) {
      return { reason: "byte-mismatch" };
    }
    if (byteLength > OFFLINE_VECTOR_SPRITE_LIMITS.maxSpriteIndexBytes) {
      return { reason: "sprite-too-large" };
    }
    const spriteBytes = new Uint8Array(byteLength);
    typedArraySet.call(spriteBytes, blob.bytes);
    blob.bytes = spriteBytes;
    return { ledger, resources, spriteBytes, spriteId: entry.id,
      spriteCompanionCount: spriteEntries.length - 1 };
  } catch {
    return { reason: "invalid-sprite-blob" };
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validIcon(icon) {
  if (!isPlainObject(icon)) return false;
  const keys = Object.keys(icon);
  if (keys.some(key => !ICON_KEYS.has(key))) return false;
  const { width, height, x, y, pixelRatio, sdf } = icon;
  const edge = OFFLINE_VECTOR_SPRITE_LIMITS.maxIconEdge;
  const sheet = OFFLINE_VECTOR_SPRITE_LIMITS.maxSheetEdge;
  return Number.isSafeInteger(width) && width >= 1 && width <= edge &&
    Number.isSafeInteger(height) && height >= 1 && height <= edge &&
    Number.isSafeInteger(x) && x >= 0 && x + width <= sheet &&
    Number.isSafeInteger(y) && y >= 0 && y + height <= sheet &&
    (pixelRatio === 1 || pixelRatio === 2) &&
    (sdf === undefined || typeof sdf === "boolean");
}

/**
 * Verify the sprite index against a ledger whose style
 * references verify. Fail-closed: an unverified style, a
 * sprite the style does not point at, an unparsable or
 * unbounded index, a malformed icon record, or overlapping
 * icon rectangles keep spriteVerified false with a finite
 * reason code. inventoryVerified and renderingVerified
 * remain false.
 */
export async function verifyOfflineVectorSprite(plan, entries, session, blobs) {
  try {
    const snapshot = snapshotInputs(entries, blobs);
    if (snapshot.reason) return result({ reason: snapshot.reason });
    const style = await verifyOfflineVectorStyle(
      plan, snapshot.ledger, session, snapshot.resources);
    const base = {
      ledgerVerified: style.ledgerVerified,
      bytesVerified: style.bytesVerified,
      styleVerified: style.styleVerified,
      totalBytes: style.totalBytes,
    };
    if (!style.styleVerified) {
      return result({ ...base, reason: style.reason ?? "style-not-verified" });
    }
    if (style.spriteId !== snapshot.spriteId) {
      return result({ ...base, reason: "unresolved-reference" });
    }
    // Do not expose caller-provided ids until style binding is verified.
    base.spriteId = style.spriteId;
    base.spriteCompanionCount = snapshot.spriteCompanionCount;
    let index;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(snapshot.spriteBytes);
      index = JSON.parse(text);
      // JSON.parse alone silently collapses duplicate root/member names.
      // Accept only our finite, compact JSON.stringify fixture subset;
      // duplicate/escaped aliases and non-canonical encodings fail closed.
      if (JSON.stringify(index) !== text) {
        return result({ ...base, reason: "invalid-sprite-json" });
      }
    } catch {
      return result({ ...base, reason: "invalid-sprite-json" });
    }
    if (!isPlainObject(index)) {
      return result({ ...base, reason: "invalid-sprite-index" });
    }
    const names = Object.keys(index);
    if (names.length < 1 ||
        names.length > OFFLINE_VECTOR_SPRITE_LIMITS.maxIcons) {
      return result({ ...base, iconCount: names.length,
        reason: "invalid-sprite-index" });
    }
    const icons = [];
    let sheetWidth = 0, sheetHeight = 0;
    for (const name of names) {
      if (name.length < 1 ||
          name.length > OFFLINE_VECTOR_SPRITE_LIMITS.maxIconNameChars ||
          /[\u0000-\u001f\u007f-\u009f]/.test(name) ||
          !validIcon(index[name])) {
        return result({ ...base, iconCount: names.length,
          reason: "invalid-sprite-icon" });
      }
      const icon = index[name];
      icons.push(icon);
      sheetWidth = Math.max(sheetWidth, icon.x + icon.width);
      sheetHeight = Math.max(sheetHeight, icon.y + icon.height);
    }
    for (let i = 0; i < icons.length; i += 1) {
      for (let j = i + 1; j < icons.length; j += 1) {
        const a = icons[i], b = icons[j];
        if (a.x < b.x + b.width && b.x < a.x + a.width &&
            a.y < b.y + b.height && b.y < a.y + a.height) {
          return result({ ...base, iconCount: names.length,
            sheetWidth, sheetHeight, reason: "sprite-icon-overlap" });
        }
      }
    }
    const references = style.iconReferences ?? [];
    const unhandled = style.unhandledIconReferenceCount ?? 0;
    const referenceFields = {
      iconCount: names.length, sheetWidth, sheetHeight,
      iconReferenceCount: references.length,
      unhandledIconReferenceCount: unhandled,
    };
    if (unhandled > 0) {
      return result({ ...base, ...referenceFields,
        reason: "unhandled-icon-reference" });
    }
    const missing = references.filter(name => !Object.hasOwn(index, name));
    if (missing.length > 0) {
      return result({ ...base, ...referenceFields,
        missingIconCount: missing.length,
        reason: "missing-sprite-icon" });
    }
    return result({ ...base, ...referenceFields, missingIconCount: 0,
      spriteVerified: true });
  } catch {
    return result({ reason: "invalid-sprite" });
  }
}
