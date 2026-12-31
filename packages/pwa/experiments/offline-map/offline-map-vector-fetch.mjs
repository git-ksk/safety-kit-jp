/**
 * Stream acquisition gate for a bounded offline vector plan
 * (ROADMAP 2026-12-30). Not shipped in the PWA build. The synthetic
 * route accepts only an explicitly injected test adapter. The real
 * acceptance route (owner-approved 2026-12-30/31, device-font profile
 * only, enforced by callers) uses the integrated browser fetch authority and CORS; raw wildcard
 * evidence is distinct from browser-readable CORS. An injected transport
 * is refused in that route.
 * The fixture pins one style, sprite, glyph and TileJSON generation.
 * A complete, immutable manifest from its builder and local confirmation
 * of the exact canonical plan are required before any mock request.
 *
 * Observe at most four concurrent mock requests, 800 tile starts, and
 * 50,000,000 accepted body bytes, checking each stream chunk before copy.
 * On breach, failure, or timeout, request abort/cancellation of all
 * outstanding operations, never retry and return no partial bundle.
 * A delivered oversized chunk may already be buffered by an adapter;
 * the observed receivedBytes may exceed the cap on failure. This is
 * NOT a bound on wire traffic or proof that cancellation stopped I/O.
 * Real provider terms, CORS, licensing, actual acquisition/storage and
 * rendering/publishing acceptance are separate outstanding gates.
 */
import { consumeOfflineVectorRealPhase } from "./offline-map-vector-acceptance.mjs";
import { readPlainRecord } from "./offline-map-plan.mjs";
import { describeOfflineVectorSaveConfirmation } from "./offline-map-vector-confirm.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
import { OFM_FIXTURE, providerResourceUrl } from "./offline-map-vector-provider.mjs";
import { isBuiltOfflineVectorResourceList,
  isBuiltOfflineVectorDeviceFontResourceList } from "./offline-map-vector-resources.mjs";
import { DEVICE_FONT_PROFILE_ID } from "./offline-map-vector-device-font-profile.mjs";

export const OFFLINE_VECTOR_FETCH_LIMITS = Object.freeze({
  maxTileFetchStarts: OFFLINE_VECTOR_LIMITS.maxTileFetchStarts,
  maxTotalBytes: OFFLINE_VECTOR_LIMITS.maxTotalBytes,
  maxConcurrency: OFFLINE_VECTOR_LIMITS.maxConcurrency,
  host: OFM_FIXTURE.host,
  styleUrl: OFM_FIXTURE.styleUrl,
  maxTimeoutMs: 30_000,
  maxChunks: 8192,
  attribution:
    "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors",
});

const KINDS = new Set(["tile", "style", "sprite", "glyph"]);

function result(fields) {
  return Object.freeze({
    fetched: false, reason: null, requestStarts: 0, entries: Object.freeze([]),
    blobs: Object.freeze([]),
    session: Object.freeze({
      tileFetchStarts: 0, maxConcurrency: 0, receivedBytes: 0,
    }),
    attribution: OFFLINE_VECTOR_FETCH_LIMITS.attribution, profileId: null,
    realAcceptance: false, realRoute: false, browserCorsAcceptedResponses: 0,
    corsWildcardObservedResponses: 0,
    inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

function validResourceUrl(resource) {
  return providerResourceUrl(resource.kind, resource.id) === resource.url;
}

function snapshotResources(plan, resources, deviceFont) {
  if (!Array.isArray(resources)) return null;
  const count = Object.getOwnPropertyDescriptor(resources, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 1 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(resources).length !== count + 1) return null;
  const planned = new Set(plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`));
  const seen = new Set();
  const urls = new Set();
  const kinds = { style: 0, sprite: 0, glyph: 0 };
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(resources, String(i));
    const resource = d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, ["kind", "id", "url"]) : null;
    if (!resource || !KINDS.has(resource.kind) ||
        typeof resource.id !== "string" ||
        resource.id.length < 1 || resource.id.length > 128 ||
        typeof resource.url !== "string" ||
        !validResourceUrl(resource)) return null;
    const key = `${resource.kind}:${resource.id}`;
    if (seen.has(key) || urls.has(resource.url)) return null;
    seen.add(key); urls.add(resource.url);
    if (resource.kind === "tile") {
      if (!planned.has(resource.id)) return null;
    } else {
      kinds[resource.kind] += 1;
    }
    snapshot.push(Object.freeze({ ...resource }));
  }
  const tileCount = snapshot.filter(r => r.kind === "tile").length;
  if (tileCount !== plan.tileCount || kinds.style !== 1 ||
      (deviceFont ? kinds.sprite !== 4 || kinds.glyph !== 0
        : kinds.sprite < 1 || kinds.glyph < 1)) {
    return null;
  }
  return snapshot;
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Fetch the confirmed plan's resources exactly once each.
 * Synthetic route: `fetchImpl` is injected so tests never touch the
 * network. Real acceptance route: no `fetchImpl` may be supplied;
 * the private single-run authority supplies HTTPS browser fetch;
 * each response must be CORS-readable, with visible wildcard tracked separately.
 * `maxTotalBytes` may only tighten the adopted cap, never raise it.
 */
export async function fetchOfflineVectorResources(options) {
  const started = performance.now();
  const {
    plan, estimatedBytes, destination, confirmation,
    resources, fetchImpl, maxTotalBytes, syntheticOnly = false,
    realAcceptance = false, realAuthority,
    timeoutMs = OFFLINE_VECTOR_FETCH_LIMITS.maxTimeoutMs,
    maxChunks = OFFLINE_VECTOR_FETCH_LIMITS.maxChunks, deadlineMs,
  } = options ?? {};
  const gate = describeOfflineVectorSaveConfirmation({
    plan, estimatedBytes, destination, confirmation,
  });
  if (!gate.saveCandidate) return result({ reason: gate.reason });
  const byteCap = maxTotalBytes === undefined
    ? OFFLINE_VECTOR_FETCH_LIMITS.maxTotalBytes : maxTotalBytes;
  if (!Number.isSafeInteger(byteCap) || byteCap < 1 ||
      byteCap > OFFLINE_VECTOR_FETCH_LIMITS.maxTotalBytes) {
    return result({ reason: "invalid-byte-cap" });
  }
  // Exactly one route. Synthetic: trusted injected transport only.
  // Real acceptance: platform fetch only, never an injected transport,
  // so the destination set stays the fixed provider URLs below and
  // identification headers cannot be spoofed by a caller adapter.
  const real = realAcceptance === true;
  if (realAcceptance !== undefined && typeof realAcceptance !== "boolean") {
    return result({ reason: "real-acquisition-unapproved" });
  }
  let browser = null;
  if (real) {
    if (syntheticOnly !== false || fetchImpl !== undefined ||
        !(browser = consumeOfflineVectorRealPhase(realAuthority, "fetch",
          gate.summary.planKey, gate.summary.estimatedBytes))) {
      return result({ reason: "real-acquisition-unapproved" });
    }
  } else if (syntheticOnly !== true || fetchImpl === globalThis.fetch) {
    return result({ reason: "real-acquisition-unapproved" });
  }
  const transport = real ? browser.transport : fetchImpl;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      timeoutMs > OFFLINE_VECTOR_FETCH_LIMITS.maxTimeoutMs) {
    return result({ reason: "invalid-timeout" });
  }
  if (deadlineMs !== undefined && (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs)))
    return result({ reason: "invalid-timeout" });
  const deadline = Math.min(started + timeoutMs, deadlineMs ?? Infinity);
  if (typeof transport !== "function") {
    return result({ reason: "invalid-fetch" });
  }
  if (!Number.isSafeInteger(maxChunks) || maxChunks < 1 ||
      maxChunks > OFFLINE_VECTOR_FETCH_LIMITS.maxChunks) {
    return result({ reason: "invalid-chunk-cap" });
  }
  const canonical = gate.canonicalPlan;
  const deviceFont =
    isBuiltOfflineVectorDeviceFontResourceList(canonical, resources);
  if (real && !deviceFont) {
    return result({ reason: "real-acceptance-requires-device-font" });
  }
  if (!deviceFont && !isBuiltOfflineVectorResourceList(canonical, resources)) {
    return result({ reason: "invalid-resources" });
  }
  let snapshot;
  try { snapshot = snapshotResources(canonical, resources, deviceFont); }
  catch { return result({ reason: "invalid-resources" }); }
  if (!snapshot) return result({ reason: "invalid-resources" });

  const session = { tileFetchStarts: 0, maxConcurrency: 0, receivedBytes: 0 };
  const fetchedBytes = new Array(snapshot.length).fill(null);
  let next = 0, requestStarts = 0;
  let browserCorsAcceptedResponses = 0, corsWildcardObservedResponses = 0;
  let inFlight = 0;
  let failure = null, chunkCount = 0;
  const typed = Object.getPrototypeOf(Uint8Array.prototype);
  const typeName = Object.getOwnPropertyDescriptor(typed, Symbol.toStringTag).get;
  const byteLength = Object.getOwnPropertyDescriptor(typed, "byteLength").get;
  const buffer = Object.getOwnPropertyDescriptor(typed, "buffer").get;
  const abLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;

  const controller = new AbortController();
  const readers = new Set();
  let stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  function cancel(reader) {
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
  }
  function fail(reason) {
    if (failure) return;
    failure = reason;
    controller.abort();
    for (const reader of readers) cancel(reader);
    stop();
  }

  // Timers alone can starve behind immediate promise microtasks.
  function expired() {
    if (performance.now() < deadline) return false;
    fail("fetch-timeout"); return true;
  }
  async function worker() {
    while (!failure && next < snapshot.length) {
      if (expired()) return;
      const index = next++;
      const resource = snapshot[index];
      if (resource.kind === "tile") {
        if (session.tileFetchStarts >= OFFLINE_VECTOR_FETCH_LIMITS.maxTileFetchStarts) {
          fail("fetch-start-cap-exceeded");
          return;
        }
        session.tileFetchStarts++;
      }
      inFlight++;
      session.maxConcurrency = Math.max(session.maxConcurrency, inFlight);
      let reader;
      try {
        requestStarts++;
        const response = await transport(resource.url, {
          method: "GET", credentials: "omit", referrerPolicy: "origin",
          redirect: "error", cache: "no-store", signal: controller.signal,
          ...(browser ? { mode: "cors" } : {}),
        });
        if (failure || expired()) {
          if (response?.body?.getReader) cancel(response.body.getReader());
          return;
        }
        const cors = browser ? browser.cors(response) : null;
        const corsOk = !browser || cors !== "rejected";
        if (browser && corsOk) {
          browserCorsAcceptedResponses++;
          if (cors === "wildcard-observed") corsWildcardObservedResponses++;
        }
        if (!corsOk || !response || response.ok !== true || response.status !== 200 ||
            response.redirected === true || response.url !== resource.url || typeof response.body?.getReader !== "function") {
          fail("fetch-failed");
          if (response?.body?.getReader) cancel(response.body.getReader());
          return;
        }
        if (browser && cors === "cors-only") {
          // No raw witness path is available in this slice. Cancel all
          // outstanding work rather than collecting unusable resources.
          fail("raw-cors-witness-unavailable");
          if (response?.body?.getReader) cancel(response.body.getReader());
          return;
        }
        reader = response.body.getReader();
        readers.add(reader);
        const chunks = [];
        let size = 0;
        while (!failure) {
          if (expired()) return;
          const { done, value } = await reader.read();
          if (failure || expired()) return;
          if (done === true) break;
          if (done !== false || typeName.call(value) !== "Uint8Array") {
            fail("fetch-failed"); return;
          }
          abLength.call(buffer.call(value)); // reject SharedArrayBuffer
          const bytes = byteLength.call(value);
          if (bytes === 0) { fail("fetch-failed"); return; }
          // Charge each delivered chunk before any private copy. This is
          // observed body data, not a guarantee about transport wire bytes.
          session.receivedBytes += bytes;
          if (session.receivedBytes > byteCap) {
            fail("byte-cap-exceeded"); return;
          }
          if (++chunkCount > maxChunks) {
            fail("chunk-cap-exceeded"); return;
          }
          const copy = new Uint8Array(bytes);
          typed.set.call(copy, value);
          if (byteLength.call(value) !== bytes) { fail("fetch-failed"); return; }
          chunks.push(copy);
          size += bytes;
        }
        if (failure || expired()) return;
        if (size === 0) { fail("empty-resource"); return; }
        const combined = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.length; }
        if (expired()) return;
        fetchedBytes[index] = combined;
      } catch {
        fail("fetch-failed");
      } finally {
        if (reader) {
          readers.delete(reader);
          try { reader.releaseLock(); } catch {}
        }
        inFlight--;
      }
    }
  }

  const workers = Math.min(OFFLINE_VECTOR_FETCH_LIMITS.maxConcurrency, snapshot.length);
  const timer = setTimeout(() => fail("fetch-timeout"), Math.max(0, deadline - performance.now()));
  try {
    if (!expired()) await Promise.race([
      Promise.all(Array.from({ length: workers }, () => worker())), stopped,
    ]);
    const frozenSession = Object.freeze({ ...session });
    const report = { requestStarts, session: frozenSession,
      profileId: deviceFont ? DEVICE_FONT_PROFILE_ID : null,
      realRoute: real, browserCorsAcceptedResponses, corsWildcardObservedResponses };
    if (failure || expired() || fetchedBytes.some(bytes => bytes === null)) {
      return result({ reason: failure ?? "fetch-failed", ...report });
    }
    const entries = [], blobs = [];
    for (let i = 0; i < snapshot.length; i += 1) {
      if (expired()) return result({ reason: failure, ...report });
      let sha256;
      try { sha256 = await Promise.race([sha256Hex(fetchedBytes[i]), stopped]); }
      catch { return result({ reason: "digest-unavailable", ...report }); }
      if (failure || expired()) return result({ reason: failure, ...report });
      if (sha256 === null) return result({ reason: "digest-unavailable", ...report });
      entries.push(Object.freeze({ kind: snapshot[i].kind, id: snapshot[i].id,
        byteCount: fetchedBytes[i].byteLength, sha256 }));
      blobs.push(Object.freeze({ kind: snapshot[i].kind, id: snapshot[i].id, bytes: fetchedBytes[i] }));
    }
    if (expired()) return result({ reason: failure, ...report });
    return result({ fetched: true, entries: Object.freeze(entries), blobs: Object.freeze(blobs), ...report });
  } finally { clearTimeout(timer); }
}
