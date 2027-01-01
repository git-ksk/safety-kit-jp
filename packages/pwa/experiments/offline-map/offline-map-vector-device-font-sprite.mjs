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
 *
 * The separate storage-only verifier (scope "storage-only-v1",
 * Issue #440 F5) shares the ledger/byte/index gates above but
 * classifies every image reference (icon-image plus the four
 * *-pattern paint properties) instead of requiring static
 * icon names only: static names, finite match/step branches,
 * and static patterns must exist in both indexes, while the
 * known dynamic shapes of the fixed upstream Liberty style
 * (match/get, to-string/get, concat with get, step over zoom)
 * are recorded as coverage-unverified. Unknown operators,
 * templates, URL/path-like names, and over-complex expressions
 * fail closed with finite counts only. Storage-only success
 * never sets spriteVerified, bundleVerified,
 * inventoryVerified, iconReferenceCoverageVerified, or
 * renderingVerified; it is not a rendering receipt.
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
    scope: null, storageOnlySpriteVerified: false,
    iconReferenceCoverageVerified: false,
    iconCount: null, iconReferenceCount: null,
    staticIconReferenceCount: null, dynamicIconReferenceCount: null,
    patternReferenceCount: null, staticImageNameCount: null,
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

export const OFFLINE_VECTOR_STORAGE_ONLY_SCOPE = "storage-only-v1";

// Finite image-reference grammar for the storage-only scope.
// Only the shapes the fixed upstream Liberty style uses are
// known: a static name, ["get", property], ["to-string",
// ["get", property]], ["concat", literal-or-get, ...],
// ["match", ["get", property], label, output, ..., fallback],
// and ["step", ["zoom"], output, stop, output, ...]. Outputs
// recurse through the same grammar, so a match/step whose
// outputs are all static is a finite enumeration whose every
// candidate must exist in both sprite indexes, while any
// get-derived output makes the reference dynamic and its
// coverage unverified. Everything else -- unknown operators,
// templates, URL/path-like names, wrong arity or types, and
// expressions past the depth/node/branch/name bounds -- is
// refused. Property values are never evaluated or guessed.
const IMAGE_LIMITS = Object.freeze({
  maxDepth: 5, maxNodes: 64, maxBranches: 32,
  maxConcatParts: 8, maxNameChars: 128, maxFragmentChars: 64,
  maxPropertyChars: 64, maxReferences: 512, maxStaticNames: 1024,
});
const PATTERN_KEYS = ["background-pattern", "fill-pattern",
  "line-pattern", "fill-extrusion-pattern"];

function validImageName(name) {
  return typeof name === "string" && name.length >= 1 &&
    name.length <= IMAGE_LIMITS.maxNameChars &&
    !/[{}/\\]/.test(name) &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(name) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(name);
}
function validFragment(value) {
  return typeof value === "string" &&
    value.length <= IMAGE_LIMITS.maxFragmentChars &&
    !/[{}/\\]/.test(value) &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value);
}
function validProperty(value) {
  return typeof value === "string" && value.length >= 1 &&
    value.length <= IMAGE_LIMITS.maxPropertyChars &&
    /^[A-Za-z0-9][A-Za-z0-9_:\-.]*$/.test(value);
}
function isGet(value) {
  return Array.isArray(value) && value.length === 2 &&
    value[0] === "get" && validProperty(value[1]);
}

// Classify one image value. Returns { kind, names } with kind
// "static" (every candidate enumerated in names), "dynamic"
// (known shape, names holds the static candidates that must
// still exist), or { error } with a finite reason code. The
// shared budget bounds total work per reference.
function classifyImageValue(value, depth, budget) {
  if (depth > IMAGE_LIMITS.maxDepth) {
    return { error: "image-reference-too-complex" };
  }
  if (++budget.nodes > IMAGE_LIMITS.maxNodes) {
    return { error: "image-reference-too-complex" };
  }
  if (typeof value === "string") {
    if (value === "") return { kind: "static", names: [] };
    return validImageName(value)
      ? { kind: "static", names: [value] }
      : { error: "invalid-image-reference" };
  }
  if (!Array.isArray(value) || value.length < 1 ||
      typeof value[0] !== "string") {
    return { error: "invalid-image-reference" };
  }
  const [operator, ...args] = value;
  if (operator === "get") {
    return isGet(value)
      ? { kind: "dynamic", names: [] }
      : { error: "invalid-image-reference" };
  }
  if (operator === "to-string") {
    return args.length === 1 && isGet(args[0])
      ? { kind: "dynamic", names: [] }
      : { error: "invalid-image-reference" };
  }
  if (operator === "concat") {
    if (args.length < 1 || args.length > IMAGE_LIMITS.maxConcatParts) {
      return { error: "invalid-image-reference" };
    }
    let dynamic = false;
    let literal = "";
    for (const part of args) {
      if (typeof part === "string") {
        if (!validFragment(part)) {
          return { error: "invalid-image-reference" };
        }
        literal += part;
      } else if (isGet(part) ||
          (Array.isArray(part) && part.length === 2 &&
            part[0] === "to-string" && isGet(part[1]))) {
        dynamic = true;
      } else {
        return { error: "invalid-image-reference" };
      }
      if (++budget.nodes > IMAGE_LIMITS.maxNodes) {
        return { error: "image-reference-too-complex" };
      }
    }
    if (dynamic) return { kind: "dynamic", names: [] };
    return validImageName(literal)
      ? { kind: "static", names: [literal] }
      : { error: "invalid-image-reference" };
  }
  if (operator === "match") {
    // ["match", input, label, output, ..., fallback]
    if (args.length < 4 || args.length % 2 !== 0 || !isGet(args[0])) {
      return { error: "invalid-image-reference" };
    }
    const labels = new Set();
    const outputs = [];
    for (let i = 1; i < args.length - 1; i += 2) {
      const label = args[i];
      const values = Array.isArray(label) ? label : [label];
      if (values.length < 1 || values.length > IMAGE_LIMITS.maxBranches) {
        return { error: "invalid-image-reference" };
      }
      for (const item of values) {
        if ((typeof item !== "string" && typeof item !== "number") ||
            (typeof item === "string" && !validFragment(item)) ||
            (typeof item === "number" && !Number.isFinite(item))) {
          return { error: "invalid-image-reference" };
        }
        const key = typeof item + ":" + item;
        if (labels.has(key)) return { error: "invalid-image-reference" };
        labels.add(key);
      }
      outputs.push(args[i + 1]);
    }
    outputs.push(args[args.length - 1]);
    return classifyOutputs(outputs, depth, budget);
  }
  if (operator === "step") {
    // ["step", ["zoom"], output, stop, output, ...]
    if (args.length < 2 || args.length % 2 !== 0 ||
        !Array.isArray(args[0]) || args[0].length !== 1 ||
        args[0][0] !== "zoom") {
      return { error: "invalid-image-reference" };
    }
    const outputs = [args[1]];
    let previous = -Infinity;
    for (let i = 2; i < args.length; i += 2) {
      const stop = args[i];
      if (typeof stop !== "number" || !Number.isFinite(stop) ||
          stop <= previous) {
        return { error: "invalid-image-reference" };
      }
      previous = stop;
      outputs.push(args[i + 1]);
    }
    return classifyOutputs(outputs, depth, budget);
  }
  return { error: "unknown-image-expression" };
}

function classifyOutputs(outputs, depth, budget) {
  if (outputs.length > IMAGE_LIMITS.maxBranches) {
    return { error: "image-reference-too-complex" };
  }
  budget.branches += outputs.length;
  if (budget.branches > IMAGE_LIMITS.maxBranches) {
    return { error: "image-reference-too-complex" };
  }
  let dynamic = false;
  const names = [];
  for (const output of outputs) {
    const classified = classifyImageValue(output, depth + 1, budget);
    if (classified.error) return classified;
    if (classified.kind === "dynamic") dynamic = true;
    names.push(...classified.names);
  }
  return { kind: dynamic ? "dynamic" : "static", names };
}

/**
 * Classify every image reference in a prepared style for the
 * storage-only scope: layout icon-image plus the four paint
 * *-pattern properties. Returns finite counts and the static
 * candidate names that must exist in both sprite indexes, or
 * a finite reason code. Names are returned only to the
 * caller verifying index coverage; diagnostics elsewhere are
 * counts and reason codes, never style text.
 */
export function classifyOfflineVectorStorageOnlyImageReferences(style) {
  const failure = reason => Object.freeze({
    classified: false, reason, staticNames: Object.freeze([]),
    iconReferenceCount: null, staticIconReferenceCount: null,
    dynamicIconReferenceCount: null, patternReferenceCount: null,
    staticImageNameCount: null, unhandledIconReferenceCount: null,
  });
  try {
    if (!isPlainObject(style) || !Array.isArray(style.layers) ||
        style.layers.length > 512) {
      return failure("invalid-image-reference");
    }
    const staticNames = new Set();
    let iconCount = 0, staticIcons = 0, dynamicIcons = 0;
    let patternCount = 0, references = 0;
    for (const layer of style.layers) {
      if (!isPlainObject(layer)) return failure("invalid-image-reference");
      const values = [];
      const layout = isPlainObject(layer.layout) ? layer.layout : null;
      if (layout && Object.hasOwn(layout, "icon-image")) {
        values.push({ value: layout["icon-image"], pattern: false });
      }
      const paint = isPlainObject(layer.paint) ? layer.paint : null;
      if (paint) {
        for (const key of PATTERN_KEYS) {
          if (Object.hasOwn(paint, key)) {
            values.push({ value: paint[key], pattern: true });
          }
        }
      }
      for (const { value, pattern } of values) {
        if (value === "") continue; // style-spec default: no image
        if (++references > IMAGE_LIMITS.maxReferences) {
          return failure("image-reference-too-complex");
        }
        const classified = classifyImageValue(
          value, 0, { nodes: 0, branches: 0 });
        if (classified.error) return failure(classified.error);
        for (const name of classified.names) {
          staticNames.add(name);
          if (staticNames.size > IMAGE_LIMITS.maxStaticNames) {
            return failure("image-reference-too-complex");
          }
        }
        if (pattern) patternCount += 1;
        else {
          iconCount += 1;
          if (classified.kind === "dynamic") dynamicIcons += 1;
          else staticIcons += 1;
        }
      }
    }
    return Object.freeze({
      classified: true, reason: null,
      staticNames: Object.freeze([...staticNames]),
      iconReferenceCount: iconCount,
      staticIconReferenceCount: staticIcons,
      dynamicIconReferenceCount: dynamicIcons,
      patternReferenceCount: patternCount,
      staticImageNameCount: staticNames.size,
      unhandledIconReferenceCount: 0,
    });
  } catch {
    return failure("invalid-image-reference");
  }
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
async function verifyDeviceFontSprite(
  plan, resources, entries, session, blobs, styleBytes, storageOnly) {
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
    if (storageOnly) {
      const classified = classifyOfflineVectorStorageOnlyImageReferences(
        prepared.localizedStyle);
      const referenceFields = { ...fields,
        scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE,
        iconReferenceCount: classified.iconReferenceCount,
        staticIconReferenceCount: classified.staticIconReferenceCount,
        dynamicIconReferenceCount: classified.dynamicIconReferenceCount,
        patternReferenceCount: classified.patternReferenceCount,
        staticImageNameCount: classified.staticImageNameCount,
        unhandledIconReferenceCount:
          classified.unhandledIconReferenceCount };
      if (!classified.classified) {
        return result({ ...base, ...referenceFields,
          unhandledIconReferenceCount: 1, reason: classified.reason });
      }
      const missing = classified.staticNames.filter(
        name => !one.names.has(name) || !two.names.has(name));
      if (missing.length > 0) {
        return result({ ...base, ...referenceFields,
          missingIconCount: missing.length,
          reason: "missing-sprite-icon" });
      }
      // Storage-only success is deliberately not spriteVerified:
      // dynamic references are classified, not coverage-verified,
      // and nothing here is a rendering receipt.
      return result({ ...base, ...referenceFields, missingIconCount: 0,
        storageOnlySpriteVerified: true });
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

export function verifyOfflineVectorDeviceFontSprite(
  plan, resources, entries, session, blobs, styleBytes) {
  return verifyDeviceFontSprite(
    plan, resources, entries, session, blobs, styleBytes, false);
}

/**
 * Storage-only sprite gate (scope "storage-only-v1"): the same
 * ledger/byte/index verification, with image references
 * classified instead of required static. Success sets only
 * storageOnlySpriteVerified; spriteVerified, bundleVerified,
 * inventoryVerified, iconReferenceCoverageVerified, and
 * renderingVerified stay false.
 */
export async function verifyOfflineVectorDeviceFontStorageOnlySprite(
  plan, resources, entries, session, blobs, styleBytes) {
  const verified = await verifyDeviceFontSprite(
    plan, resources, entries, session, blobs, styleBytes, true);
  return verified.scope === OFFLINE_VECTOR_STORAGE_ONLY_SCOPE
    ? verified
    : Object.freeze({ ...verified,
        scope: OFFLINE_VECTOR_STORAGE_ONLY_SCOPE });
}
