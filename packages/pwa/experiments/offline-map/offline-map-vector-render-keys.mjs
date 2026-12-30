/** Finite synthetic local key grammar, never a path or URL resolver. */
import { glyphId, validTileId } from "./offline-map-vector-provider.mjs";

export function localResourceKey(kind, id) {
  if (typeof id !== "string" || id.length > 128) return null;
  if (kind === "style" && (id === "liberty" || /^style:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)))
    return "style:" + id;
  if (kind === "sprite" && /^sprite:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
    return "sprite:" + id;
  if (kind === "glyph") {
    const m = /^glyph:[A-Za-z0-9][A-Za-z0-9._-]*\/(.+)$/.exec(id);
    if (m && glyphId(m[1])) return "glyph:" + id;
  }
  if (kind === "tile" && validTileId(id, 16)) return "tile:" + id;
  return null;
}

export function validLocalResourceKey(kind, key) {
  return typeof key === "string" && key.startsWith(kind + ":") &&
    localResourceKey(kind, key.slice(kind.length + 1)) === key;
}
