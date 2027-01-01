/**
 * Storage localization for fetched offline vector-map
 * resources (ROADMAP 2026-12-30, slice 31). Not shipped in
 * the PWA build; no fetch, storage, or rendering here.
 *
 * Success ("localized": true) means only this: the fetched
 * entries/blobs (slice-29/30 ids) matched each other
 * exactly, the provider style named only the adopted host
 * in its source/sprite/glyphs references, uses the finite
 * supported style subset, rejects path/URI-like strings
 * elsewhere and duplicate JSON keys before rewriting, and the returned bundle
 * uses the local identifiers the existing gates require:
 * the style source points at the planned "{z}/{x}/{y}"
 * template with the canonical three-party attribution,
 * sprite is "sprite:ofm" (index) with sheet companions
 * "sprite:ofm.png" / "sprite:ofm@2x.json" /
 * "sprite:ofm@2x.png", glyphs is
 * "glyph:ofm/{fontstack}/{range}" with glyph ids renamed
 * to match, and the rewritten style and sprite-index JSON
 * are canonical compact JSON with recomputed byte counts
 * and SHA-256 digests. Any disagreement returns no
 * entries or blobs, so a half-localized bundle can never
 * be saved as complete. This does not prove the bundle
 * passes the bundle gate (for example a provider style
 * without an exact Japanese label layer still fails
 * there), that tiles or glyphs decode, or that anything
 * was stored; inventoryVerified and renderingVerified
 * remain false. Publication needs its own approval.
 */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFM_FIXTURE, SPRITE_SUFFIXES, providerResourceUrl } from "./offline-map-vector-provider.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";

const ATTRIBUTION = OFM_FIXTURE.attribution;
const MAX_STYLE_BYTES = 2_000_000;


function result(fields) {
  return Object.freeze({
    localized: false, reason: null,
    entries: Object.freeze([]), blobs: Object.freeze([]),
    attribution: ATTRIBUTION,
    inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A finite synthetic style subset, not a MapLibre validator or renderer.
// Unknown extension/reference fields (including imports/ref) are refused;
// only the exact three provider references below may contain a URI.
const STYLE_KEYS = new Set(["version", "name", "center", "zoom",
  "bearing", "pitch", "sources", "sprite", "glyphs", "layers"]);
const SOURCE_KEYS = new Set(["type", "url", "minzoom", "maxzoom", "attribution"]);
const LAYER_KEYS = new Set(["id", "type", "source", "source-layer", "minzoom",
  "maxzoom", "filter", "layout", "paint"]);
const LAYER_TYPES = new Set(["background", "fill", "line", "symbol", "circle", "fill-extrusion"]);
const LAYOUT_KEYS = new Set([
  "visibility", "fill-sort-key", "line-cap", "line-join", "line-miter-limit",
  "line-round-limit", "line-sort-key", "circle-sort-key",
  "symbol-placement", "symbol-spacing", "symbol-avoid-edges", "symbol-sort-key",
  "symbol-z-order", "icon-allow-overlap", "icon-ignore-placement", "icon-optional",
  "icon-rotation-alignment", "icon-size", "icon-text-fit", "icon-text-fit-padding",
  "icon-image", "icon-rotate", "icon-padding", "icon-keep-upright", "icon-offset",
  "icon-anchor", "icon-pitch-alignment", "text-pitch-alignment",
  "text-rotation-alignment", "text-field", "text-font", "text-size",
  "text-max-width", "text-line-height", "text-letter-spacing", "text-justify",
  "text-radial-offset", "text-variable-anchor", "text-anchor", "text-max-angle",
  "text-writing-mode", "text-rotate", "text-padding", "text-keep-upright",
  "text-transform", "text-offset", "text-allow-overlap", "text-ignore-placement",
  "text-optional",
]);
const PAINT_KEYS = new Set([
  "background-color", "background-pattern", "background-opacity",
  "fill-antialias", "fill-opacity", "fill-color", "fill-outline-color",
  "fill-translate", "fill-translate-anchor", "fill-pattern",
  "line-opacity", "line-color", "line-translate", "line-translate-anchor",
  "line-width", "line-gap-width", "line-offset", "line-blur", "line-dasharray",
  "line-pattern", "line-gradient",
  "icon-opacity", "icon-color", "icon-halo-color", "icon-halo-width",
  "icon-halo-blur", "icon-translate", "icon-translate-anchor",
  "text-opacity", "text-color", "text-halo-color", "text-halo-width",
  "text-halo-blur", "text-translate", "text-translate-anchor",
  "circle-radius", "circle-color", "circle-blur", "circle-opacity",
  "circle-translate", "circle-translate-anchor", "circle-pitch-scale",
  "circle-pitch-alignment", "circle-stroke-width", "circle-stroke-color",
  "circle-stroke-opacity",
  "fill-extrusion-opacity", "fill-extrusion-color", "fill-extrusion-translate",
  "fill-extrusion-translate-anchor", "fill-extrusion-pattern",
  "fill-extrusion-height", "fill-extrusion-base", "fill-extrusion-vertical-gradient",
]);

const knownFields = (value, allowed) => isPlainObject(value) &&
  Object.keys(value).every(key => allowed.has(key));

function supportedStyle(style, source) {
  if (!knownFields(style, STYLE_KEYS) || !knownFields(source, SOURCE_KEYS)) return false;
  const ids = new Set();
  return style.layers.every(layer => {
    if (!knownFields(layer, LAYER_KEYS) ||
        typeof layer.id !== "string" || !layer.id.length || layer.id.length > 128 ||
        ids.has(layer.id) || !LAYER_TYPES.has(layer.type) ||
        (layer.type === "background" ? layer.source !== undefined : layer.source !== "openmaptiles") ||
        (layer.layout !== undefined && !knownFields(layer.layout, LAYOUT_KEYS)) ||
        (layer.paint !== undefined && !knownFields(layer.paint, PAINT_KEYS))) return false;
    ids.add(layer.id);
    return true;
  });
}

// Conservative rejection of URL/path-like strings in the supported
// subset. This does not evaluate arbitrary style expressions or establish
// a real renderer's network behaviour.
function hasExternalString(value, depth = 0) {
  if (depth > 32) return true;
  if (typeof value === "string") {
    return /[a-z][a-z0-9+.-]*:\/\//i.test(value) ||
      /^\s*[a-z][a-z0-9+.-]*:/i.test(value) ||
      /[/\\]/.test(value) ||
      /[\u0000-\u001f\u007f]/.test(value);
  }
  if (Array.isArray(value)) return value.some(item => hasExternalString(item, depth + 1));
  if (isPlainObject(value)) {
    return Object.entries(value).some(([key, item]) =>
      hasExternalString(key, depth + 1) || hasExternalString(item, depth + 1));
  }
  return false;
}

// Only these whole expressions in symbol.layout["text-field"] may
// contain the reviewed property keys and the literal line separator.
// Liberty template: hyperknot/openfreemap-styles, blob ca0730f12f398e1a743ddfbbde7336659112e939.
const bilingualLabel = separator =>
  ["concat", ["get", "name:latin"], separator, ["get", "name:nonlatin"]];
const libertyLabel = separator => ["case", ["has", "name:nonlatin"],
  bilingualLabel(separator), ["coalesce", ["get", "name_en"], ["get", "name"]]];
const REVIEWED_TEXT_FIELDS = new Set(
  [bilingualLabel("\n"), libertyLabel("\n"), libertyLabel(" ")].map(value => JSON.stringify(value)));
function layerHasExternalString(layer) {
  if (layer.type !== "symbol" || !isPlainObject(layer.layout) ||
      !Array.isArray(layer.layout["text-field"]) ||
      !REVIEWED_TEXT_FIELDS.has(JSON.stringify(layer.layout["text-field"]))) {
    return hasExternalString(layer, 2);
  }
  const { "text-field": reviewed, ...layout } = layer.layout;
  return hasExternalString({ ...layer, layout }, 2);
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
}

// JSON.parse alone silently discards duplicate object keys (including
// differently escaped spellings). Walk the complete JSON grammar with
// bounded depth/value count before parsing; decode each string key using
// the native JSON parser, not a regex approximation of escapes.
export function parseOfflineVectorFixtureJsonDetailed(bytes) {
  try {
    const typed = Object.getPrototypeOf(Uint8Array.prototype);
    const name = Object.getOwnPropertyDescriptor(typed, Symbol.toStringTag).get;
    const length = Object.getOwnPropertyDescriptor(typed, "byteLength").get;
    const buffer = Object.getOwnPropertyDescriptor(typed, "buffer").get;
    const abLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
    if (name.call(bytes) !== "Uint8Array")
      return { value: null, error: "syntax" };
    abLength.call(buffer.call(bytes));
    const size = length.call(bytes);
    if (size < 1 || size > MAX_STYLE_BYTES)
      return { value: null, error: "syntax" };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    let at = 0, nodes = 0;
    const whitespace = () => {
      while (at < text.length && " \t\r\n".includes(text[at])) at++;
    };
    const require = ch => { whitespace(); if (text[at++] !== ch) throw Error(); };
    function string() {
      whitespace();
      const start = at;
      if (text[at++] !== '"') throw Error();
      while (at < text.length) {
        const ch = text[at++];
        if (ch === '"') return JSON.parse(text.slice(start, at));
        if (ch === "\\") at++; // parser validates the escape itself
      }
      throw Error();
    }
    const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
    function value(depth) {
      if (depth > 32 || ++nodes > 150_000) throw Error();
      whitespace();
      if (text[at] === "{") {
        at++; whitespace();
        const keys = new Set();
        if (text[at] === "}") { at++; return; }
        while (true) {
          const key = string();
          if (keys.has(key)) {
            const duplicate = new Error("duplicate JSON object key");
            duplicate.duplicateJsonKey = true;
            throw duplicate;
          }
          keys.add(key);
          require(":"); value(depth + 1); whitespace();
          if (text[at] === "}") { at++; return; }
          require(",");
        }
      }
      if (text[at] === "[") {
        at++; whitespace();
        if (text[at] === "]") { at++; return; }
        while (true) {
          value(depth + 1); whitespace();
          if (text[at] === "]") { at++; return; }
          require(",");
        }
      }
      if (text[at] === '"') { string(); return; }
      for (const token of ["true", "false", "null"]) {
        if (text.startsWith(token, at)) { at += token.length; return; }
      }
      number.lastIndex = at;
      const match = number.exec(text);
      if (!match || !Number.isFinite(Number(match[0]))) throw Error();
      at = number.lastIndex;
    }
    value(0); whitespace();
    if (at !== text.length) return { value: null, error: "syntax" };
    return { value: JSON.parse(text), error: null };
  } catch (error) {
    return { value: null,
      error: error?.duplicateJsonKey ? "duplicate" : "syntax" };
  }
}

export function parseOfflineVectorFixtureJson(bytes) {
  const parsed = parseOfflineVectorFixtureJsonDetailed(bytes);
  return parsed.error ? null : parsed.value;
}

// The provider style observed 2026-12-30 also carries a shaded-relief
// raster source/layer (ne2_shaded, layer maxzoom 7). Saved plans are
// zoom 12-16, where that layer never renders, and its tiles are not
// fetched, so the reviewed raster pair is dropped before storage
// rather than saved as a reference to unfetched resources. Any other
// raster source, URL, or layer shape still fails closed.
const RASTER_SOURCE = Object.freeze({
  type: "raster", tileSize: 256, maxzoom: 6,
  tiles: Object.freeze([
    "https://" + OFM_FIXTURE.host + "/natural_earth/ne2sr/{z}/{x}/{y}.png"]),
});
function reviewedRasterSource(source) {
  return isPlainObject(source) &&
    Object.keys(source).length === 4 &&
    source.type === RASTER_SOURCE.type &&
    source.tileSize === RASTER_SOURCE.tileSize &&
    source.maxzoom === RASTER_SOURCE.maxzoom &&
    Array.isArray(source.tiles) && source.tiles.length === 1 &&
    source.tiles[0] === RASTER_SOURCE.tiles[0];
}
const RASTER_PAINT_KEYS = new Set(["raster-opacity"]);
const RASTER_LAYER_KEYS = new Set(["id", "type", "source", "maxzoom", "paint"]);
const LIBERTY_RASTER_OPACITY = JSON.stringify(["interpolate",
  ["exponential", 1.5], ["zoom"], 0, 0.6, 6, 0.1]);
function stripReviewedRaster(style) {
  const sourceKeys = Object.keys(style.sources);
  const rasters = style.layers.filter(layer => layer.type === "raster");
  if (sourceKeys.length === 1 && rasters.length === 0) return style;
  const raster = rasters[0];
  if (sourceKeys.length !== 2 || rasters.length !== 1 ||
      !reviewedRasterSource(style.sources.ne2_shaded) ||
      !knownFields(raster, RASTER_LAYER_KEYS) || raster.id !== "natural_earth" ||
      raster.source !== "ne2_shaded" || raster.maxzoom !== 7 ||
      !knownFields(raster.paint, RASTER_PAINT_KEYS) ||
      (raster.paint["raster-opacity"] !== 0.5 &&
        JSON.stringify(raster.paint["raster-opacity"]) !== LIBERTY_RASTER_OPACITY)) {
    return null;
  }
  const { ne2_shaded, ...sources } = style.sources;
  return { ...style, sources, layers: style.layers.filter(layer => layer !== raster) };
}

/** Decode only the finite reviewed provider-style subset. */
export function parseOfflineVectorFixtureStyle(bytes) {
  const parsed = parseOfflineVectorFixtureJson(bytes);
  if (!isPlainObject(parsed) || parsed.version !== 8 ||
      !isPlainObject(parsed.sources) ||
      !Array.isArray(parsed.layers) ||
      parsed.layers.length < 1 || parsed.layers.length > 512 ||
      !parsed.layers.every(isPlainObject) ||
      new Set(parsed.layers.map(layer => layer.id)).size !== parsed.layers.length) {
    return { style: null, reason: "invalid-style" };
  }
  const style = stripReviewedRaster(parsed);
  if (!style || style.layers.length < 1) {
    return { style: null, reason: "invalid-style" };
  }
  const source = style.sources.openmaptiles;
  if (!isPlainObject(source) || source.type !== "vector" ||
      source.url !== OFM_FIXTURE.sourceUrl ||
      style.sprite !== OFM_FIXTURE.spriteBase ||
      style.glyphs !== OFM_FIXTURE.glyphBase + "/{fontstack}/{range}.pbf") {
    return { style: null, reason: "invalid-style" };
  }
  const { sprite, glyphs, sources, layers, ...rest } = style;
  if (hasExternalString(rest) || layers.some(layerHasExternalString) ||
      hasExternalString(Object.fromEntries(
        Object.entries(source).filter(([key]) => key !== "url")))) {
    return { style: null, reason: "external-reference" };
  }
  if (!supportedStyle(style, source)) return { style: null, reason: "invalid-style" };

  return { style, reason: null };
}

/**
 * Localize one fetched bundle for storage. Inputs are not
 * mutated; unchanged resources keep their fetched digest,
 * rewritten ones get a recomputed digest.
 */
export async function localizeOfflineVectorBundle(options) {
  // Capture both caller-owned arrays and each data record before any
  // digest await. Charge intrinsic byte lengths before private copies;
  // later descriptor traps cannot expand earlier owned bytes.
  let entries, blobs, totalBytes = 0;
  const typed = Object.getPrototypeOf(Uint8Array.prototype);
  const name = Object.getOwnPropertyDescriptor(typed, Symbol.toStringTag).get;
  const length = Object.getOwnPropertyDescriptor(typed, "byteLength").get;
  const buffer = Object.getOwnPropertyDescriptor(typed, "buffer").get;
  const abLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
  function capture(array, keys, map) {
    if (!Array.isArray(array)) throw Error();
    const count = Object.getOwnPropertyDescriptor(array, "length")?.value;
    if (!Number.isSafeInteger(count) || count < 1 || count > OFFLINE_VECTOR_LIMITS.maxEntries) throw Error();
    const own = new Set(Reflect.ownKeys(array));
    if (own.size !== count + 1 || !own.has("length")) throw Error();
    const saved = [];
    for (let i = 0; i < count; i++) {
      const key = String(i);
      if (!own.has(key)) throw Error();
      const d = Object.getOwnPropertyDescriptor(array, key);
      const r = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, keys) : null;
      if (!r || typeof r.id !== "string" || r.id.length > 128 ||
          providerResourceUrl(r.kind, r.id) === null) throw Error();
      saved.push(Object.freeze(map(r)));
    }
    return Object.freeze(saved);
  }
  try {
    entries = capture(options?.entries, ["kind", "id", "byteCount", "sha256"], r => {
      if (!Number.isSafeInteger(r.byteCount) || r.byteCount < 1 ||
          r.byteCount > OFFLINE_VECTOR_LIMITS.maxTotalBytes ||
          typeof r.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(r.sha256)) throw Error();
      return r;
    });
    blobs = capture(options?.blobs, ["kind", "id", "bytes"], r => {
      if (name.call(r.bytes) !== "Uint8Array") throw Error();
      abLength.call(buffer.call(r.bytes)); // no SharedArrayBuffer
      const size = length.call(r.bytes);
      if (size < 1) throw Error();
      if (size > OFFLINE_VECTOR_LIMITS.maxTotalBytes - totalBytes) throw new RangeError();
      const bytes = new Uint8Array(size);
      typed.set.call(bytes, r.bytes);
      if (length.call(r.bytes) !== size) throw Error();
      totalBytes += size;
      return { ...r, bytes };
    });
  } catch (error) {
    return result({ reason: error instanceof RangeError ? "bundle-too-large" : "invalid-bundle" });
  }
  if (entries.length !== blobs.length) return result({ reason: "invalid-bundle" });
  const blobByKey = new Map(blobs.map(blob => [`${blob.kind}:${blob.id}`, blob]));
  if (blobByKey.size !== blobs.length) return result({ reason: "invalid-bundle" });
  const seen = new Set();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.id}`;
    const blob = blobByKey.get(key);
    if (seen.has(key) || !blob || blob.bytes.length !== entry.byteCount)
      return result({ reason: "invalid-bundle" });
    seen.add(key);
    let digest;
    try { digest = await sha256Hex(blob.bytes); }
    catch { return result({ reason: "digest-unavailable" }); }
    if (digest === null) return result({ reason: "digest-unavailable" });
    if (digest !== entry.sha256) return result({ reason: "digest-mismatch" });
  }

  const styleEntries = entries.filter(e => e.kind === "style");
  const spriteEntries = entries.filter(e => e.kind === "sprite");
  if (styleEntries.length !== 1) {
    return result({ reason: "invalid-style-count" });
  }
  // Exactly the four fetched sprite files sharing one base
  // name: index/sheet at pixel ratios 1 and 2.
  const spriteBase = spriteEntries.length === 4
    ? spriteEntries[0].id.replace(/(@2x)?\.(json|png)$/, "")
    : "";
  if (!spriteBase ||
      !SPRITE_SUFFIXES.every(suffix =>
        spriteEntries.some(e => e.id === `${spriteBase}${suffix}`))) {
    return result({ reason: "invalid-sprite-set" });
  }
  for (const entry of entries) {
    if (entry.kind === "glyph" &&
        !/^[^/]+\/(0|[1-9]\d*)-(0|[1-9]\d*)$/.test(entry.id)) {
      return result({ reason: "invalid-glyph-id" });
    }
    if (entry.kind === "tile" &&
        !/^\d+\/\d+\/\d+$/.test(entry.id)) {
      return result({ reason: "invalid-tile-id" });
    }
    if (!["style", "sprite", "glyph", "tile"].includes(entry.kind)) {
      return result({ reason: "invalid-bundle" });
    }
  }

  const styleBlob = blobByKey.get(
    `style:${styleEntries[0].id}`);
  if (styleBlob.bytes.length > MAX_STYLE_BYTES) {
    return result({ reason: "style-too-large" });
  }
  const parsed = parseOfflineVectorFixtureStyle(styleBlob.bytes);
  if (!parsed.style) return result({ reason: parsed.reason });
  const style = parsed.style;
  const source = style.sources.openmaptiles;
  const { sprite, glyphs, sources, ...rest } = style;

  const localSource = {
    type: "vector",
    tiles: ["{z}/{x}/{y}"],
    attribution: ATTRIBUTION,
  };
  for (const key of ["minzoom", "maxzoom"]) {
    if (Number.isSafeInteger(source[key])) {
      localSource[key] = source[key];
    }
  }
  const localStyle = {
    ...rest,
    sources: { openmaptiles: localSource },
    sprite: "sprite:ofm",
    glyphs: "glyph:ofm/{fontstack}/{range}",
  };
  const encoder = new TextEncoder();
  const rewritten = new Map();
  rewritten.set(`style:${styleEntries[0].id}`, {
    id: styleEntries[0].id,
    bytes: encoder.encode(JSON.stringify(localStyle)),
  });
  for (const suffix of [".json", "@2x.json"]) {
    const id = `${spriteBase}${suffix}`;
    const indexBytes = blobByKey.get(`sprite:${id}`).bytes;
    if (indexBytes.length > 1_000_000) return result({ reason: "invalid-sprite-index" });
    const index = parseOfflineVectorFixtureJson(indexBytes);
    if (!isPlainObject(index) || Object.keys(index).length < 1) {
      return result({ reason: "invalid-sprite-index" });
    }
    rewritten.set(`sprite:${id}`, {
      id: suffix === ".json" ? "sprite:ofm" : "sprite:ofm@2x.json",
      bytes: encoder.encode(JSON.stringify(index)),
    });
  }

  const rename = entry => {
    if (entry.kind === "glyph") return `glyph:ofm/${entry.id}`;
    if (entry.kind === "sprite") {
      return entry.id === `${spriteBase}.json`
        ? "sprite:ofm"
        : `sprite:ofm${entry.id.slice(spriteBase.length)}`;
    }
    return entry.id;
  };
  const outEntries = [];
  const outBlobs = [];
  const outputIds = new Set();
  let outputBytes = 0;
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.id}`;
    const blob = blobByKey.get(key);
    const change = rewritten.get(key);
    const bytes = change ? change.bytes : blob.bytes;
    const id = rename(entry);
    const outputKey = entry.kind + ":" + id;
    if (id.length > 128 || outputIds.has(outputKey) || bytes.length < 1)
      return result({ reason: "invalid-localized-bundle" });
    outputIds.add(outputKey);
    outputBytes += bytes.length;
    if (outputBytes > OFFLINE_VECTOR_LIMITS.maxTotalBytes)
      return result({ reason: "bundle-too-large" });
    let sha256;
    try { sha256 = change ? await sha256Hex(bytes) : entry.sha256; }
    catch { return result({ reason: "digest-unavailable" }); }
    if (!sha256) return result({ reason: "digest-unavailable" });
    outEntries.push(Object.freeze({
      kind: entry.kind, id, byteCount: bytes.length, sha256,
    }));
    outBlobs.push(Object.freeze({ kind: entry.kind, id, bytes }));
  }
  return result({
    localized: true,
    entries: Object.freeze(outEntries),
    blobs: Object.freeze(outBlobs),
  });
}
