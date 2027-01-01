/**
 * Device-font offline vector-map sprite index (ROADMAP
 * 2026-12-31, device-font-6.23.1-v1 fourth stage). Not shipped
 * in the PWA build; no fetch, storage, URL generation, or
 * rendering here.
 *
 * Success means only this: the device-font byte gate verifies
 * (ledger against the built manifest, supplied bytes covering
 * style + four sprite resources + every planned tile + zero
 * glyphs, digests recomputed), the provider style bytes given
 * here are exactly the style bytes the ledger digest binds, so
 * the prepared device-font style candidate is derived from the
 * verified style, and both sprite indexes (ofm.json at pixel
 * ratio 1, ofm@2x.json at pixel ratio 2) parse from the very
 * bytes supplied as bounded indexes naming the same icons,
 * with valid non-overlapping rectangles, covering every static
 * icon-image name the prepared style requests. A template or
 * expression icon-image fails closed as unhandled. Indexes are
 * parsed as ordinary JSON (whitespace, key order, and equivalent
 * string escapes are accepted) with duplicate object keys --
 * including escaped aliases, at the root and inside each icon --
 * rejected by the shared duplicate-aware parser; the raw bytes
 * stay the ledger-bound bytes and are never normalized for
 * digest purposes. A parse/structure failure reports only the
 * finite classification spriteFailureIndex ("ofm.json" or
 * "ofm@2x.json") and spriteFailureKind ("syntax", "duplicate",
 * or "structure"), never index text. The PNG
 * companions are digest-verified by the byte gate but not
 * decoded here. This does not prove any icon renders, that
 * tiles decode, or that Japanese labels render offline with
 * device fonts; glyphsVerified, bundleVerified,
 * inventoryVerified, and renderingVerified remain false. Real
 * acquisition, persistent-storage acceptance, real rendering,
 * and publication each need their own approval.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { OFFLINE_VECTOR_SPRITE_LIMITS }
  from "./offline-map-vector-sprite.mjs";
import { verifyOfflineVectorDeviceFontBytes }
  from "./offline-map-vector-device-font-bytes.mjs";
import { DEVICE_FONT_PROFILE_ID, prepareOfflineVectorDeviceFontProfile }
  from "./offline-map-vector-device-font-profile.mjs";
import { parseOfflineVectorFixtureJsonDetailed }
  from "./offline-map-vector-localize.mjs";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const BLOB_KEYS = ["kind", "id", "bytes"];
const ICON_KEYS = new Set(["width", "height", "x", "y", "pixelRatio", "sdf"]);
const INDEXES = Object.freeze([
  Object.freeze({ id: "ofm.json", pixelRatio: 1 }),
  Object.freeze({ id: "ofm@2x.json", pixelRatio: 2 }),
]);
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false, spriteVerified: false,
    profileId: DEVICE_FONT_PROFILE_ID,
    glyphsVerified: false, bundleVerified: false,
    inventoryVerified: false, renderingVerified: false,
    reason: null, spriteFailureIndex: null, spriteFailureKind: null,
    iconCount: null, iconReferenceCount: null,
    missingIconCount: null, unhandledIconReferenceCount: null,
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

// Bounded private copy of a supplied byte view, or null when it
// is not an ordinary Uint8Array. Oversize is reported, not
// copied, so an unbounded blob cannot force a huge allocation.
function copyBytes(value, maxBytes) {
  try {
    if (typedArrayName.call(value) !== "Uint8Array") return null;
    arrayBufferLength.call(typedArrayBuffer.call(value));
    const byteLength = typedArrayLength.call(value);
    if (byteLength > maxBytes) return { tooLarge: true, byteLength };
    const bytes = new Uint8Array(byteLength);
    typedArraySet.call(bytes, value);
    if (typedArrayLength.call(value) !== byteLength) return null;
    return { bytes, byteLength };
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validIcon(icon, pixelRatio) {
  if (!isPlainObject(icon)) return false;
  if (Object.keys(icon).some(key => !ICON_KEYS.has(key))) return false;
  const { width, height, x, y, sdf } = icon;
  const edge = OFFLINE_VECTOR_SPRITE_LIMITS.maxIconEdge;
  const sheet = OFFLINE_VECTOR_SPRITE_LIMITS.maxSheetEdge;
  return Number.isSafeInteger(width) && width >= 1 && width <= edge &&
    Number.isSafeInteger(height) && height >= 1 && height <= edge &&
    Number.isSafeInteger(x) && x >= 0 && x + width <= sheet &&
    Number.isSafeInteger(y) && y >= 0 && y + height <= sheet &&
    icon.pixelRatio === pixelRatio &&
    (sdf === undefined || typeof sdf === "boolean");
}

// Parse one index copy. Returns { names, sheetWidth, sheetHeight }
// or { reason } with a finite code.
function parseIndex(bytes, pixelRatio) {
  // A leading BOM is not JSON whitespace; the shared parser's
  // decoder would strip it, so refuse it here as syntax, as the
  // previous canonical gate did. Everything else is ordinary
  // JSON grammar: pretty printing, trailing newline, key order,
  // equivalent escapes, and non-canonical number spellings of
  // the same values are accepted, while duplicate root/member
  // keys (escaped aliases included) and malformed UTF-8/JSON
  // fail closed with a finite syntax/duplicate classification.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { reason: "invalid-sprite-json", spriteFailureKind: "syntax" };
  }
  const parsed = parseOfflineVectorFixtureJsonDetailed(bytes);
  if (parsed.error) {
    return { reason: "invalid-sprite-json",
      spriteFailureKind: parsed.error };
  }
  const index = parsed.value;
  if (!isPlainObject(index)) {
    return { reason: "invalid-sprite-index", spriteFailureKind: "structure" };
  }
  const names = Object.keys(index);
  if (names.length < 1 ||
      names.length > OFFLINE_VECTOR_SPRITE_LIMITS.maxIcons) {
    return { reason: "invalid-sprite-index", spriteFailureKind: "structure",
      iconCount: names.length };
  }
  const icons = [];
  let sheetWidth = 0, sheetHeight = 0;
  for (const name of names) {
    if (name.length < 1 ||
        name.length > OFFLINE_VECTOR_SPRITE_LIMITS.maxIconNameChars ||
        /[\u0000-\u001f\u007f-\u009f]/.test(name) ||
        !validIcon(index[name], pixelRatio)) {
      return { reason: "invalid-sprite-icon", spriteFailureKind: "structure",
        iconCount: names.length };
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
        return { reason: "sprite-icon-overlap", spriteFailureKind: "structure",
          iconCount: names.length, sheetWidth, sheetHeight };
      }
    }
  }
  return { names: new Set(names), iconCount: names.length,
    sheetWidth, sheetHeight };
}

function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify the device-font sprite indexes against a byte-verified
 * ledger and the prepared style candidate. Fail-closed: an
 * unverified byte gate, style bytes that are not the ledger's
 * style, an unparsable or unbounded index, mismatched 1x/2x icon
 * sets, a malformed or overlapping icon, an unhandled icon
 * reference, or a requested icon missing from the index keep
 * spriteVerified false with a finite reason code. Entries,
 * index bytes, and style bytes are snapshotted synchronously
 * before the first await, so later caller mutation cannot swap
 * the parsed bytes for unverified ones.
 */
export async function verifyOfflineVectorDeviceFontSprite(
  plan, resources, entries, session, blobs, styleBytes) {
  try {
    const ledger = snapshotList(entries, ENTRY_KEYS);
    const supplied = snapshotList(blobs, BLOB_KEYS);
    if (!ledger || ledger.some(entry => !entry)) {
      return result({ reason: "invalid-entries" });
    }
    if (!supplied || supplied.some(blob => !blob)) {
      return result({ reason: "invalid-blobs" });
    }
    // Bind verification and parsing to the same two snapshots.
    const indexCopies = [];
    for (const { id } of INDEXES) {
      const matches = supplied.filter(
        blob => blob.kind === "sprite" && blob.id === id);
      if (matches.length !== 1) {
        // Keep the byte gate's existing missing/duplicate handling.
        indexCopies.push(null);
        continue;
      }
      const copy = copyBytes(matches[0].bytes,
        OFFLINE_VECTOR_SPRITE_LIMITS.maxSpriteIndexBytes);
      if (!copy) return result({ reason: "invalid-sprite-blob" });
      if (copy.tooLarge) return result({ reason: "sprite-too-large" });
      // The blob record is private; never replace the caller's view.
      matches[0].bytes = copy.bytes;
      indexCopies.push(copy.bytes);
    }
    const styleCopy = copyBytes(styleBytes, 2_000_000);
    const prepared = styleCopy?.bytes
      ? prepareOfflineVectorDeviceFontProfile(styleCopy.bytes)
      : null;

    const bytes = await verifyOfflineVectorDeviceFontBytes(
      plan, resources, ledger, session, supplied);
    const base = { ledgerVerified: bytes.ledgerVerified,
      bytesVerified: bytes.bytesVerified, totalBytes: bytes.totalBytes };
    if (!bytes.bytesVerified) {
      return result({ ...base, reason: bytes.reason ?? "bytes-not-verified" });
    }
    if (!prepared) {
      return result({ ...base,
        reason: styleCopy?.tooLarge ? "style-too-large" : "invalid-style-bytes" });
    }
    if (!prepared.prepared) {
      return result({ ...base, reason: prepared.reason ?? "invalid-style" });
    }
    // The prepared candidate must come from the verified style
    // bytes, not from a different style supplied alongside.
    const styleEntry = ledger.find(
      entry => entry.kind === "style" && entry.id === "liberty");
    const subtle = globalThis.crypto?.subtle;
    if (!styleEntry || !subtle || typeof subtle.digest !== "function") {
      return result({ ...base, reason: "digest-unavailable" });
    }
    const styleDigest = hex(await subtle.digest("SHA-256", styleCopy.bytes));
    if (styleCopy.byteLength !== styleEntry.byteCount ||
        styleDigest !== styleEntry.sha256) {
      return result({ ...base, reason: "style-mismatch" });
    }
    const parsed = [];
    for (let i = 0; i < INDEXES.length; i += 1) {
      const indexBytes = indexCopies[i];
      if (!indexBytes) return result({ ...base, reason: "invalid-sprite-blob" });
      const index = parseIndex(indexBytes, INDEXES[i].pixelRatio);
      if (index.reason) {
        return result({ ...base, reason: index.reason,
          spriteFailureIndex: INDEXES[i].id,
          spriteFailureKind: index.spriteFailureKind ?? "structure",
          iconCount: index.iconCount ?? null,
          sheetWidth: index.sheetWidth ?? null,
          sheetHeight: index.sheetHeight ?? null });
      }
      parsed.push(index);
    }
    const [one, two] = parsed;
    const fields = { iconCount: one.iconCount,
      sheetWidth: one.sheetWidth, sheetHeight: one.sheetHeight };
    if (one.names.size !== two.names.size ||
        [...one.names].some(name => !two.names.has(name))) {
      return result({ ...base, ...fields, reason: "sprite-index-mismatch",
        spriteFailureKind: "structure" });
    }
    const references = new Set();
    let unhandled = 0;
    for (const layer of prepared.localizedStyle.layers) {
      const layout = isPlainObject(layer?.layout) ? layer.layout : null;
      if (!layout || !Object.hasOwn(layout, "icon-image")) continue;
      const icon = layout["icon-image"];
      // The empty string is the style-spec default: no icon.
      if (icon === "") continue;
      if (typeof icon === "string" && icon.length <= 128 &&
          !/[{}\u0000-\u001f\u007f-\u009f]/.test(icon)) {
        references.add(icon);
      } else {
        unhandled += 1;
      }
    }
    const referenceFields = { ...fields,
      iconReferenceCount: references.size,
      unhandledIconReferenceCount: unhandled };
    if (unhandled > 0) {
      return result({ ...base, ...referenceFields,
        reason: "unhandled-icon-reference" });
    }
    const missing = [...references].filter(name => !one.names.has(name));
    if (missing.length > 0) {
      return result({ ...base, ...referenceFields,
        missingIconCount: missing.length, reason: "missing-sprite-icon" });
    }
    return result({ ...base, ...referenceFields, missingIconCount: 0,
      spriteVerified: true });
  } catch {
    return result({ reason: "invalid-sprite" });
  }
}
