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
import { OFFLINE_VECTOR_FETCH_LIMITS } from "./offline-map-vector-fetch.mjs";
import { OFFLINE_VECTOR_GLYPH_LIMITS } from "./offline-map-vector-glyphs.mjs";

const HOST = OFFLINE_VECTOR_FETCH_LIMITS.host;
// Same required blocks as the slice-13 glyph gate.
const BLOCK_SPANS = [[0, 0], [12288, 12288], [19968, 40704], [65280, 65280]];

function result(fields) {
  return Object.freeze({
    built: false, reason: null, resources: Object.freeze([]),
    fontstacks: Object.freeze([]), sourceMaxZoom: null,
    inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

function hostUrl(value) {
  if (typeof value !== "string") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.hostname === HOST &&
    url.username === "" && url.password === "" && url.port === "" &&
    url.search === "" && url.hash === "" ? url : null;
}

function fontstacksOf(style) {
  if (!Array.isArray(style.layers) || style.layers.length < 1 ||
      style.layers.length > 512) return null;
  const stacks = new Set();
  for (const layer of style.layers) {
    const fonts = layer?.layout?.["text-font"];
    if (fonts === undefined) continue;
    if (!Array.isArray(fonts) || fonts.length < 1 || fonts.length > 4 ||
        fonts.some(f => typeof f !== "string" || f.length < 1 ||
          f.length > 64 || /[\u0000-\u001f\u007f/,]/.test(f))) {
      return null;
    }
    stacks.add(fonts.join(","));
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
  if (!style || typeof style !== "object" || style.version !== 8 ||
      !tilejson || typeof tilejson !== "object") {
    return result({ reason: "invalid-style" });
  }
  const source = style.sources?.openmaptiles;
  const sprite = hostUrl(style.sprite);
  const glyphTemplate = typeof style.glyphs === "string"
    ? style.glyphs : "";
  const glyphBase = glyphTemplate.endsWith("/{fontstack}/{range}.pbf")
    ? hostUrl(glyphTemplate.slice(0, -"/{fontstack}/{range}.pbf".length))
    : null;
  if (!source || source.type !== "vector" ||
      !hostUrl(source.url) || !sprite || !glyphBase) {
    return result({ reason: "invalid-style" });
  }
  const fontstacks = fontstacksOf(style);
  if (!fontstacks) return result({ reason: "invalid-fontstacks" });

  const tiles = Array.isArray(tilejson.tiles) ? tilejson.tiles : [];
  const template = tiles.length === 1 && typeof tiles[0] === "string"
    ? tiles[0] : "";
  const tileBase = template.endsWith("/{z}/{x}/{y}.pbf")
    ? hostUrl(template.slice(0, -"/{z}/{x}/{y}.pbf".length)) : null;
  if (!tileBase ||
      typeof tilejson.attribution !== "string" ||
      !tilejson.attribution.includes("OpenMapTiles") ||
      !tilejson.attribution.includes("OpenStreetMap") ||
      !Number.isSafeInteger(tilejson.maxzoom) ||
      tilejson.maxzoom < canonical.minZoom || tilejson.maxzoom > 22) {
    return result({ reason: "invalid-tilejson", fontstacks });
  }
  if (canonical.maxZoom > tilejson.maxzoom) {
    return result({
      reason: "plan-zoom-exceeds-source",
      fontstacks, sourceMaxZoom: tilejson.maxzoom,
    });
  }

  const resources = [{
    kind: "style", id: "liberty",
    url: OFFLINE_VECTOR_FETCH_LIMITS.styleUrl,
  }];
  const spriteBase = sprite.href;
  const spriteName = sprite.pathname.split("/").at(-1);
  for (const suffix of [".json", ".png", "@2x.json", "@2x.png"]) {
    resources.push({
      kind: "sprite", id: `${spriteName}${suffix}`,
      url: `${spriteBase}${suffix}`,
    });
  }
  for (const stack of fontstacks) {
    for (const [first, last] of BLOCK_SPANS) {
      for (let start = first; start <= last; start += 256) {
        const range = `${start}-${start + 255}`;
        resources.push({
          kind: "glyph", id: `${stack}/${range}`,
          url: `${glyphBase.href}/${encodeURIComponent(stack)}/${range}.pbf`,
        });
      }
    }
  }
  for (const tile of canonical.tiles) {
    const id = `${tile.z}/${tile.x}/${tile.y}`;
    resources.push({ kind: "tile", id, url: `${tileBase.href}/${id}.pbf` });
  }
  const expectedGlyphs = fontstacks.length *
    OFFLINE_VECTOR_GLYPH_LIMITS.requiredBlocksPerFontstack;
  if (resources.filter(r => r.kind === "glyph").length !== expectedGlyphs) {
    return result({ reason: "invalid-fontstacks", fontstacks });
  }
  return result({
    built: true,
    resources: Object.freeze(resources.map(r => Object.freeze(r))),
    fontstacks, sourceMaxZoom: tilejson.maxzoom,
  });
}
