/** Synthetic acquire flow, not shipped. Only an explicitly injected test
 * transport is accepted; real provider acquisition remains unapproved.
 * One canonical confirmation snapshot and fixed fixture URLs govern every
 * request. Preliminary style/TileJSON and manifest resources share one
 * body-byte/chunk/deadline budget. Received bytes are observed mock body
 * data, not a wire-byte guarantee; abort is a cancellation request only.
 */
import { describeOfflineVectorSaveConfirmation } from "./offline-map-vector-confirm.mjs";
import { fetchOfflineVectorResources, OFFLINE_VECTOR_FETCH_LIMITS as LIMITS } from "./offline-map-vector-fetch.mjs";
import { OFM_FIXTURE } from "./offline-map-vector-provider.mjs";
import { buildOfflineVectorResourceList } from "./offline-map-vector-resources.mjs";
import { localizeOfflineVectorBundle, parseOfflineVectorFixtureJson,
  parseOfflineVectorFixtureStyle } from "./offline-map-vector-localize.mjs";
import { verifyOfflineVectorBundle } from "./offline-map-vector-bundle.mjs";

const MAX_STYLE_BYTES = 2_000_000;
const MAX_TILEJSON_BYTES = 1_000_000;
const typed = Object.getPrototypeOf(Uint8Array.prototype);
const name = Object.getOwnPropertyDescriptor(typed, Symbol.toStringTag).get;
const length = Object.getOwnPropertyDescriptor(typed, "byteLength").get;
const buffer = Object.getOwnPropertyDescriptor(typed, "buffer").get;
const abLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;

function result(fields) {
  return Object.freeze({ acquired: false, reason: null, stage: null,
    entries: Object.freeze([]), blobs: Object.freeze([]),
    session: Object.freeze({ tileFetchStarts: 0, maxConcurrency: 0, receivedBytes: 0 }),
    preliminaryRequests: 0, resourceRequests: 0,
    fontstacks: Object.freeze([]), sourceMaxZoom: null,
    bundleVerified: false, totalBytes: null, attribution: LIMITS.attribution,
    inventoryVerified: false, renderingVerified: false, ...fields });
}

// The only preliminary URLs are constants. Never follow a reference from
// a mutable caller or response. Charge before any owned allocation/copy.
async function fetchDocument(fetchImpl, url, documentCap, counter, cap, deadline) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) return { reason: "fetch-timeout" };
  const ctl = new AbortController();
  let reader, reason = null, timer, finish;
  const stopped = new Promise(resolve => { finish = resolve; });
  const cancel = r => { try { Promise.resolve(r.cancel()).catch(() => {}); } catch {} };
  const fail = why => {
    if (reason) return;
    reason = why; ctl.abort(); if (reader) cancel(reader); finish({ reason });
  };
  const expired = () => {
    if (performance.now() < deadline) return false;
    fail("fetch-timeout"); return true;
  };
  timer = setTimeout(() => fail("fetch-timeout"), remaining);
  const work = (async () => {
    try {
      if (expired()) return { reason };
      counter.requests += 1;
      const response = await fetchImpl(url, { method: "GET", credentials: "omit",
        referrerPolicy: "origin", redirect: "error", cache: "no-store", signal: ctl.signal });
      if (reason || expired()) { if (response?.body?.getReader) cancel(response.body.getReader()); return { reason }; }
      if (!response || response.ok !== true || response.status !== 200 ||
          response.redirected === true || response.url !== url || typeof response.body?.getReader !== "function") {
        fail("fetch-failed"); if (response?.body?.getReader) cancel(response.body.getReader()); return { reason };
      }
      reader = response.body.getReader();
      const chunks = []; let size = 0;
      while (!reason) {
        if (expired()) return { reason };
        const { done, value } = await reader.read();
        if (reason || expired()) return { reason };
        if (done === true) break;
        if (done !== false || name.call(value) !== "Uint8Array") throw Error();
        abLength.call(buffer.call(value));
        const n = length.call(value); if (n < 1) throw Error();
        counter.receivedBytes += n;
        if (counter.receivedBytes > cap || size + n > documentCap) { fail("byte-cap-exceeded"); return { reason }; }
        if (++counter.chunks > LIMITS.maxChunks) { fail("chunk-cap-exceeded"); return { reason }; }
        const copy = new Uint8Array(n); typed.set.call(copy, value);
        if (length.call(value) !== n) throw Error();
        chunks.push(copy); size += n;
      }
      if (reason || expired()) return { reason };
      if (!size) { fail("fetch-failed"); return { reason }; }
      const bytes = new Uint8Array(size); let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
      if (expired()) return { reason };
      return { bytes };
    } catch { fail("fetch-failed"); return { reason }; }
    finally { if (reader) { try { reader.releaseLock(); } catch {} } }
  })();
  try { return await Promise.race([work, stopped]); }
  finally { clearTimeout(timer); }
}

// The provider document observed 2026-12-30 also carries bounds, center,
// name, description, version and vector_layers, and its attribution is
// HTML naming all three parties. Accept that reviewed shape with bounded
// types; unknown keys still fail closed so a provider revision is
// re-reviewed. Attribution HTML is only checked for the party names and
// never rendered or returned; results carry the constant attribution.
function validTileJson(doc) {
  const keys = new Set(["tilejson", "tiles", "attribution", "minzoom",
    "maxzoom", "bounds", "center", "name", "description", "version",
    "vector_layers"]);
  const text = (v, max) => typeof v === "string" && v.length >= 1 &&
    v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
  const zoom = v => Number.isInteger(v) && v >= 0 &&
    v <= OFM_FIXTURE.sourceMaxZoom;
  const bounds = doc?.bounds;
  const center = doc?.center;
  const layers = doc?.vector_layers;
  return doc !== null && typeof doc === "object" && !Array.isArray(doc) &&
    Object.keys(doc).every(k => keys.has(k)) &&
    (doc.tilejson === undefined || doc.tilejson === "3.0.0") &&
    (doc.minzoom === undefined || doc.minzoom === 0) &&
    doc.maxzoom === OFM_FIXTURE.sourceMaxZoom &&
    Array.isArray(doc.tiles) && doc.tiles.length === 1 &&
    doc.tiles[0] === OFM_FIXTURE.tileBase + "/{z}/{x}/{y}.pbf" &&
    text(doc.attribution, 4096) &&
    doc.attribution.includes("OpenMapTiles") &&
    doc.attribution.includes("OpenStreetMap") &&
    (bounds === undefined || (Array.isArray(bounds) && bounds.length === 4 &&
      bounds.every(v => typeof v === "number" && Number.isFinite(v)) &&
      bounds[0] >= -180 && bounds[0] < bounds[2] && bounds[2] <= 180 &&
      bounds[1] >= -90 && bounds[1] < bounds[3] && bounds[3] <= 90)) &&
    (center === undefined || (Array.isArray(center) && center.length === 3 &&
      center.every(v => typeof v === "number" && Number.isFinite(v)) &&
      center[0] >= -180 && center[0] <= 180 &&
      center[1] >= -90 && center[1] <= 90 && zoom(center[2]))) &&
    (doc.name === undefined || text(doc.name, 128)) &&
    (doc.description === undefined || text(doc.description, 1024)) &&
    (doc.version === undefined || text(doc.version, 32)) &&
    (layers === undefined || (Array.isArray(layers) &&
      layers.length >= 1 && layers.length <= 64 &&
      layers.every(layer => layer !== null && typeof layer === "object" &&
        !Array.isArray(layer) &&
        Object.keys(layer).every(k =>
          ["id", "fields", "minzoom", "maxzoom", "description"].includes(k)) &&
        text(layer.id, 64) && !/[\\/]/.test(layer.id) &&
        (layer.minzoom === undefined || zoom(layer.minzoom)) &&
        (layer.maxzoom === undefined || zoom(layer.maxzoom)) &&
        (layer.minzoom === undefined || layer.maxzoom === undefined ||
          layer.minzoom <= layer.maxzoom) &&
        (layer.description === undefined || text(layer.description, 1024)) &&
        (layer.fields === undefined || (layer.fields !== null &&
          typeof layer.fields === "object" && !Array.isArray(layer.fields) &&
          Object.keys(layer.fields).length <= 512 &&
          Object.entries(layer.fields).every(([k, v]) =>
            text(k, 64) && text(v, 64)))))));
}

// Local digest/verification is not a browser network operation. Stop
// accepting its result at the same deadline; it may still settle privately.
async function beforeDeadline(operation, deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return null;
  let timer;
  try {
    const value = await Promise.race([
      new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining); }), operation(),
    ]);
    return performance.now() < deadline ? value : null;
  } finally { clearTimeout(timer); }
}

export async function acquireOfflineVectorBundle(options) {
  const started = performance.now();
  const { plan, estimatedBytes, destination, confirmation, fetchImpl, maxTotalBytes,
    syntheticOnly = false, timeoutMs = LIMITS.maxTimeoutMs } = options ?? {};
  const gate = describeOfflineVectorSaveConfirmation({ plan, estimatedBytes, destination, confirmation });
  if (!gate.saveCandidate) return result({ reason: gate.reason, stage: "confirmation" });
  const canonical = gate.canonicalPlan;
  // Reconstruct only from verified immutable canonical summary, never reread
  // caller confirmation or plan after a transport callback.
  const bound = Object.freeze({ radiusMeters: canonical.radiusMeters, tileCount: canonical.tileCount,
    estimatedBytes: gate.summary.estimatedBytes, provider: gate.summary.destination, planKey: gate.summary.planKey });
  const dest = Object.freeze({ provider: gate.summary.destination, sends: gate.summary.sends });
  const cap = maxTotalBytes === undefined ? LIMITS.maxTotalBytes : maxTotalBytes;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > LIMITS.maxTotalBytes)
    return result({ reason: "invalid-byte-cap", stage: "confirmation" });
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.maxTimeoutMs)
    return result({ reason: "invalid-timeout", stage: "confirmation" });
  if (syntheticOnly !== true || fetchImpl === globalThis.fetch)
    return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  if (typeof fetchImpl !== "function") return result({ reason: "invalid-fetch", stage: "confirmation" });
  const deadline = started + timeoutMs;
  const counter = { requests: 0, receivedBytes: 0, chunks: 0 };
  const fail = (reason, stage, fields = {}) => result({ reason, stage,
    preliminaryRequests: counter.requests,
    session: Object.freeze({ tileFetchStarts: 0, maxConcurrency: counter.requests ? 1 : 0,
      receivedBytes: counter.receivedBytes }), ...fields });

  const styleDoc = await fetchDocument(fetchImpl, OFM_FIXTURE.styleUrl, MAX_STYLE_BYTES, counter, cap, deadline);
  if (!styleDoc.bytes) return fail(styleDoc.reason, "style");
  const parsed = parseOfflineVectorFixtureStyle(styleDoc.bytes);
  if (!parsed.style) return fail(parsed.reason, "style");
  const tileDoc = await fetchDocument(fetchImpl, OFM_FIXTURE.sourceUrl, MAX_TILEJSON_BYTES, counter, cap, deadline);
  if (!tileDoc.bytes) return fail(tileDoc.reason, "tilejson");
  const tilejson = parseOfflineVectorFixtureJson(tileDoc.bytes);
  if (!validTileJson(tilejson)) return fail("invalid-tilejson", "tilejson");
  const list = buildOfflineVectorResourceList({ plan: canonical, style: parsed.style, tilejson });
  if (!list.built) return fail(list.reason, "resources", { fontstacks: list.fontstacks, sourceMaxZoom: list.sourceMaxZoom });
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) return fail("fetch-timeout", "fetch");
  if (counter.receivedBytes >= cap) return fail("byte-cap-exceeded", "fetch");
  if (counter.chunks >= LIMITS.maxChunks) return fail("chunk-cap-exceeded", "fetch");
  const fetched = await fetchOfflineVectorResources({ plan: canonical, estimatedBytes: bound.estimatedBytes,
    destination: dest, confirmation: bound, resources: list.resources, fetchImpl, syntheticOnly: true,
    maxTotalBytes: cap - counter.receivedBytes, maxChunks: LIMITS.maxChunks - counter.chunks, timeoutMs: remaining, deadlineMs: deadline });
  const session = Object.freeze({ tileFetchStarts: fetched.session.tileFetchStarts,
    maxConcurrency: Math.max(1, fetched.session.maxConcurrency),
    receivedBytes: counter.receivedBytes + fetched.session.receivedBytes });
  const evidence = { preliminaryRequests: counter.requests, resourceRequests: fetched.requestStarts,
    fontstacks: list.fontstacks, sourceMaxZoom: list.sourceMaxZoom, session };
  if (!fetched.fetched) return result({ reason: fetched.reason, stage: "fetch", ...evidence });
  const style = fetched.blobs.find(b => b.kind === "style");
  if (!style || style.bytes.length !== styleDoc.bytes.length ||
      !style.bytes.every((v, i) => v === styleDoc.bytes[i]))
    return result({ reason: "style-changed", stage: "fetch", ...evidence });
  const localized = await beforeDeadline(() => localizeOfflineVectorBundle({ entries: fetched.entries, blobs: fetched.blobs }), deadline);
  if (!localized) return result({ reason: "fetch-timeout", stage: "localize", ...evidence });
  if (!localized.localized) return result({ reason: localized.reason, stage: "localize", ...evidence });
  const bundle = await beforeDeadline(() => verifyOfflineVectorBundle(canonical, localized.entries, session, localized.blobs), deadline);
  if (!bundle || performance.now() >= deadline) return result({ reason: "fetch-timeout", stage: "verify", ...evidence });
  if (!bundle.bundleVerified) return result({ reason: bundle.reason ?? "bundle-not-verified", stage: "verify",
    ...evidence, totalBytes: bundle.totalBytes });
  return result({ acquired: true, stage: "verify", ...evidence, entries: localized.entries,
    blobs: localized.blobs, bundleVerified: true, totalBytes: bundle.totalBytes });
}
