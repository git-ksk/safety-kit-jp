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
import { rederiveOfflineMapPlan } from "./offline-map-plan.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { OFM_FIXTURE, SPRITE_SUFFIXES, GLYPH_BLOCK_SPANS, validFontstack,
  providerResourceUrl } from "./offline-map-vector-provider.mjs";
import { OFFLINE_VECTOR_GLYPH_LIMITS } from "./offline-map-vector-glyphs.mjs";


// An independently fabricated list is not the result of checking the
// fixture. Bind the exact immutable list to its canonical plan identity.
const manifests = new WeakMap();
export function isBuiltOfflineVectorResourceList(plan, resources) {
  return manifests.get(resources) === JSON.stringify(plan);
}

function result(fields) {
  return Object.freeze({
    built: false, reason: null, resources: Object.freeze([]),
    fontstacks: Object.freeze([]), sourceMaxZoom: null,
    inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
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
    if (!style || typeof style !== "object" || field(style, "version") !== 8 ||
        !tilejson || typeof tilejson !== "object") {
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

    const tiles = boundedArray(field(tilejson, "tiles"), 1);
    const template = tiles?.[0];
    const attribution = field(tilejson, "attribution");
    const maxzoom = field(tilejson, "maxzoom");
    if (template !== OFM_FIXTURE.tileBase + "/{z}/{x}/{y}.pbf" ||
        typeof attribution !== "string" || attribution.length > 4096 ||
        !attribution.includes("OpenMapTiles") ||
        !attribution.includes("OpenStreetMap") ||
        maxzoom !== OFM_FIXTURE.sourceMaxZoom) {
      return result({ reason: "invalid-tilejson", fontstacks });
    }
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
