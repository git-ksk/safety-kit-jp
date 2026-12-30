/**
 * Storage localization for fetched offline vector-map
 * resources (ROADMAP 2026-12-30, slice 31). Not shipped in
 * the PWA build; no fetch, storage, or rendering here.
 *
 * Success ("localized": true) means only this: the fetched
 * entries/blobs (slice-29/30 ids) matched each other
 * exactly, the provider style named only the adopted host
 * in its source/sprite/glyphs references and no other
 * external reference anywhere, and the returned bundle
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
import { OFFLINE_VECTOR_FETCH_LIMITS } from "./offline-map-vector-fetch.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";

const HOST = OFFLINE_VECTOR_FETCH_LIMITS.host;
const ATTRIBUTION = OFFLINE_VECTOR_FETCH_LIMITS.attribution;
const MAX_STYLE_BYTES = 2_000_000;
const SPRITE_SUFFIXES = [".json", ".png", "@2x.json", "@2x.png"];

function result(fields) {
  return Object.freeze({
    localized: false, reason: null,
    entries: Object.freeze([]), blobs: Object.freeze([]),
    attribution: ATTRIBUTION,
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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Every string in the provider style except the three known
// reference fields must be free of external references, so
// localization cannot leave a hidden network pointer behind.
function hasExternalString(value, depth = 0) {
  if (depth > 32) return true;
  if (typeof value === "string") {
    return /[a-z][a-z0-9+.-]*:\/\//i.test(value) ||
      value.startsWith("//");
  }
  if (Array.isArray(value)) {
    return value.some(item => hasExternalString(item, depth + 1));
  }
  if (isPlainObject(value)) {
    return Object.values(value)
      .some(item => hasExternalString(item, depth + 1));
  }
  return false;
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
}

function parseJsonBytes(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true })
      .decode(bytes));
  } catch {
    return null;
  }
}

/**
 * Localize one fetched bundle for storage. Inputs are not
 * mutated; unchanged resources keep their fetched digest,
 * rewritten ones get a recomputed digest.
 */
export async function localizeOfflineVectorBundle(options) {
  const { entries, blobs } = options ?? {};
  if (!Array.isArray(entries) || !Array.isArray(blobs) ||
      entries.length < 1 || entries.length !== blobs.length ||
      entries.length > OFFLINE_VECTOR_LIMITS.maxEntries) {
    return result({ reason: "invalid-bundle" });
  }
  const blobByKey = new Map();
  let totalBytes = 0;
  for (const blob of blobs) {
    if (!isPlainObject(blob) || typeof blob.kind !== "string" ||
        typeof blob.id !== "string" ||
        !(blob.bytes instanceof Uint8Array) || blob.bytes.length < 1) {
      return result({ reason: "invalid-bundle" });
    }
    const key = `${blob.kind}:${blob.id}`;
    if (blobByKey.has(key)) return result({ reason: "invalid-bundle" });
    blobByKey.set(key, blob);
    totalBytes += blob.bytes.length;
    if (totalBytes > OFFLINE_VECTOR_LIMITS.maxTotalBytes) {
      return result({ reason: "bundle-too-large" });
    }
  }
  const seen = new Set();
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.kind !== "string" ||
        typeof entry.id !== "string" ||
        !Number.isSafeInteger(entry.byteCount) ||
        typeof entry.sha256 !== "string") {
      return result({ reason: "invalid-bundle" });
    }
    const key = `${entry.kind}:${entry.id}`;
    const blob = blobByKey.get(key);
    if (seen.has(key) || !blob || blob.bytes.length !== entry.byteCount) {
      return result({ reason: "invalid-bundle" });
    }
    seen.add(key);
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
  const style = parseJsonBytes(styleBlob.bytes);
  if (!isPlainObject(style) || style.version !== 8 ||
      !isPlainObject(style.sources) ||
      Object.keys(style.sources).length !== 1 ||
      !Array.isArray(style.layers) ||
      style.layers.length < 1 || style.layers.length > 512) {
    return result({ reason: "invalid-style" });
  }
  const source = style.sources.openmaptiles;
  if (!isPlainObject(source) || source.type !== "vector" ||
      !hostUrl(source.url) || !hostUrl(style.sprite) ||
      typeof style.glyphs !== "string" ||
      !style.glyphs.endsWith("/{fontstack}/{range}.pbf") ||
      !hostUrl(style.glyphs.slice(
        0, -"/{fontstack}/{range}.pbf".length))) {
    return result({ reason: "invalid-style" });
  }
  const { sprite, glyphs, sources, ...rest } = style;
  if (hasExternalString(rest) ||
      hasExternalString(Object.fromEntries(
        Object.entries(source).filter(([key]) => key !== "url")))) {
    return result({ reason: "external-reference" });
  }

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
    const index = parseJsonBytes(
      blobByKey.get(`sprite:${id}`).bytes);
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
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.id}`;
    const blob = blobByKey.get(key);
    const change = rewritten.get(key);
    const bytes = change ? change.bytes : new Uint8Array(blob.bytes);
    const sha256 = change ? await sha256Hex(bytes) : entry.sha256;
    if (!sha256) return result({ reason: "digest-unavailable" });
    const id = rename(entry);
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
