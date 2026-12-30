/** Exact reviewed synthetic provider fixture. A different provider revision
 * requires its own verification; this is not authorization to fetch live. */
export const OFM_FIXTURE = Object.freeze({
  host: "tiles.openfreemap.org",
  styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  sourceUrl: "https://tiles.openfreemap.org/planet",
  tileBase: "https://tiles.openfreemap.org/planet/20261227_080001_pt",
  spriteBase: "https://tiles.openfreemap.org/sprites/ofm_f384/ofm",
  glyphBase: "https://tiles.openfreemap.org/fonts",
  sourceMaxZoom: 14,
  attribution: "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors",
});
export const SPRITE_SUFFIXES = Object.freeze([".json", ".png", "@2x.json", "@2x.png"]);
export const GLYPH_BLOCK_SPANS = Object.freeze([
  Object.freeze([0, 0]), Object.freeze([12288, 12288]),
  Object.freeze([19968, 40704]), Object.freeze([65280, 65280]),
]);

// Bounded, conservative fixture font names; do not accept arbitrary
// encoded path characters. Match the eventual localized ledger ID cap.
export function validFontstack(value) {
  return typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9 ._-]*(?:,[A-Za-z0-9][A-Za-z0-9 ._-]*){0,3}$/.test(value) &&
    value.split(",").every(f => f.length <= 64 && f.trim() === f) &&
    ("glyph:ofm/" + value + "/65280-65535").length <= 128;
}
export function glyphId(value) {
  if (typeof value !== "string") return null;
  const match = /^([^/]+)\/(0|[1-9][0-9]{0,4})-(0|[1-9][0-9]{0,4})$/.exec(value);
  if (!match || !validFontstack(match[1])) return null;
  const first = Number(match[2]), last = Number(match[3]);
  if (first % 256 !== 0 || last !== first + 255 || last > 65535) return null;
  return { stack: match[1], range: match[2] + "-" + match[3] };
}
export function validTileId(value, maxZoom = OFM_FIXTURE.sourceMaxZoom) {
  if (typeof value !== "string") return false;
  const m = /^(12|13|14|15|16)\/(0|[1-9][0-9]{0,4})\/(0|[1-9][0-9]{0,4})$/.exec(value);
  return !!m && Number(m[1]) <= maxZoom &&
    Number(m[2]) < 2 ** Number(m[1]) && Number(m[3]) < 2 ** Number(m[1]);
}
export function providerResourceUrl(kind, id) {
  if (kind === "style" && id === "liberty") return OFM_FIXTURE.styleUrl;
  if (kind === "sprite" && SPRITE_SUFFIXES.some(s => id === "ofm" + s))
    return OFM_FIXTURE.spriteBase + id.slice(3);
  if (kind === "glyph") {
    const g = glyphId(id);
    return g ? OFM_FIXTURE.glyphBase + "/" + encodeURIComponent(g.stack) + "/" + g.range + ".pbf" : null;
  }
  if (kind === "tile" && validTileId(id)) return OFM_FIXTURE.tileBase + "/" + id + ".pbf";
  return null;
}
