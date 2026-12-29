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
 * sprite value equals a sprite ledger id, and the glyphs
 * template "<prefix>{fontstack}/{range}" is backed by at least
 * one glyph ledger entry under that prefix whose fontstack is
 * declared by a symbol layer. At least one symbol layer must
 * label from "name:ja" with a declared text-font, so a style
 * that silently drops Japanese labels does not verify. This
 * does not prove that tiles decode, that glyphs cover every
 * Japanese codepoint, that anything renders offline, or that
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
});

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
    inventoryVerified: false, renderingVerified: false,
    reason: null, sourceCount: null, layerCount: null,
    symbolLayerCount: null, japaneseLabelLayerCount: null,
    totalBytes: null,
    ...fields,
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExternalReference(value) {
  return typeof value === "string" &&
    (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^(tile|style|sprite|glyph):/.test(value) ||
     value.startsWith("//"));
}

// Bounded synchronous snapshot of ledger ids and the style bytes,
// taken before the first await so later caller mutation cannot
// change which references are checked. Malformed shapes snapshot
// as null and are left for the byte gate to reject.
function snapshotInputs(entries, blobs) {
  const ids = { style: [], sprite: [], glyph: [] };
  if (Array.isArray(entries)) {
    const count = Object.getOwnPropertyDescriptor(entries, "length")?.value;
    if (Number.isSafeInteger(count) && count >= 0 &&
        count <= OFFLINE_VECTOR_LIMITS.maxEntries &&
        Reflect.ownKeys(entries).length === count + 1) {
      for (let i = 0; i < count; i += 1) {
        const d = Object.getOwnPropertyDescriptor(entries, String(i));
        const entry = d && d.enumerable && Object.hasOwn(d, "value")
          ? readPlainRecord(d.value, ENTRY_KEYS) : null;
        if (entry && Object.hasOwn(ids, entry.kind) &&
            typeof entry.id === "string") {
          ids[entry.kind].push(entry.id);
        }
      }
    }
  }
  let styleBytes = null;
  if (Array.isArray(blobs)) {
    const count = Object.getOwnPropertyDescriptor(blobs, "length")?.value;
    if (Number.isSafeInteger(count) && count >= 0 &&
        count <= OFFLINE_VECTOR_LIMITS.maxEntries &&
        Reflect.ownKeys(blobs).length === count + 1) {
      for (let i = 0; i < count; i += 1) {
        const d = Object.getOwnPropertyDescriptor(blobs, String(i));
        const blob = d && d.enumerable && Object.hasOwn(d, "value")
          ? readPlainRecord(d.value, BLOB_KEYS) : null;
        if (!blob || blob.kind !== "style") continue;
        try {
          if (typedArrayName.call(blob.bytes) !== "Uint8Array") continue;
          arrayBufferLength.call(typedArrayBuffer.call(blob.bytes));
          const byteLength = typedArrayLength.call(blob.bytes);
          if (byteLength < 1 ||
              byteLength > OFFLINE_VECTOR_STYLE_LIMITS.maxStyleBytes) {
            return { ids, styleBytes: null, styleTooLarge: true };
          }
          const copy = new Uint8Array(byteLength);
          typedArraySet.call(copy, blob.bytes);
          styleBytes = copy;
        } catch {
          styleBytes = null;
        }
      }
    }
  }
  return { ids, styleBytes, styleTooLarge: false };
}

function textFieldUsesJapaneseName(value, depth) {
  if (depth > 8) return false;
  if (typeof value === "string") return value.includes("name:ja");
  if (Array.isArray(value)) {
    return value.some(item => textFieldUsesJapaneseName(item, depth + 1));
  }
  return false;
}

/**
 * Verify style references against a ledger whose bytes verify.
 * Fail-closed: an unverified ledger or byte set, an unparsable
 * or unbounded style, any fetch-bearing reference that is
 * external or unresolved inside the ledger, or the absence of a
 * Japanese symbol label keeps styleVerified false with a finite
 * reason code. inventoryVerified and renderingVerified remain
 * false.
 */
export async function verifyOfflineVectorStyle(plan, entries, session, blobs) {
  try {
    const snapshot = snapshotInputs(entries, blobs);
    const bytes = await verifyOfflineVectorBytes(plan, entries, session, blobs);
    const base = {
      ledgerVerified: bytes.ledgerVerified,
      bytesVerified: bytes.bytesVerified,
      totalBytes: bytes.totalBytes,
    };
    if (!bytes.bytesVerified) {
      return result({ ...base, reason: bytes.reason ?? "bytes-not-verified" });
    }
    if (snapshot.ids.style.length !== 1) {
      return result({ ...base, reason: "invalid-style-count" });
    }
    if (snapshot.styleTooLarge) {
      return result({ ...base, reason: "style-too-large" });
    }
    if (!snapshot.styleBytes) {
      return result({ ...base, reason: "invalid-style-blob" });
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
    }
    if (typeof style.sprite !== "string" ||
        !snapshot.ids.sprite.includes(style.sprite)) {
      return result({ ...base,
        reason: isExternalReference(style.sprite)
          ? "external-reference" : "unresolved-reference",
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
    const layerIds = new Set();
    let symbolLayerCount = 0;
    let japaneseLabelLayerCount = 0;
    const declaredFonts = new Set();
    for (const layer of style.layers) {
      if (!isPlainObject(layer) || typeof layer.id !== "string" ||
          layer.id.length < 1 || layerIds.has(layer.id) ||
          !LAYER_TYPES.has(layer.type)) {
        return result({ ...base, reason: "invalid-style-layer",
          sourceCount: sourceNames.length, layerCount: style.layers.length });
      }
      layerIds.add(layer.id);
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
          fonts.every(font => typeof font === "string" && font.length >= 1);
        if (fontsValid) {
          for (const font of fonts) declaredFonts.add(font);
        }
        if (fontsValid && textFieldUsesJapaneseName(layout["text-field"], 0)) {
          japaneseLabelLayerCount += 1;
        }
      }
    }
    const counts = {
      sourceCount: sourceNames.length,
      layerCount: style.layers.length,
      symbolLayerCount,
      japaneseLabelLayerCount,
    };
    if (japaneseLabelLayerCount < 1) {
      return result({ ...base, ...counts, reason: "missing-japanese-label" });
    }
    const glyphBacked = snapshot.ids.glyph.some(id => {
      if (!id.startsWith(glyphPrefix)) return false;
      const rest = id.slice(glyphPrefix.length);
      const match = /^([^/]+)\/(\d+)-(\d+)$/.exec(rest);
      return match !== null && declaredFonts.has(match[1]) &&
        Number(match[2]) <= Number(match[3]);
    });
    if (!glyphBacked) {
      return result({ ...base, ...counts, reason: "unresolved-reference" });
    }
    return result({ ...base, ...counts, styleVerified: true });
  } catch {
    return result({ reason: "invalid-style" });
  }
}
