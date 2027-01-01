/** Acquire flow, not shipped. The synthetic route accepts only an
 * explicitly injected test transport. The real acceptance route
 * (owner-approved 2026-12-30/31) is device-font profile only and
 * uses the trusted integrated browser fetch; it does not enable
 * publication. Browser CORS and raw header observation are distinguished; a changed provider generation fails closed.
 * One canonical confirmation snapshot and fixed fixture URLs govern every
 * request. Preliminary style/TileJSON and manifest resources share one
 * body-byte/chunk/deadline budget. Received bytes are observed mock body
 * data, not a wire-byte guarantee; abort is a cancellation request only.
 */
import { describeOfflineVectorSaveConfirmation } from "./offline-map-vector-confirm.mjs";
import { fetchOfflineVectorResources, OFFLINE_VECTOR_FETCH_LIMITS as LIMITS } from "./offline-map-vector-fetch.mjs";
import { consumeOfflineVectorRealPhase } from "./offline-map-vector-acceptance.mjs";
import { OFM_FIXTURE } from "./offline-map-vector-provider.mjs";
import { buildOfflineVectorResourceList,
  buildOfflineVectorDeviceFontResourceList } from "./offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontSprite }
  from "./offline-map-vector-device-font-sprite.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";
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
    realAcceptance: false, realRoute: false, browserCorsAcceptedResponses: 0,
    corsWildcardObservedResponses: 0, corsExactObserved: false,
    profileId: null, spriteVerified: false, resources: Object.freeze([]),
    inventoryVerified: false, renderingVerified: false, ...fields });
}

// The only preliminary URLs are constants. Never follow a reference from
// a mutable caller or response. Charge before any owned allocation/copy.
async function fetchDocument(fetchImpl, url, documentCap, counter, cap, deadline, browser = null) {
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
        referrerPolicy: "origin", redirect: "error", cache: "no-store", signal: ctl.signal,
        ...(browser ? { mode: "cors" } : {}) });
      if (reason || expired()) { if (response?.body?.getReader) cancel(response.body.getReader()); return { reason }; }
      const cors = browser ? browser.cors(response) : null;
      const corsOk = !browser || cors !== "rejected";
      if (browser && corsOk) {
        counter.browserCorsAcceptedResponses++;
        if (cors === "wildcard-observed") counter.corsWildcardObservedResponses++;
      }
      if (!corsOk || !response || response.ok !== true || response.status !== 200 ||
          response.redirected === true || response.url !== url || typeof response.body?.getReader !== "function") {
        fail("fetch-failed"); if (response?.body?.getReader) cancel(response.body.getReader()); return { reason };
      }
      if (browser && cors === "cors-only") {
        // Browser access is not raw wildcard evidence. The acceptance
        // route's external witness gate (Issue #440) reports
        // wildcard-observed only after its verdict; anything else
        // stops before accepting more resources.
        fail("raw-cors-witness-unavailable");
        if (response?.body?.getReader) cancel(response.body.getReader());
        return { reason };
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
    syntheticOnly = false, timeoutMs = LIMITS.maxTimeoutMs, profileId,
    realAcceptance = false, realAuthority } = options ?? {};
  const deviceFont = profileId === DEVICE_FONT_PROFILE_ID;
  if (profileId !== undefined && !deviceFont)
    return result({ reason: "invalid-profile", stage: "confirmation" });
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
  const real = realAcceptance === true;
  if (realAcceptance !== undefined && typeof realAcceptance !== "boolean")
    return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  let browser = null;
  if (real) {
    // Real acceptance is device-font only and platform-fetch only;
    // an injected transport could spoof identification or widen
    // destinations, so it is refused before any request.
    if (!deviceFont)
      return result({ reason: "real-acceptance-requires-device-font", stage: "confirmation" });
    if (syntheticOnly !== false || fetchImpl !== undefined ||
        !(browser = consumeOfflineVectorRealPhase(realAuthority, "acquire",
          bound.planKey, bound.estimatedBytes)))
      return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  } else if (syntheticOnly !== true || fetchImpl === globalThis.fetch) {
    return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  }
  const transport = real ? browser.transport : fetchImpl;
  if (typeof transport !== "function") return result({ reason: "invalid-fetch", stage: "confirmation" });
  const deadline = started + timeoutMs;
  const counter = { requests: 0, receivedBytes: 0, chunks: 0,
    browserCorsAcceptedResponses: 0, corsWildcardObservedResponses: 0 };
  const fail = (reason, stage, fields = {}) => result({ reason, stage, realRoute: real,
    browserCorsAcceptedResponses: counter.browserCorsAcceptedResponses,
    corsWildcardObservedResponses: counter.corsWildcardObservedResponses,
    profileId: deviceFont ? DEVICE_FONT_PROFILE_ID : null,
    preliminaryRequests: counter.requests,
    session: Object.freeze({ tileFetchStarts: 0, maxConcurrency: counter.requests ? 1 : 0,
      receivedBytes: counter.receivedBytes }), ...fields });

  const styleDoc = await fetchDocument(transport, OFM_FIXTURE.styleUrl, MAX_STYLE_BYTES, counter, cap, deadline, browser);
  if (!styleDoc.bytes) return fail(styleDoc.reason, "style");
  const parsed = parseOfflineVectorFixtureStyle(styleDoc.bytes);
  if (!parsed.style) return fail(parsed.reason, "style");
  const tileDoc = await fetchDocument(transport, OFM_FIXTURE.sourceUrl, MAX_TILEJSON_BYTES, counter, cap, deadline, browser);
  if (!tileDoc.bytes) return fail(tileDoc.reason, "tilejson");
  const tilejson = parseOfflineVectorFixtureJson(tileDoc.bytes);
  const list = deviceFont
    ? buildOfflineVectorDeviceFontResourceList({ plan: canonical,
        styleBytes: styleDoc.bytes, tilejsonBytes: tileDoc.bytes })
    : buildOfflineVectorResourceList({ plan: canonical, style: parsed.style, tilejson });
  if (!list.built) {
    if (list.reason === "invalid-tilejson") return fail(list.reason, "tilejson");
    return fail(list.reason, "resources", { fontstacks: list.fontstacks, sourceMaxZoom: list.sourceMaxZoom });
  }
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) return fail("fetch-timeout", "fetch");
  if (counter.receivedBytes >= cap) return fail("byte-cap-exceeded", "fetch");
  if (counter.chunks >= LIMITS.maxChunks) return fail("chunk-cap-exceeded", "fetch");
  const fetched = await fetchOfflineVectorResources({ plan: canonical, estimatedBytes: bound.estimatedBytes,
    destination: dest, confirmation: bound, resources: list.resources,
    ...(real ? { realAcceptance: true, realAuthority } : { fetchImpl, syntheticOnly: true }),
    maxTotalBytes: cap - counter.receivedBytes, maxChunks: LIMITS.maxChunks - counter.chunks, timeoutMs: remaining, deadlineMs: deadline });
  const session = Object.freeze({ tileFetchStarts: fetched.session.tileFetchStarts,
    maxConcurrency: Math.max(1, fetched.session.maxConcurrency),
    receivedBytes: counter.receivedBytes + fetched.session.receivedBytes });
  const evidence = { profileId: deviceFont ? DEVICE_FONT_PROFILE_ID : null,
    realRoute: real,
    browserCorsAcceptedResponses: counter.browserCorsAcceptedResponses + fetched.browserCorsAcceptedResponses,
    corsWildcardObservedResponses: counter.corsWildcardObservedResponses + fetched.corsWildcardObservedResponses,
    corsExactObserved: real && fetched.fetched && counter.corsWildcardObservedResponses === counter.requests &&
      fetched.corsWildcardObservedResponses === fetched.requestStarts,
    preliminaryRequests: counter.requests, resourceRequests: fetched.requestStarts,
    fontstacks: list.fontstacks, sourceMaxZoom: list.sourceMaxZoom, session };
  if (!fetched.fetched) return result({ reason: fetched.reason, stage: "fetch", ...evidence });
  const style = fetched.blobs.find(b => b.kind === "style");
  if (!style || style.bytes.length !== styleDoc.bytes.length ||
      !style.bytes.every((v, i) => v === styleDoc.bytes[i]))
    return result({ reason: "style-changed", stage: "fetch", ...evidence });
  if (deviceFont) {
    // Stored bytes stay in provider form; the readback gate derives
    // the device-font style candidate from the stored style bytes.
    const sprite = await beforeDeadline(() => verifyOfflineVectorDeviceFontSprite(
      canonical, list.resources, fetched.entries, session, fetched.blobs,
      styleDoc.bytes), deadline);
    if (!sprite || performance.now() >= deadline)
      return result({ reason: "fetch-timeout", stage: "verify", ...evidence });
    if (!sprite.spriteVerified)
      return result({ reason: sprite.reason ?? "sprite-not-verified",
        stage: "verify", ...evidence, totalBytes: sprite.totalBytes });
    return result({ acquired: true, stage: "verify", ...evidence,
      entries: fetched.entries, blobs: fetched.blobs, spriteVerified: true,
      resources: list.resources, totalBytes: sprite.totalBytes });
  }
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
