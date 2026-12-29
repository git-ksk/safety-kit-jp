/**
 * Offline vector-map style references (ROADMAP 2026-12-28,
 * OpenFreeMap design, slice 12). Not shipped in the PWA build;
 * no fetch, storage, URL generation, or rendering here.
 *
 * Success means only this: the slice-11 byte verification passes
 * for the whole synthetic ledger, the single style resource
 * parses as a bounded version-8 style document, and every
 * reference a renderer would fetch resolves inside the ledger
 * instead of the network: each vector source names exactly the
 * planned tile template "{z}/{x}/{y}" (no TileJSON url), the
 * sprite value equals a local synthetic sprite ledger id, and
 * the glyphs template "<prefix>{fontstack}/{range}" uses a local
 * synthetic glyph prefix backed by at least one glyph ledger
 * entry for the exact fontstack of a Japanese label layer.
 * At least one symbol layer must label from exactly "{name:ja}"
 * or ["get", "name:ja"] with a declared text-font, so a style
 * that silently drops Japanese labels does not verify. Every
 * vector source must also carry the same exact canonical
 * plain-text attribution. Including OpenFreeMap along with
 * OpenMapTiles and OpenStreetMap is this synthetic pilot's
 * stricter policy, not a claim that all three are legally
 * required. This checks text only, not attribution links,
 * actual display or license compliance. This does not prove
 * that tiles decode, that glyphs cover every
 * Japanese codepoint, that icon names layers request exist in
 * the sprite (slice 16 checks that against the index), that
 * anything renders offline, or that
 * resources were fetched or stored; inventoryVerified and
 * renderingVerified therefore remain false. Real acquisition,
 * persistent-storage acceptance, and publication each need
 * their own approval.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { verifyOfflineVectorBytes } from "./offline-map-vector-bytes.mjs";

export const OFFLINE_VECTOR_STYLE_LIMITS = Object.freeze({
  maxStyleBytes: 2_000_000,
  maxSources: 32,
  maxLayers: 512,
  maxAttributionChars: 512,
});

// The synthetic pilot chooses one exact line; OpenFreeMap credit
// is optional in the provider's official attribution guidance.
// OpenMapTiles/OpenStreetMap attribution and links in the actual
// display are separate acceptance gates.
const CANONICAL_ATTRIBUTION =
  "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors";

const ENTRY_KEYS = ["kind", "id", "byteCount", "sha256"];
const BLOB_KEYS = ["kind", "id", "bytes"];
const LAYER_TYPES = new Set([
  "background", "fill", "line", "symbol", "raster", "circle",
  "fill-extrusion", "heatmap", "hillshade", "sky",
]);
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function result(fields) {
  return Object.freeze({
    ledgerVerified: false, bytesVerified: false, styleVerified: false,
    attributionVerified: false, attribution: null,
    inventoryVerified: false, renderingVerified: false,
    reason: null, sourceCount: null, layerCount: null,
    symbolLayerCount: null, japaneseLabelLayerCount: null,
    glyphPrefix: null, japaneseFontstacks: null, spriteId: null,
    unhandledJapaneseLabelLayerCount: null,
    iconReferences: null, unhandledIconReferenceCount: null,
    totalBytes: null,
    ...fields,
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExternalReference(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) &&
          !/^(tile|style|sprite|glyph):/.test(trimmed)) ||
    /^[\/\\]/.test(trimmed);
}

// Only these finite synthetic namespaces are supported. A relative
// or absolute web path is not a local ledger identifier.
const localSpriteId = /^sprite:[A-Za-z0-9][A-Za-z0-9._-]*$/;
const localGlyphPrefix = /^glyph:[A-Za-z0-9][A-Za-z0-9._-]*\/$/;

// Take one bounded plain metadata snapshot. Both the byte gate
// and style interpretation consume these exact records, never
// re-enumerating caller-owned objects (including descriptor traps).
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

function snapshotInputs(entries, blobs) {
  const ledger = snapshotList(entries, ENTRY_KEYS);
  const resources = snapshotList(blobs, BLOB_KEYS);
  if (!ledger || ledger.some(entry => !entry)) {
    return { reason: "invalid-entries" };
  }
  if (!resources || resources.some(blob => !blob)) {
    return { reason: "invalid-blobs" };
  }
  const styleEntries = ledger.filter(entry => entry.kind === "style");
  const styleBlobs = resources.filter(blob => blob.kind === "style");
  // Reject extra/missing/mismatched styles before allocating a copy.
  if (styleEntries.length !== 1 || styleBlobs.length !== 1) {
    return { reason: "invalid-style-count" };
  }
  const entry = styleEntries[0];
  const blob = styleBlobs[0];
  if (typeof entry.id !== "string" || entry.id.length < 1 ||
      entry.id.length > 128 || /[\u0000-\u001f\u007f]/.test(entry.id) ||
      blob.id !== entry.id) {
    return { reason: "invalid-style-blob" };
  }
  try {
    if (typedArrayName.call(blob.bytes) !== "Uint8Array") {
      return { reason: "invalid-style-blob" };
    }
    arrayBufferLength.call(typedArrayBuffer.call(blob.bytes));
    const byteLength = typedArrayLength.call(blob.bytes);
    if (byteLength < 1 || byteLength !== entry.byteCount) {
      return { reason: "byte-mismatch" };
    }
    if (byteLength > OFFLINE_VECTOR_STYLE_LIMITS.maxStyleBytes) {
      return { reason: "style-too-large" };
    }
    const styleBytes = new Uint8Array(byteLength);
    typedArraySet.call(styleBytes, blob.bytes);
    // The only style bytes reachable by the existing byte gate
    // are this private copy; the parser reads that very copy.
    // The byte gate itself synchronously copies other resources
    // within the existing aggregate ledger byte cap.
    blob.bytes = styleBytes;
    return { ledger, resources, styleBytes };
  } catch {
    return { reason: "invalid-style-blob" };
  }
}

// Missing/non-text or ordinary ASCII-space-only credit is missing.
// Every other present line must match exactly, without trimming,
// normalization, markup parsing, or a list of forbidden characters.
function attributionProblem(value) {
  if (typeof value === "string" &&
      value.length > OFFLINE_VECTOR_STYLE_LIMITS.maxAttributionChars) {
    return "invalid-attribution";
  }
  if (typeof value !== "string" || !/[^ ]/.test(value)) {
    return "missing-attribution";
  }
  return value === CANONICAL_ATTRIBUTION ? null : "invalid-attribution";
}

function textFieldUsesJapaneseName(value) {
  return value === "{name:ja}" ||
    (Array.isArray(value) && value.length === 2 &&
      value[0] === "get" && value[1] === "name:ja");
}

/**
 * Verify style references against a ledger whose bytes verify.
 * Fail-closed: an unverified ledger or byte set, an unparsable
 * or unbounded style, any fetch-bearing reference that is
 * external or unresolved inside the ledger, missing or
 * malformed provider attribution, or the absence of a
 * Japanese symbol label keeps styleVerified false with a finite
 * reason code. inventoryVerified and renderingVerified remain
 * false.
 */
export async function verifyOfflineVectorStyle(plan, entries, session, blobs) {
  try {
    const snapshot = snapshotInputs(entries, blobs);
    if (snapshot.reason) return result({ reason: snapshot.reason });
    const bytes = await verifyOfflineVectorBytes(
      plan, snapshot.ledger, session, snapshot.resources);
    const base = {
      ledgerVerified: bytes.ledgerVerified,
      bytesVerified: bytes.bytesVerified,
      totalBytes: bytes.totalBytes,
    };
    if (!bytes.bytesVerified) {
      return result({ ...base, reason: bytes.reason ?? "bytes-not-verified" });
    }
    let style;
    try {
      const text = new TextDecoder("utf-8", { fatal: true })
        .decode(snapshot.styleBytes);
      style = JSON.parse(text);
    } catch {
      return result({ ...base, reason: "invalid-style-json" });
    }
    if (!isPlainObject(style) || style.version !== 8 ||
        !isPlainObject(style.sources) ||
        !Array.isArray(style.layers)) {
      return result({ ...base, reason: "invalid-style" });
    }
    const sourceNames = Object.keys(style.sources);
    if (sourceNames.length < 1 ||
        sourceNames.length > OFFLINE_VECTOR_STYLE_LIMITS.maxSources ||
        style.layers.length < 1 ||
        style.layers.length > OFFLINE_VECTOR_STYLE_LIMITS.maxLayers) {
      return result({ ...base, reason: "invalid-style" });
    }
    for (const name of sourceNames) {
      const source = style.sources[name];
      if (!isPlainObject(source) || source.type !== "vector") {
        return result({ ...base, reason: "invalid-style-source",
          sourceCount: sourceNames.length });
      }
      if (Object.hasOwn(source, "url")) {
        return result({ ...base,
          reason: isExternalReference(source.url)
            ? "external-reference" : "unresolved-reference",
          sourceCount: sourceNames.length });
      }
      if (!Array.isArray(source.tiles) || source.tiles.length !== 1 ||
          source.tiles[0] !== "{z}/{x}/{y}") {
        const tiles = Array.isArray(source.tiles) ? source.tiles : [];
        return result({ ...base,
          reason: tiles.some(isExternalReference)
            ? "external-reference" : "unresolved-reference",
          sourceCount: sourceNames.length });
      }
      const problem = attributionProblem(source.attribution);
      if (problem) {
        return result({ ...base, reason: problem,
          sourceCount: sourceNames.length });
      }
    }
    if (isExternalReference(style.sprite)) {
      return result({ ...base, reason: "external-reference",
        sourceCount: sourceNames.length });
    }
    if (typeof style.sprite !== "string" || !localSpriteId.test(style.sprite) ||
        !snapshot.ledger.some(entry =>
          entry.kind === "sprite" && entry.id === style.sprite)) {
      return result({ ...base,
        reason: "unresolved-reference",
        sourceCount: sourceNames.length });
    }
    const glyphs = style.glyphs;
    const glyphSuffix = "{fontstack}/{range}";
    if (typeof glyphs !== "string" || !glyphs.endsWith(glyphSuffix) ||
        !glyphs.slice(0, -glyphSuffix.length).endsWith("/")) {
      return result({ ...base,
        reason: isExternalReference(glyphs)
          ? "external-reference" : "unresolved-reference",
        sourceCount: sourceNames.length });
    }
    const glyphPrefix = glyphs.slice(0, -glyphSuffix.length);
    if (isExternalReference(glyphPrefix)) {
      return result({ ...base, reason: "external-reference",
        sourceCount: sourceNames.length });
    }
    if (!localGlyphPrefix.test(glyphPrefix)) {
      return result({ ...base, reason: "unresolved-reference",
        sourceCount: sourceNames.length });
    }
    const layerIds = new Set();
    let symbolLayerCount = 0;
    let japaneseLabelLayerCount = 0;
    let unhandledJapaneseLabelLayerCount = 0;
    const japaneseFontstacks = new Set();
    const iconReferences = new Set();
    let unhandledIconReferenceCount = 0;
    for (const layer of style.layers) {
      if (!isPlainObject(layer) || typeof layer.id !== "string" ||
          layer.id.length < 1 || layerIds.has(layer.id) ||
          !LAYER_TYPES.has(layer.type)) {
        return result({ ...base, reason: "invalid-style-layer",
          sourceCount: sourceNames.length, layerCount: style.layers.length });
      }
      layerIds.add(layer.id);
      if (Object.hasOwn(layer, "layout") && !isPlainObject(layer.layout)) {
        // A malformed present layout cannot establish that no icon was requested.
        unhandledIconReferenceCount += 1;
      } else if (isPlainObject(layer.layout) &&
          Object.hasOwn(layer.layout, "icon-image")) {
        const icon = layer.layout["icon-image"];
        // The empty string is the style-spec default meaning
        // "no icon", so it is not a reference. Only a static
        // literal name can be resolved against a sprite index
        // here; templates and expressions stay unhandled so a
        // later gate fails closed instead of guessing names.
        if (icon === "") {
          // no icon requested
        } else if (typeof icon === "string" && icon.length <= 128 &&
            !/[{}\u0000-\u001f\u007f-\u009f]/.test(icon)) {
          iconReferences.add(icon);
        } else {
          unhandledIconReferenceCount += 1;
        }
      }
      if (layer.type !== "background" &&
          (typeof layer.source !== "string" ||
           !Object.hasOwn(style.sources, layer.source))) {
        return result({ ...base, reason: "unresolved-reference",
          sourceCount: sourceNames.length, layerCount: style.layers.length });
      }
      if (layer.type === "symbol") {
        symbolLayerCount += 1;
        const layout = isPlainObject(layer.layout) ? layer.layout : {};
        const fonts = layout["text-font"];
        const fontsValid = Array.isArray(fonts) && fonts.length >= 1 &&
          fonts.length <= 4 &&
          fonts.every(font => typeof font === "string" && font.length >= 1 &&
            !/[,/\u0000-\u001f\u007f]/.test(font));
        if (textFieldUsesJapaneseName(layout["text-field"])) {
          // This experiment supports explicit static font names only.
          // An expression-shaped initial atom (e.g. "get", "var",
          // "concat") is ambiguous with a string-array expression;
          // conservatively leave such a declaration unhandled.
          if (!fontsValid || /^[a-z0-9_!<>=+*/%?-]+$/.test(fonts[0])) {
            unhandledJapaneseLabelLayerCount += 1;
          } else {
            japaneseLabelLayerCount += 1;
            japaneseFontstacks.add(fonts.join(","));
          }
        }
      }
    }
    const counts = {
      sourceCount: sourceNames.length,
      layerCount: style.layers.length,
      symbolLayerCount,
      japaneseLabelLayerCount,
      unhandledJapaneseLabelLayerCount,
      glyphPrefix,
      spriteId: style.sprite,
      japaneseFontstacks: Object.freeze([...japaneseFontstacks].sort()),
      iconReferences: Object.freeze([...iconReferences].sort()),
      unhandledIconReferenceCount,
    };
    if (japaneseLabelLayerCount < 1) {
      return result({ ...base, ...counts, reason: "missing-japanese-label" });
    }
    const glyphBacked = snapshot.ledger.some(entry => {
      const { kind, id } = entry;
      if (kind !== "glyph" || !id.startsWith(glyphPrefix)) return false;
      const rest = id.slice(glyphPrefix.length);
      const match = /^([^/]+)\/(\d+)-(\d+)$/.exec(rest);
      return match !== null && japaneseFontstacks.has(match[1]) &&
        Number(match[2]) <= Number(match[3]);
    });
    if (!glyphBacked) {
      return result({ ...base, ...counts, reason: "unresolved-reference" });
    }
    return result({ ...base, ...counts, styleVerified: true,
      attributionVerified: true, attribution: CANONICAL_ATTRIBUTION });
  } catch {
    return result({ reason: "invalid-style" });
  }
}
