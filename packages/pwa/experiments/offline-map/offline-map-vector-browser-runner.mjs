/** Non-distributed browser observation ledger for offline-map acceptance.
 *
 * This module does not fetch, store, or publish anything. A trusted
 * runner (see packages/pwa/qa/offline-map-browser-runner.mjs) feeds it
 * observations captured outside the page realm (CDP Network extra-info
 * events): the actually-sent Referer and the raw
 * Access-Control-Allow-Origin response header. Browser Fetch alone
 * cannot prove the raw header, and caller-supplied page values are not
 * accepted here: every observation is bound to one run, plan, resource
 * generation, origin, and the exact expected URL set. Any mismatch,
 * duplicate, unknown request, or missing resource fails closed and
 * seals the ledger so later observations cannot repair the run.
 */
import { classifyBrowserCors } from "./offline-map-vector-real-policy.mjs";

function isNonEmptyString(v) { return typeof v === "string" && v.length > 0 && v.length <= 512; }

export function createBrowserObservationLedger(options) {
  const { runId, planKey, generation, origin, expectedUrls, expectedCounts } = options ?? {};
  let valid = isNonEmptyString(runId) && isNonEmptyString(planKey) &&
    isNonEmptyString(generation) && Array.isArray(expectedUrls) &&
    expectedUrls.length > 0 && expectedUrls.length <= 5000 &&
    expectedUrls.every(u => isNonEmptyString(u));
  let originUrl = null;
  try {
    originUrl = new URL(origin);
    if (originUrl.protocol !== "https:" || originUrl.origin !== origin) valid = false;
  } catch { valid = false; }
  const expected = new Set(expectedUrls ?? []);
  if (expected.size !== (expectedUrls ?? []).length) valid = false;
  for (const u of expected) {
    try { if (new URL(u).protocol !== "https:") valid = false; }
    catch { valid = false; }
  }
  const counts = new Map();
  for (const u of expected) {
    const n = expectedCounts?.[u] ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > 10) valid = false;
    counts.set(u, n);
  }
  if (expectedCounts && Object.keys(expectedCounts).some(u => !expected.has(u))) valid = false;
  const expectedTotal = [...counts.values()].reduce((a, b) => a + b, 0);
  const requests = new Map(); // requestId -> url
  const seenUrls = new Map(); // url -> request count
  const completed = new Map(); // url -> completed count
  const completedIds = new Set();
  const completedTotal = () => [...completed.values()].reduce((a, b) => a + b, 0);
  let sealed = !valid;
  let failure = valid ? null : "invalid-ledger-options";
  const fail = reason => { if (!failure) failure = reason; sealed = true; return false; };

  return Object.freeze({
    get failure() { return failure; },
    snapshot() {
      return Object.freeze({ failure, expectedCount: expectedTotal,
        observedRequests: requests.size, observedResponses: completedTotal() });
    },
    observeRequest(input) {
      if (sealed) return false;
      const { requestId, url, referer } = input ?? {};
      if (!isNonEmptyString(requestId) || requests.has(requestId))
        return fail("duplicate-or-invalid-request");
      if (!expected.has(url) || (seenUrls.get(url) ?? 0) >= counts.get(url))
        return fail("unexpected-or-duplicate-url");
      // Origin-only Referer: exactly "<origin>/" as sent by browsers
      // for referrerPolicy "origin"; anything else leaks or mismatches.
      if (referer !== origin + "/") return fail("referer-mismatch");
      requests.set(requestId, url);
      seenUrls.set(url, (seenUrls.get(url) ?? 0) + 1);
      return true;
    },
    observeResponse(input) {
      if (sealed) return false;
      const { requestId, status, rawAcao, responseType } = input ?? {};
      const url = requests.get(requestId);
      if (!url || completedIds.has(requestId) ||
          (completed.get(url) ?? 0) >= counts.get(url))
        return fail("unknown-or-duplicate-response");
      if (!Number.isInteger(status) || status < 200 || status > 299)
        return fail("unexpected-status");
      // Raw header must be observed as exactly "*"; null (filtered /
      // invisible) is not proof and fails closed.
      if (classifyBrowserCors(responseType, rawAcao ?? null) !== "wildcard-observed")
        return fail("raw-cors-unverified");
      completedIds.add(requestId);
      completed.set(url, (completed.get(url) ?? 0) + 1);
      return true;
    },
    finalize() {
      sealed = true;
      if (!failure && completedTotal() !== expectedTotal)
        fail("missing-resources");
      return Object.freeze({
        ok: !failure,
        reason: failure,
        runId: isNonEmptyString(runId) ? runId : null,
        planKey: isNonEmptyString(planKey) ? planKey : null,
        generation: isNonEmptyString(generation) ? generation : null,
        origin: originUrl?.origin ?? null,
        expectedCount: expectedTotal,
        observedRequests: requests.size,
        observedResponses: completedTotal(),
        rawCorsWildcardResponses: failure ? 0 : completedTotal(),
        // Evidence deliberately omits raw URLs and location.
      });
    },
  });
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  const matches = Object.entries(headers)
    .filter(([k]) => k.toLowerCase() === name);
  // Duplicate spellings or combined values are ambiguous evidence.
  if (matches.length !== 1) return null;
  const value = matches[0][1];
  return typeof value === "string" && !/[\r\n,]/.test(value) ? value : null;
}

/** Feed one CDP Network response extra-info event into the ledger.
 * The platform-fetch responseType must be supplied from the same
 * response observation; it is never fabricated here. */
export function applyCdpNetworkEvent(ledger, event, responseType) {
  const params = event?.params ?? {};
  if (event?.method !== "Network.responseReceivedExtraInfo") return false;
  return ledger.observeResponse({
    requestId: params.requestId,
    status: params.statusCode,
    rawAcao: headerValue(params.headers, "access-control-allow-origin"),
    responseType,
  });
}

export function cdpRequestObservation(requestEvent, extraInfoEvent) {
  const url = requestEvent?.params?.request?.url;
  const requestId = requestEvent?.params?.requestId;
  if (!requestId || extraInfoEvent?.params?.requestId !== requestId) return null;
  return {
    requestId,
    url,
    referer: headerValue(extraInfoEvent.params.headers, "referer"),
  };
}

/** Correlates CDP Network events for one session/run regardless of
 * arrival order. Known non-resource traffic (the fixture document
 * navigation and favicon) is classified explicitly; every other
 * HTTP(S) request must be an expected resource. Redirects, unknown
 * resources, duplicates, late events and mismatches fail closed.
 * A response is only handed to the ledger once request, request
 * extra-info, response, response extra-info and the platform-fetch
 * observation of the same URL have all been bound together. */
export function createCdpObservationCorrelator(options) {
  const { ledger, sessionId, frameId, pageOrigin, expectedUrls, expectedCounts } = options ?? {};
  const expected = new Set(expectedUrls ?? []);
  const byId = new Map(); // requestId -> record
  const byUrl = new Map(); // url -> record
  const ignored = new Set(); // requestIds of known non-resource traffic
  let failure = null;
  let closed = false;
  let confirmed = null; // pre-save completeness confirmation snapshot
  let confirmedEvidence = null; // sealed ledger evidence at close
  let boundFrameId = frameId ?? null;
  const checkFrame = params => {
    if (!params.frameId) return true;
    if (boundFrameId && params.frameId !== boundFrameId) return fail("frame-mismatch");
    boundFrameId = params.frameId;
    return true;
  };
  const fail = reason => { if (!failure) failure = reason; return false; };
  const recordFor = requestId => {
    let r = byId.get(requestId);
    if (!r) { r = { requestId }; byId.set(requestId, r); }
    return r;
  };
  function maybeObserveRequest(r) {
    if (r.requestObserved || !r.requestEvent || !r.requestExtra) return true;
    const obs = cdpRequestObservation(r.requestEvent, r.requestExtra);
    if (!obs) return fail("request-correlation-mismatch");
    if (!ledger.observeRequest(obs)) return fail(ledger.failure ?? "ledger-request-rejected");
    r.requestObserved = true;
    return true;
  }
  function maybeObserveResponse(r) {
    if (r.responseObserved || !r.requestObserved || !r.responseEvent ||
        !r.responseExtra || !r.platform) return true;
    if (r.platform.url !== r.url) return fail("platform-url-mismatch");
    if (r.platform.status !== r.responseEvent.params.response.status ||
        r.responseExtra.params.statusCode !== r.responseEvent.params.response.status)
      return fail("platform-status-mismatch");
    if (!applyCdpNetworkEvent(ledger, r.responseExtra, r.platform.responseType))
      return fail(ledger.failure ?? "ledger-response-rejected");
    r.responseObserved = true;
    return true;
  }
  const advance = r => !failure && maybeObserveRequest(r) && maybeObserveResponse(r);
  return Object.freeze({
    get failure() { return failure; },
    /** True once observation has ended (successful confirmation
     * or finalize); no further resource traffic may start. */
    get closed() { return closed; },
    ingest(message) {
      if (failure) return false; // failure is irreversible for this run
      // Observation has ended and the confirmed snapshot is sealed:
      // a delayed event arriving while the success verdict is being
      // sent (or during the save) is not accepted and must not
      // mutate the confirmed evidence or poison the closed run.
      // Anomalies before this close still fail closed below, and
      // the runner blocks any further real resource traffic, so a
      // post-close event cannot correspond to a new acquisition.
      if (confirmed?.ok) return false;
      if (!message || message.sessionId !== sessionId) return false;
      const { method, params } = message;
      if (!method?.startsWith("Network.") || !params) return false;
      const { requestId } = params;
      if (!isNonEmptyString(requestId)) return fail("invalid-request-id");
      if (method === "Network.requestWillBeSent") {
        if (!checkFrame(params)) return false;
        const url = params.request?.url;
        const knownNonResource =
          url === "about:blank" ||
          (params.type === "Document" && url === pageOrigin + "/") ||
          url === pageOrigin + "/favicon.ico";
        if (knownNonResource) {
          if (params.redirectResponse) return fail("redirect-not-allowed");
          ignored.add(requestId); return true;
        }
        if (closed || confirmed) return fail("late-event");
        if (params.redirectResponse) return fail("redirect-not-allowed");
        if (!expected.has(url)) return fail("unknown-resource-request");
        const existing = byUrl.get(url) ?? [];
        if (existing.length >= (expectedCounts?.[url] ?? 1) &&
            !existing.some(r => r.requestId === requestId))
          return fail("duplicate-resource-request");
        const r = recordFor(requestId);
        if (r.requestEvent) return fail("duplicate-request-event");
        if (r.url && r.url !== url) return fail("request-url-mismatch");
        if (r.responseEvent && r.responseEvent.params.response.url !== url)
          return fail("response-url-mismatch");
        r.url = url; r.requestEvent = message; if (!byUrl.has(url)) byUrl.set(url, []); if (!byUrl.get(url).includes(r)) byUrl.get(url).push(r);
        return advance(r);
      }
      if (ignored.has(requestId)) return true;
      // Completion notifications carry no observation; they may
      // legitimately arrive after the pre-save confirmation for an
      // already-observed request and must not poison the run.
      if (method === "Network.loadingFinished" ||
          method === "Network.dataReceived")
        return true;
      if (closed || confirmed) return fail("late-event");
      const r = recordFor(requestId);
      if (method === "Network.requestWillBeSentExtraInfo") {
        if (r.requestExtra) return fail("duplicate-request-extra-info");
        r.requestExtra = message;
      } else if (method === "Network.responseReceived") {
        if (!checkFrame(params)) return false;
        if (r.responseEvent) return fail("duplicate-response-event");
        const resp = params.response ?? {};
        if (r.url && resp.url !== r.url) return fail("response-url-mismatch");
        if (Number.isInteger(resp.status) && resp.status >= 300 && resp.status < 400)
          return fail("redirect-not-allowed");
        if (!expected.has(resp.url)) return fail("unknown-resource-request");
        r.responseEvent = message;
        if (!r.url) { r.url = resp.url; if (!byUrl.has(resp.url)) byUrl.set(resp.url, []); if (!byUrl.get(resp.url).includes(r)) byUrl.get(resp.url).push(r); }
      } else if (method === "Network.responseReceivedExtraInfo") {
        if (r.responseExtra) return fail("duplicate-response-extra-info");
        if (Number.isInteger(params.statusCode) && params.statusCode >= 300 && params.statusCode < 400)
          return fail("redirect-not-allowed");
        r.responseExtra = message;
      } else if (method === "Network.loadingFailed") {
        // A failed expected resource is recorded; the platform fetch
        // outcome decides the scenario, raw headers may still arrive.
        r.loadingFailed = params.errorText ?? "loading-failed";
        return true;
      } else {
        return true; // loadingFinished etc. carry no observation
      }
      return advance(r);
    },
    /** Bind the platform-fetch observation ({url,status,responseType})
     * for the same response. Returns true only when the ledger has
     * accepted the fully correlated response. */
    observePlatform(platform) {
      if (failure) return false;
      if (confirmed?.ok) return false; // sealed snapshot is immutable
      if (closed || confirmed) return fail("late-event");
      const records = byUrl.get(platform?.url) ?? [];
      const r = records.find(x => !x.platform);
      if (!r) return fail(records.length ? "duplicate-platform-observation" : "platform-unknown-url");
      r.platform = platform;
      return advance(r) && r.responseObserved === true;
    },
    /** True when every CDP piece for url has arrived (platform aside). */
    cdpComplete(url) {
      return (byUrl.get(url) ?? []).some(r => !r.platform &&
        r.requestEvent && r.requestExtra && r.responseEvent && r.responseExtra);
    },
    rawAcao(url) {
      const records = byUrl.get(url) ?? [];
      const r = records[records.length - 1];
      return r?.responseExtra
        ? headerValue(r.responseExtra.params.headers, "access-control-allow-origin")
        : null;
    },
    /** True only while no observation failure has been recorded and
     * the run has not been confirmed/closed. The runner checks this
     * before every subsequent real fetch starts, so an external
     * observation failure between verdicts stops the next start. */
    mayStart() { return !failure && !closed && !confirmed; },
    /** Pre-save completeness confirmation and observation close:
     * every expected resource (by exact count) must have a fully
     * correlated request, raw response and platform observation
     * accepted by the ledger, with no extra incomplete record and
     * no failure. This is the finalize-equivalent check performed
     * before anything is saved; elapsed time is never evidence of
     * completeness. A successful confirmation ends observation:
     * mayStart() turns false, the ledger is sealed into the
     * confirmed evidence snapshot, and only that snapshot is what
     * the save binds to. Events arriving after the close (e.g.
     * while the success verdict is in flight) cannot change the
     * snapshot; anomalies before the close fail the confirmation,
     * so they are always detected before any save. An incomplete
     * confirmation fails the run irreversibly. */
    confirmComplete() {
      if (confirmed) return confirmed;
      const expectedTotal = [...expected].reduce(
        (a, u) => a + (expectedCounts?.[u] ?? 1), 0);
      let observed = 0;
      if (!failure) {
        for (const url of expected) {
          const records = byUrl.get(url) ?? [];
          if (records.length !== (expectedCounts?.[url] ?? 1) ||
              records.some(r => !r.requestObserved || !r.responseObserved ||
                !r.platform)) { fail("missing-or-incomplete-observation"); break; }
          observed += records.length;
        }
      }
      if (!failure) {
        for (const [requestId, r] of byId) {
          if (ignored.has(requestId)) continue;
          if (!r.requestObserved || !r.responseObserved || !r.platform) {
            fail("missing-or-incomplete-observation"); break;
          }
        }
      }
      const snap = ledger.snapshot();
      if (!failure && (snap.failure || snap.expectedCount !== expectedTotal ||
          snap.observedRequests !== expectedTotal ||
          snap.observedResponses !== expectedTotal))
        fail(snap.failure ?? "missing-or-incomplete-observation");
      if (!failure) {
        // Seal the ledger now, at observation close, so no later
        // observation can alter the evidence the save binds to.
        confirmedEvidence = ledger.finalize();
        if (!confirmedEvidence.ok)
          fail(confirmedEvidence.reason ?? "missing-or-incomplete-observation");
        else closed = true;
      }
      confirmed = Object.freeze({ ok: !failure, reason: failure,
        expectedCount: expectedTotal, observedResponses: observed });
      return confirmed;
    },
    close() { closed = true; },
    finalize() {
      closed = true;
      // A successfully confirmed run reports its sealed snapshot
      // verbatim, whatever arrived after observation closed.
      if (confirmed?.ok && confirmedEvidence)
        return Object.freeze({ ...confirmedEvidence, ok: true, reason: null });
      if (!failure) {
        for (const url of expected) {
          const records = byUrl.get(url) ?? [];
          if (records.length !== (expectedCounts?.[url] ?? 1) ||
              records.some(r => !r.responseObserved)) {
            fail("missing-or-incomplete-observation"); break;
          }
        }
      }
      const evidence = ledger.finalize();
      return Object.freeze({ ...evidence,
        ok: evidence.ok && !failure,
        reason: failure ?? evidence.reason });
    },
  });
}

/** Page-side verdict waiters for the QA runner, bound strictly by
 * runId + seq + kind ("start" | "response"). A delayed verdict,
 * timer or abort from a previous run can never resolve a later
 * run's waiter, even at the same seq: every waiter removes its
 * timer and abort listener and deletes its entry on settle
 * (success, failure, timeout or abort). Duplicate waits fail
 * closed instead of replacing the pending waiter. */
export function createRunVerdictGate() {
  const waiters = new Map(); // key -> {runId, settle}
  const keyOf = (runId, seq, kind) => `${runId}\u0000${seq}\u0000${kind}`;
  return Object.freeze({
    wait(runId, seq, kind, { signal = null, timeoutMs = 10000 } = {}) {
      const key = keyOf(runId, seq, kind);
      if (!isNonEmptyString(runId) || !Number.isInteger(seq) ||
          (kind === "confirm" ? seq !== 0
            : seq < 1 || (kind !== "start" && kind !== "response")))
        return Promise.resolve({ ok: false, reason: "invalid-verdict-wait" });
      if (waiters.has(key))
        return Promise.resolve({ ok: false, reason: "duplicate-verdict-wait" });
      if (signal?.aborted)
        return Promise.resolve({ ok: false, reason: "aborted" });
      return new Promise(resolve => {
        const settle = verdict => {
          if (!waiters.delete(key)) return;
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          resolve(verdict);
        };
        const onAbort = () => settle({ ok: false, reason: "aborted" });
        const timer = setTimeout(
          () => settle({ ok: false, reason: "verdict-timeout" }), timeoutMs);
        waiters.set(key, { runId, settle });
        signal?.addEventListener?.("abort", onAbort, { once: true });
      });
    },
    resolve(runId, seq, kind, verdict) {
      const entry = waiters.get(keyOf(runId, seq, kind));
      if (!entry) return false; // stale/foreign verdict: never applied
      entry.settle(verdict);
      return true;
    },
    /** Settle every pending waiter of one run (stop/abort cleanup);
     * other runs' waiters are untouched. */
    rejectRun(runId, verdict = { ok: false, reason: "run-stopped" }) {
      let settled = 0;
      for (const entry of [...waiters.values()])
        if (entry.runId === runId) { entry.settle(verdict); settled += 1; }
      return settled;
    },
    pendingCount(runId = null) {
      if (runId === null) return waiters.size;
      return [...waiters.values()].filter(e => e.runId === runId).length;
    },
  });
}

/** Pre-send Fetch gate for the real acceptance runner (F1). The
 * runner grants a one-time start permit for an exact expected URL
 * only after the start verdict; Fetch.requestPaused must consume a
 * matching permit before Fetch.continueRequest, so an unknown URL,
 * an excess duplicate, a request without a permit, a dirty provider
 * request, or any provider request after close is failed before it
 * is sent and poisons the run. Page-origin traffic is limited to
 * the document, favicon, and known module GETs. */
export function createFetchStartGate(options) {
  const { expectedUrls, expectedCounts, providerOrigin, pageOrigin,
    moduleNames } = options ?? {};
  const expected = new Set(expectedUrls ?? []);
  const counts = new Map([...expected].map(u =>
    [u, expectedCounts?.[u] ?? 1]));
  const modules = new Set(moduleNames ?? []);
  let valid = expected.size > 0 && expected.size === (expectedUrls ?? []).length &&
    typeof providerOrigin === "string" && typeof pageOrigin === "string" &&
    [...counts.values()].every(n => Number.isInteger(n) && n >= 1 && n <= 10);
  let failure = valid ? null : "invalid-fetch-gate-options";
  let closed = false;
  const grantedSeqs = new Set();
  const grantedCounts = new Map();
  const permits = []; // {seq,url,consumed}
  let blocked = 0;
  const fail = reason => { if (!failure) failure = reason; return false; };
  return Object.freeze({
    get failure() { return failure; },
    get closed() { return closed; },
    grant(seq, url) {
      if (failure || closed) return false;
      if (!Number.isInteger(seq) || seq < 1 || grantedSeqs.has(seq) ||
          !expected.has(url) ||
          (grantedCounts.get(url) ?? 0) >= counts.get(url))
        return fail("fetch-start-permit-rejected");
      grantedSeqs.add(seq);
      grantedCounts.set(url, (grantedCounts.get(url) ?? 0) + 1);
      permits.push({ seq, url, consumed: false });
      return true;
    },
    decide(request) {
      const url = request?.url;
      const method = request?.method ?? "GET";
      const headerNames = Object.keys(request?.headers ?? {})
        .map(name => name.toLowerCase());
      const deny = reason => {
        blocked += 1;
        if (!failure) failure = reason;
        return Object.freeze({ allow: false, reason: failure });
      };
      if (url === "about:blank")
        return Object.freeze({ allow: true, reason: null });
      if (typeof url === "string" && url.startsWith(pageOrigin + "/")) {
        const path = url.slice(pageOrigin.length);
        const moduleName = path.startsWith("/modules/")
          ? path.slice("/modules/".length) : null;
        if (method === "GET" && (path === "/" || path === "/favicon.ico" ||
            (moduleName && modules.has(moduleName) &&
              !moduleName.includes("/"))))
          return Object.freeze({ allow: true, reason: null });
        return deny("page-request-rejected");
      }
      if (typeof url === "string" && url.startsWith(providerOrigin + "/")) {
        if (closed) return deny("provider-after-close");
        if (failure) return deny(failure);
        if (method !== "GET" || headerNames.includes("cookie") ||
            headerNames.includes("authorization"))
          return deny("provider-request-rejected");
        if (!expected.has(url)) return deny("provider-unknown-url");
        const permit = permits.find(p => !p.consumed && p.url === url);
        if (!permit) return deny("provider-without-start-permit");
        permit.consumed = true; // consumed before continueRequest
        return Object.freeze({ allow: true, reason: null, seq: permit.seq });
      }
      return deny("external-request-rejected");
    },
    close() { closed = true; },
    snapshot() {
      return Object.freeze({ failure, closed, blocked,
        granted: permits.length,
        consumed: permits.filter(p => p.consumed).length,
        outstanding: permits.filter(p => !p.consumed).length });
    },
  });
}

/** Reopen evidence comparison (F3, extended F8). Both sides are
 * aggregate inventories of the same storage-only save, taken in
 * different documents: the full meta record (profile, scope,
 * savedAt, declared resourceCount/totalBytes, plan/entries
 * digests, icon/rendering unverified), the meta key set, kind
 * counts, a digest over the sorted row key set, a digest over
 * every resource byte (key+kind+bytes), a digest over every meta
 * row, and one key/content digest per resource row. The declared
 * meta count/bytes are cross-checked against the actual rows on
 * BOTH sides, so a meta that disagrees with its own rows never
 * matches, and any missing field is a mismatch. Digests are
 * compared internally only; callers publish counts/bytes/verdicts,
 * never digest values. */
export function reopenEvidenceMatches(expected, actual) {
  const digest = value => typeof value === "string" &&
    /^[a-f0-9]{64}$/.test(value);
  const canonical = value => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]));
    return value;
  };
  const same = (a, b) =>
    JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  const sideOk = side => {
    if (!side || typeof side !== "object" || side.exists !== true)
      return false;
    if (side.metaCount !== 1 || !same(side.metaKeys, ["current"]))
      return false;
    const meta = side.meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta))
      return false;
    if (typeof meta.profileId !== "string" || !meta.profileId ||
        meta.scope !== "storage-only-v1" ||
        typeof meta.savedAt !== "string" || !meta.savedAt ||
        !Number.isSafeInteger(meta.resourceCount) ||
        meta.resourceCount < 1 ||
        !Number.isSafeInteger(meta.totalBytes) || meta.totalBytes < 1 ||
        !digest(meta.planDigest) || !digest(meta.entriesDigest) ||
        meta.iconReferenceCoverageVerified !== false ||
        meta.renderingVerified !== false)
      return false;
    // Flattened inventory fields must be present and agree with
    // the meta; the actual row count/bytes must agree with the
    // declared meta count/bytes on this side.
    if (side.profileId !== meta.profileId ||
        side.savedAt !== meta.savedAt || side.scope !== meta.scope ||
        side.iconReferenceCoverageVerified !== false ||
        side.renderingVerified !== false ||
        side.resourceCount !== meta.resourceCount ||
        side.storedBytes !== meta.totalBytes)
      return false;
    if (!digest(side.keyDigest) || !digest(side.contentDigest) ||
        !digest(side.metaDigest))
      return false;
    const kinds = side.kinds;
    if (!kinds || typeof kinds !== "object" || Array.isArray(kinds) ||
        !Object.values(kinds).every(n =>
          Number.isSafeInteger(n) && n >= 0) ||
        Object.values(kinds).reduce((a, n) => a + n, 0) !==
          side.resourceCount ||
        (kinds.glyph ?? 0) !== 0)
      return false;
    const rows = side.rowDigests;
    if (!Array.isArray(rows) || rows.length !== side.resourceCount)
      return false;
    const keys = rows.map(row => row?.key);
    if (keys.some(key => typeof key !== "string" || !key) ||
        new Set(keys).size !== keys.length ||
        rows.some(row => !digest(row?.digest)))
      return false;
    return true;
  };
  if (!sideOk(expected) || !sideOk(actual)) return false;
  // Every meta field (including any field beyond the required
  // set), every flattened field, kind counts, and every row
  // key/content digest must be identical across documents.
  if (!same(expected.meta, actual.meta)) return false;
  for (const field of ["profileId", "savedAt", "scope", "metaCount",
    "resourceCount", "storedBytes", "keyDigest", "contentDigest",
    "metaDigest"])
    if (expected[field] !== actual[field]) return false;
  if (!same(expected.metaKeys, actual.metaKeys) ||
      !same(expected.kinds, actual.kinds))
    return false;
  const rows = side => [...side.rowDigests]
    .sort((a, b) => a.key.localeCompare(b.key));
  return same(rows(expected), rows(actual));
}
