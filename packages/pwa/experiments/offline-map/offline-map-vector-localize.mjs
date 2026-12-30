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
      source.url !== OFM_FIXTURE.sourceUrl ||
      style.sprite !== OFM_FIXTURE.spriteBase ||
      style.glyphs !== OFM_FIXTURE.glyphBase + "/{fontstack}/{range}.pbf") {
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
    const indexBytes = blobByKey.get(`sprite:${id}`).bytes;
    if (indexBytes.length > 1_000_000) return result({ reason: "invalid-sprite-index" });
    const index = parseJsonBytes(indexBytes);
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
