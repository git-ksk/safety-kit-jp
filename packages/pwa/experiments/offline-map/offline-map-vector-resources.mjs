/**
 * Resource-list builder for offline vector-map fetching
 * (ROADMAP 2026-12-30). Not shipped in the PWA build; no
 * fetch, storage, or rendering here.
 *
 * Success means only this: a canonical bounded plan, the
 * provider style document, and its TileJSON agree on the
 * single adopted host, and the exact resource list for
 * fetchOfflineVectorResources is enumerated: the style,
 * sprite index/image at pixel ratios 1 and 2, every
 * Japanese glyph block the slice-13 gate requires for
 * each declared fontstack, and each planned tile once.
 * The provider TileJSON verified on 2026-12-30 declares
 * vector layers up to zoom 14, so a plan asking to fetch
 * zoom 15-16 tiles is refused here instead of wasting
 * fetch starts on tiles the source does not publish;
 * display overzoom beyond the fetched zooms is a render
 * concern, not a fetch. Any disagreement (other host,
 * missing attribution, undeclared fontstacks, malformed
 * templates) returns no list at all. This does not prove
 * any resource exists or decodes; inventoryVerified and
 * renderingVerified remain false.
 */
import { readPlainRecord, rederiveOfflineMapPlan } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { OFM_FIXTURE, SPRITE_SUFFIXES, GLYPH_BLOCK_SPANS, validFontstack,
  providerResourceUrl } from "./offline-map-vector-provider.mjs";
import { OFFLINE_VECTOR_GLYPH_LIMITS } from "./offline-map-vector-glyphs.mjs";
import { parseOfflineVectorFixtureJson } from "./offline-map-vector-localize.mjs";
import { DEVICE_FONT_PROFILE_ID, prepareOfflineVectorDeviceFontProfile }
  from "./offline-map-vector-device-font-profile.mjs";


// An independently fabricated list is not the result of checking the
// fixture. Bind the exact immutable list to its canonical plan identity.
const manifests = new WeakMap();
export function isBuiltOfflineVectorResourceList(plan, resources) {
  return manifests.get(resources) === JSON.stringify(plan);
}

const DEVICE_FONT_MAX_TILEJSON_BYTES = 1_000_000;
const deviceManifests = new WeakMap();
export function isBuiltOfflineVectorDeviceFontResourceList(plan, resources) {
  try {
    const canonical = rederiveOfflineMapPlan(plan);
    return deviceManifests.get(resources) === JSON.stringify(canonical);
  } catch {
    return false;
  }
}

function result(fields) {
  return Object.freeze({
    built: false, reason: null, resources: Object.freeze([]),
    fontstacks: Object.freeze([]), sourceMaxZoom: null,
    inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

function deviceResult(fields) {
  return Object.freeze({
    built: false, reason: null, resources: Object.freeze([]),
    profileId: DEVICE_FONT_PROFILE_ID,
    localizedStyle: null, renderOptions: null,
    fontstacks: Object.freeze([]), sourceMaxZoom: null,
    glyphsVerified: false, styleVerified: false,
    bundleVerified: false, inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;
function copyBoundedBytes(value, max) {
  try {
    if (typedArrayName.call(value) !== "Uint8Array") return { reason: "invalid" };
    arrayBufferLength.call(typedArrayBuffer.call(value));
    const size = typedArrayLength.call(value);
    if (size < 1) return { reason: "invalid" };
    if (size > max) return { reason: "too-large" };
    const copy = new Uint8Array(size);
    typedArraySet.call(copy, value);
    if (typedArrayLength.call(value) !== size) return { reason: "invalid" };
    return { bytes: copy };
  } catch {
    return { reason: "invalid" };
  }
}

function field(value, key) {
  if (!value || typeof value !== "object") throw Error();
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (!d) return undefined;
  if (!d.enumerable || !Object.hasOwn(d, "value")) throw Error();
  return d.value;
}
function boundedArray(array, max) {
  if (!Array.isArray(array)) return null;
  const count = Object.getOwnPropertyDescriptor(array, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 1 || count > max) return null;
  const keys = new Set(Reflect.ownKeys(array));
  if (keys.size !== count + 1 || !keys.has("length")) return null;
  const values = [];
  for (let i = 0; i < count; i++) {
    const key = String(i);
    if (!keys.has(key)) return null;
    const d = Object.getOwnPropertyDescriptor(array, key);
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return null;
    values.push(d.value);
  }
  return values;
}
const SYNTHETIC_TILEJSON_KEYS = new Set(["tilejson", "tiles", "attribution", "minzoom", "maxzoom"]);
const PROVIDER_TILEJSON_KEYS = new Set([...SYNTHETIC_TILEJSON_KEYS,
  "bounds", "center", "name", "description", "version", "vector_layers"]);
const VECTOR_LAYER_KEYS = new Set(["id", "fields", "minzoom", "maxzoom", "description"]);
const SYNTHETIC_ATTRIBUTIONS = new Set([
  "© OpenMapTiles Data from OpenStreetMap",
  "OpenMapTiles OpenStreetMap", // Minimal fetch fixture, not provider metadata.
  OFM_FIXTURE.attribution,
]);
const ATTRIBUTION_PREFIX = '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> ';
const PROVIDER_ATTRIBUTION = new Set([
  ATTRIBUTION_PREFIX +
    '<a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> Data from ' +
    '<a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
  ATTRIBUTION_PREFIX +
    '<a href="https://www.openmaptiles.org/">&copy; OpenMapTiles</a> Data from ' +
    '<a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
]);

// Shared by the direct resource builder and acquire before any manifest
// fetch. Only the fixed fixture and the bounded reviewed metadata form
// are recognized. HTML is matched as inert text and never emitted.
function knownRecord(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length > allowed.size || !keys.every(key => allowed.has(key))) return null;
  return readPlainRecord(value, keys);
}
function validTileJson(value, canonical) {
  const doc = knownRecord(value, PROVIDER_TILEJSON_KEYS);
  const maxZoom = OFM_FIXTURE.sourceMaxZoom;
  if (!doc || boundedArray(doc.tiles, 1)?.[0] !== OFM_FIXTURE.tileBase + "/{z}/{x}/{y}.pbf" ||
      doc.maxzoom !== maxZoom || (doc.minzoom !== undefined && doc.minzoom !== 0) ||
      (doc.tilejson !== undefined && doc.tilejson !== "3.0.0")) return false;
  if (Object.keys(doc).every(k => SYNTHETIC_TILEJSON_KEYS.has(k))) {
    return SYNTHETIC_ATTRIBUTIONS.has(doc.attribution);
  }

  const text = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(v);
  const zoom = v => Number.isInteger(v) && v >= 0 && v <= maxZoom;
  const bounds = boundedArray(doc.bounds, 4);
  if (doc.tilejson !== "3.0.0" || !PROVIDER_ATTRIBUTION.has(doc.attribution) ||
      !text(doc.version, 32) || !/^\d+\.\d+\.\d+$/.test(doc.version) ||
      (doc.name !== undefined && !text(doc.name, 128)) ||
      (doc.description !== undefined && !text(doc.description, 1024)) ||
      bounds?.length !== 4 || !bounds.every(Number.isFinite)) return false;

  const [west, south, east, north] = bounds;
  const planBounds = canonical.bounds;
  if (west < -180 || east > 180 || south < -90 || north > 90 ||
      west >= east || south >= north ||
      west > planBounds.west || south > planBounds.south ||
      east < planBounds.east || north < planBounds.north) return false;
  if (doc.center !== undefined) {
    const center = boundedArray(doc.center, 3);
    if (center?.length !== 3 || !center.every(Number.isFinite) ||
        center[0] < west || center[0] > east || center[1] < south || center[1] > north ||
        !zoom(center[2])) return false;
  }

  const layers = boundedArray(doc.vector_layers, 64);
  if (!layers) return false;
  const ids = new Set();
  return layers.every(value => {
    const layer = knownRecord(value, VECTOR_LAYER_KEYS);
    if (!layer || !text(layer.id, 64) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(layer.id) ||
        ids.has(layer.id) || (layer.minzoom !== undefined && !zoom(layer.minzoom)) ||
        (layer.maxzoom !== undefined && !zoom(layer.maxzoom)) ||
        (layer.minzoom !== undefined && layer.maxzoom !== undefined && layer.minzoom > layer.maxzoom) ||
        (layer.description !== undefined && !text(layer.description, 1024)) ||
        !layer.fields || typeof layer.fields !== "object" || Array.isArray(layer.fields)) return false;
    const keys = Reflect.ownKeys(layer.fields);
    if (keys.length > 512 || !keys.every(k => text(k, 64))) return false;
    const fields = readPlainRecord(layer.fields, keys);
    if (!fields || !Object.values(fields).every(v => text(v, 64))) return false;
    ids.add(layer.id);
    return true;
  });
}
function fontstacksOf(style) {
  const layers = boundedArray(field(style, "layers"), 512);
  if (!layers) return null;
  const stacks = new Set();
  for (const layer of layers) {
    const layout = field(layer, "layout");
    if (layout === undefined) continue;
    const fonts = field(layout, "text-font");
    if (fonts === undefined) continue;
    const names = boundedArray(fonts, 4);
    if (!names || names.some(f => typeof f !== "string" || f.length < 1 ||
        f.length > 64 || /[\u0000-\u001f\u007f/,]/.test(f))) return null;
    const stack = names.join(",");
    if (!validFontstack(stack)) return null;
    stacks.add(stack);
  }
  if (stacks.size < 1 || stacks.size > 8) return null;
  return Object.freeze([...stacks].sort());
}

export function buildOfflineVectorResourceList(options) {
  const { plan, style, tilejson } = options ?? {};
  let canonical;
  try {
    canonical = rederiveOfflineMapPlan(plan);
  } catch {
    return result({ reason: "invalid-plan" });
  }
  try {
    if (!style || typeof style !== "object" || field(style, "version") !== 8) {
      return result({ reason: "invalid-style" });
    }
    const sources = field(style, "sources");
    const source = field(sources, "openmaptiles");
    if (!source || field(source, "type") !== "vector" ||
        Reflect.ownKeys(sources).length !== 1 ||
        field(source, "url") !== OFM_FIXTURE.sourceUrl ||
        field(style, "sprite") !== OFM_FIXTURE.spriteBase ||
        field(style, "glyphs") !== OFM_FIXTURE.glyphBase + "/{fontstack}/{range}.pbf") {
      return result({ reason: "invalid-style" });
    }
    const fontstacks = fontstacksOf(style);
    if (!fontstacks) return result({ reason: "invalid-fontstacks" });

    if (!validTileJson(tilejson, canonical)) {
      return result({ reason: "invalid-tilejson", fontstacks });
    }
    const maxzoom = OFM_FIXTURE.sourceMaxZoom;
    if (canonical.maxZoom > maxzoom) {
      return result({
        reason: "plan-zoom-exceeds-source",
        fontstacks, sourceMaxZoom: maxzoom,
      });
    }

    const resources = [{
      kind: "style", id: "liberty",
      url: OFM_FIXTURE.styleUrl,
    }];
    for (const suffix of SPRITE_SUFFIXES) {
      const id = "ofm" + suffix;
      resources.push({ kind: "sprite", id, url: providerResourceUrl("sprite", id) });
    }
    for (const stack of fontstacks) {
      for (const [first, last] of GLYPH_BLOCK_SPANS) {
        for (let start = first; start <= last; start += 256) {
          const range = `${start}-${start + 255}`;
          resources.push({
            kind: "glyph", id: `${stack}/${range}`,
            url: providerResourceUrl("glyph", `${stack}/${range}`),
          });
        }
      }
    }
    for (const tile of canonical.tiles) {
      const id = `${tile.z}/${tile.x}/${tile.y}`;
      resources.push({ kind: "tile", id, url: providerResourceUrl("tile", id) });
    }
    const expectedGlyphs = fontstacks.length *
      OFFLINE_VECTOR_GLYPH_LIMITS.requiredBlocksPerFontstack;
    if (resources.length > OFFLINE_VECTOR_LIMITS.maxEntries ||
        resources.some(r => r.url === null) ||
        new Set(resources.map(r => r.url)).size !== resources.length ||
        resources.filter(r => r.kind === "glyph").length !== expectedGlyphs) {
      return result({ reason: "invalid-fontstacks", fontstacks });
    }
    const manifest = Object.freeze(resources.map(r => Object.freeze(r)));
    manifests.set(manifest, JSON.stringify(canonical));
    return result({
      built: true,
      resources: manifest,
      fontstacks, sourceMaxZoom: OFM_FIXTURE.sourceMaxZoom,
    });
  } catch { return result({ reason: "invalid-style" }); }
}

export function buildOfflineVectorDeviceFontResourceList(options) {
  let raw;
  try {
    raw = readPlainRecord(options, ["plan", "styleBytes", "tilejsonBytes"]);
  } catch {
    raw = null;
  }
  if (!raw) return deviceResult({ reason: "invalid-options" });

  let canonical;
  try {
    canonical = rederiveOfflineMapPlan(raw.plan);
  } catch {
    return deviceResult({ reason: "invalid-plan" });
  }

  try {
    const prepared = prepareOfflineVectorDeviceFontProfile(raw.styleBytes);
    if (!prepared.prepared) {
      return deviceResult({ reason: prepared.reason });
    }

    const tileCopy = copyBoundedBytes(raw.tilejsonBytes,
      DEVICE_FONT_MAX_TILEJSON_BYTES);
    if (!tileCopy.bytes) {
      return deviceResult({
        reason: tileCopy.reason === "too-large"
          ? "tilejson-too-large" : "invalid-tilejson",
        fontstacks: prepared.fontstacks,
      });
    }
    const tilejson = parseOfflineVectorFixtureJson(tileCopy.bytes);
    if (!tilejson || !validTileJson(tilejson, canonical)) {
      return deviceResult({
        reason: "invalid-tilejson", fontstacks: prepared.fontstacks,
      });
    }
    const maxzoom = OFM_FIXTURE.sourceMaxZoom;
    if (canonical.maxZoom > maxzoom) {
      return deviceResult({
        reason: "plan-zoom-exceeds-source",
        fontstacks: prepared.fontstacks, sourceMaxZoom: maxzoom,
      });
    }

    const resources = [{
      kind: "style", id: "liberty",
      url: OFM_FIXTURE.styleUrl,
    }];
    for (const suffix of SPRITE_SUFFIXES) {
      const id = "ofm" + suffix;
      resources.push({ kind: "sprite", id, url: providerResourceUrl("sprite", id) });
    }
    for (const tile of canonical.tiles) {
      const id = `${tile.z}/${tile.x}/${tile.y}`;
      resources.push({ kind: "tile", id, url: providerResourceUrl("tile", id) });
    }
    if (resources.length !== 5 + canonical.tiles.length ||
        resources.length > OFFLINE_VECTOR_LIMITS.maxEntries ||
        resources.some(r => r.url === null) ||
        new Set(resources.map(r => r.url)).size !== resources.length ||
        resources.some(r => r.kind === "glyph")) {
      return deviceResult({
        reason: "invalid-resources", fontstacks: prepared.fontstacks,
      });
    }
    const manifest = Object.freeze(resources.map(r => Object.freeze(r)));
    deviceManifests.set(manifest, JSON.stringify(canonical));
    return deviceResult({
      built: true,
      resources: manifest,
      profileId: prepared.profileId,
      localizedStyle: prepared.localizedStyle,
      renderOptions: prepared.renderOptions,
      fontstacks: prepared.fontstacks,
      sourceMaxZoom: maxzoom,
    });
  } catch {
    return deviceResult({ reason: "invalid-resources" });
  }
}
