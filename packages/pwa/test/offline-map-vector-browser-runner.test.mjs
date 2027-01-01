import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyCdpNetworkEvent,
  cdpRequestObservation,
  createBrowserObservationLedger,
  createCdpObservationCorrelator,
  createFetchStartGate,
  createRunVerdictGate,
  reopenEvidenceMatches,
} from "../experiments/offline-map/offline-map-vector-browser-runner.mjs";

const origin = "https://runner.example";
const urls = ["https://tiles.example/style.json", "https://tiles.example/12/1/2.pbf"];
const ledger = () => createBrowserObservationLedger({
  runId: "run-1", planKey: "plan-1", generation: "gen-1", origin, expectedUrls: urls,
});
const req = (l, id, url, referer = origin + "/") =>
  l.observeRequest({ requestId: id, url, referer });
const res = (l, id, rawAcao = "*", status = 200) =>
  l.observeResponse({ requestId: id, status, rawAcao, responseType: "cors" });

test("complete run binds run/plan/generation and omits raw URLs", () => {
  const l = ledger();
  assert.equal(req(l, "a", urls[0]), true);
  assert.equal(req(l, "b", urls[1]), true);
  assert.equal(res(l, "a"), true);
  assert.equal(res(l, "b"), true);
  const e = l.finalize();
  assert.equal(e.ok, true);
  assert.equal(e.observedResponses, 2);
  assert.equal(e.rawCorsWildcardResponses, 2);
  assert.equal(JSON.stringify(e).includes("tiles.example"), false);
});

test("referer mismatch, raw CORS invisible/mismatch, missing and duplicates fail closed", () => {
  let l = ledger();
  assert.equal(req(l, "a", urls[0], origin + "/page?x=1"), false);
  assert.equal(l.finalize().reason, "referer-mismatch");
  assert.equal(req(l, "b", urls[1]), false, "sealed ledger cannot be repaired");

  l = ledger(); req(l, "a", urls[0]);
  assert.equal(res(l, "a", null), false);
  assert.equal(l.finalize().reason, "raw-cors-unverified");

  l = ledger(); req(l, "a", urls[0]);
  assert.equal(res(l, "a", origin), false);

  l = ledger(); req(l, "a", urls[0]); res(l, "a");
  assert.equal(l.finalize().reason, "missing-resources");

  l = ledger(); req(l, "a", urls[0]);
  assert.equal(req(l, "a", urls[1]), false);
  l = ledger(); req(l, "a", urls[0]);
  assert.equal(req(l, "b", urls[0]), false);
  l = ledger();
  assert.equal(req(l, "a", "https://evil.example/x"), false);
  l = ledger(); req(l, "a", urls[0]);
  assert.equal(res(l, "a", "*", 500), false);
  l = ledger();
  assert.equal(res(l, "nope"), false);
});

test("invalid ledger options fail closed", () => {
  for (const opts of [
    { runId: "", planKey: "p", generation: "g", origin, expectedUrls: urls },
    { runId: "r", planKey: "p", generation: "g", origin: "http://runner.example", expectedUrls: urls },
    { runId: "r", planKey: "p", generation: "g", origin, expectedUrls: [urls[0], urls[0]] },
    { runId: "r", planKey: "p", generation: "g", origin, expectedUrls: [] },
  ]) assert.equal(createBrowserObservationLedger(opts).finalize().ok, false);
});

test("CDP extra-info events pair by requestId and feed raw headers", () => {
  const l = ledger();
  const requestEvent = { method: "Network.requestWillBeSent",
    params: { requestId: "a", request: { url: urls[0] } } };
  const extra = { method: "Network.requestWillBeSentExtraInfo",
    params: { requestId: "a", headers: { Referer: origin + "/" } } };
  assert.deepEqual(cdpRequestObservation(requestEvent, extra),
    { requestId: "a", url: urls[0], referer: origin + "/" });
  assert.equal(cdpRequestObservation(requestEvent,
    { params: { requestId: "other", headers: {} } }), null);
  assert.equal(l.observeRequest(cdpRequestObservation(requestEvent, extra)), true);
  assert.equal(applyCdpNetworkEvent(l, { method: "Network.responseReceivedExtraInfo",
    params: { requestId: "a", statusCode: 200,
      headers: { "Access-Control-Allow-Origin": "*" } } }, "cors"), true);
  // responseType is never fabricated: missing/basic must not pass.
  const l2 = ledger(); req(l2, "a", urls[0]);
  assert.equal(applyCdpNetworkEvent(l2, { method: "Network.responseReceivedExtraInfo",
    params: { requestId: "a", statusCode: 200,
      headers: { "Access-Control-Allow-Origin": "*" } } }), false);
  const l3 = ledger(); req(l3, "a", urls[0]);
  assert.equal(applyCdpNetworkEvent(l3, { method: "Network.responseReceivedExtraInfo",
    params: { requestId: "a", statusCode: 200,
      headers: { "Access-Control-Allow-Origin": "*" } } }, "basic"), false);
  assert.equal(applyCdpNetworkEvent(l, { method: "Network.loadingFinished",
    params: { requestId: "a" } }), false);
});

test("runner QA script is non-distributed and blocks non-loopback hosts", () => {
  const src = readFileSync(new URL("../qa/offline-map-browser-runner.mjs", import.meta.url), "utf8");
  assert.match(src, /host-resolver-rules=MAP \* ~NOTFOUND, EXCLUDE 127\.0\.0\.1/);
  // TLS verification is pinned to the fixture certificate, never disabled.
  assert.doesNotMatch(src, /--ignore-certificate-errors"/);
  assert.match(src, /ignore-certificate-errors-spki-list/);
  assert.match(src, /not part of `npm test`/);
  // Provider URLs appear only as fixture keys rewritten to the
  // loopback resource origin; Fetch interception allows only the
  // two fixture origins.
  assert.match(src, /resourceOrigin \+ new URL\(providerUrl\)\.pathname/);
  assert.match(src, /Fetch\.failRequest/);
  assert.match(src, /acquireAndStoreOfflineVectorBundle/);
});

const pageOrigin = origin;
function correlator() {
  return createCdpObservationCorrelator({
    ledger: ledger(), sessionId: "s1", pageOrigin, expectedUrls: urls });
}
const ev = (method, params, sessionId = "s1") => ({ method, params, sessionId });
const reqEv = (id, url, extra = {}) => ev("Network.requestWillBeSent",
  { requestId: id, type: "Fetch", request: { url }, ...extra });
const reqX = (id, referer = origin + "/") => ev("Network.requestWillBeSentExtraInfo",
  { requestId: id, headers: { Referer: referer } });
const resEv = (id, url, status = 200) => ev("Network.responseReceived",
  { requestId: id, type: "Fetch", response: { url, status } });
const resX = (id, acao = "*", statusCode = 200) => ev("Network.responseReceivedExtraInfo",
  { requestId: id, statusCode, headers: acao === null ? {} : { "Access-Control-Allow-Origin": acao } });
const platform = (url, responseType = "cors", status = 200) => ({ url, status, responseType });

test("correlator accepts both CDP arrival orders and known non-resource traffic", () => {
  for (const reverse of [false, true]) {
    const c = correlator();
    // Navigation + favicon are known non-resource traffic.
    assert.equal(c.ingest(reqEv("nav", origin + "/", { type: "Document" })), true);
    assert.equal(c.ingest(resX("nav")), true);
    assert.equal(c.ingest(reqEv("fav", origin + "/favicon.ico", { type: "Other" })), true);
    urls.forEach((url, i) => {
      const id = "r" + i;
      const events = [reqEv(id, url), reqX(id), resEv(id, url), resX(id)];
      if (reverse) events.reverse();
      for (const e of events) assert.equal(c.ingest(e), true);
      assert.equal(c.cdpComplete(url), true);
      assert.equal(c.observePlatform(platform(url)), true);
    });
    assert.equal(c.finalize().ok, true);
    // Late resource events after close are rejected.
    assert.equal(c.ingest(reqEv("late", urls[0])), false);
  }
});

test("correlator rejects unknown, redirect, duplicate, missing and type mismatch", () => {
  let c = correlator();
  assert.equal(c.ingest(reqEv("x", "https://evil.example/x")), false);
  assert.equal(c.finalize().reason, "unknown-resource-request");

  c = correlator();
  assert.equal(c.ingest(reqEv("a", urls[0], { redirectResponse: { status: 302 } })), false);
  assert.equal(c.failure, "redirect-not-allowed");

  c = correlator();
  c.ingest(reqEv("a", urls[0])); c.ingest(reqX("a")); c.ingest(resEv("a", urls[0], 302));
  assert.equal(c.failure, "redirect-not-allowed");

  c = correlator();
  c.ingest(reqEv("a", urls[0]));
  assert.equal(c.ingest(reqEv("b", urls[0])), false);
  assert.equal(c.failure, "duplicate-resource-request");

  c = correlator();
  c.ingest(reqEv("a", urls[0])); c.ingest(reqX("a"));
  assert.equal(c.ingest(reqX("a")), false);

  // Missing second resource: finalize fails closed.
  c = correlator();
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a")]) c.ingest(e);
  c.observePlatform(platform(urls[0]));
  assert.equal(c.finalize().ok, false);

  // Actual platform type basic (same-origin) must not be upgraded to cors.
  c = correlator();
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a")]) c.ingest(e);
  assert.equal(c.observePlatform(platform(urls[0], "basic")), false);
  assert.equal(c.finalize().ok, false);

  // Raw ACAO missing: ledger rejects even though browser read it.
  c = correlator();
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a", null)]) c.ingest(e);
  assert.equal(c.rawAcao(urls[0]), null);
  assert.equal(c.observePlatform(platform(urls[0])), false);

  // Wrong session events are ignored, not counted.
  c = correlator();
  assert.equal(c.ingest(reqEv("a", urls[0], {} ) && ev("Network.requestWillBeSent",
    { requestId: "a", type: "Fetch", request: { url: urls[0] } }, "other")), false);
  assert.equal(c.failure, null);
});

test("ledger and correlator bind repeated expected URL by count", () => {
  const counts = { [urls[0]]: 2 };
  const l = createBrowserObservationLedger({
    runId: "run-1", planKey: "plan-1", generation: "gen-1",
    origin, expectedUrls: urls, expectedCounts: counts });
  const c = createCdpObservationCorrelator({
    ledger: l, sessionId: "s1", pageOrigin, expectedUrls: urls, expectedCounts: counts });
  for (const [id, url] of [["a", urls[0]], ["b", urls[0]], ["d", urls[1]]]) {
    for (const e of [reqEv(id, url), reqX(id), resEv(id, url), resX(id)])
      assert.equal(c.ingest(e), true);
    assert.equal(c.observePlatform(platform(url)), true);
  }
  const e = c.finalize();
  assert.equal(e.ok, true);
  assert.equal(e.expectedCount, 3);
  assert.equal(e.observedResponses, 3);
});

test("correlator failure is irreversible and reverse events are rechecked", () => {
  // Unknown request first, then a fully normal resource: still rejected.
  let c = correlator();
  assert.equal(c.ingest(reqEv("x", "https://evil.example/x")), false);
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a")])
    assert.equal(c.ingest(e), false);
  assert.equal(c.observePlatform(platform(urls[0])), false);
  assert.equal(c.finalize().reason, "unknown-resource-request");

  // Redirect / frame mismatch also poison the run permanently.
  for (const poison of [
    c2 => c2.ingest(reqEv("a", urls[0], { redirectResponse: { status: 302 } })),
    c2 => { c2.ingest(ev("Network.requestWillBeSent",
      { requestId: "a", frameId: "f1", type: "Fetch", request: { url: urls[0] } }));
      return c2.ingest(ev("Network.responseReceived",
        { requestId: "a", frameId: "f2", type: "Fetch",
          response: { url: urls[0], status: 200 } })); },
  ]) {
    c = correlator();
    assert.equal(poison(c), false);
    assert.equal(c.observePlatform(platform(urls[0])), false);
    assert.equal(c.finalize().ok, false);
  }

  // Reverse-order responseReceived with an unexpected URL.
  c = correlator();
  assert.equal(c.ingest(resEv("a", "https://evil.example/x")), false);
  assert.equal(c.failure, "unknown-resource-request");

  // Reverse-order response, then request for a different expected URL.
  c = correlator();
  assert.equal(c.ingest(resEv("a", urls[1])), true);
  assert.equal(c.ingest(reqEv("a", urls[0])), false);
  assert.equal(c.failure, "request-url-mismatch");
  assert.equal(c.ingest(reqX("a")), false);
  assert.equal(c.finalize().ok, false);

  // Raw extra-info status must match response/platform status.
  c = correlator();
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a", "*", 201)])
    c.ingest(e);
  assert.equal(c.observePlatform(platform(urls[0])), false);
  assert.equal(c.failure, "platform-status-mismatch");
});

test("confirmComplete proves pre-save completeness without time waits", () => {
  const feedAll = c => {
    urls.forEach((url, i) => {
      const id = "r" + i;
      for (const e of [reqEv(id, url), reqX(id), resEv(id, url), resX(id)])
        assert.equal(c.ingest(e), true);
      assert.equal(c.observePlatform(platform(url)), true);
    });
  };
  // Complete: confirmation binds exact counts and seals the run.
  let c = correlator();
  assert.equal(c.mayStart(), true);
  feedAll(c);
  const confirmed = c.confirmComplete();
  assert.deepEqual({ ok: confirmed.ok, expected: confirmed.expectedCount,
    observed: confirmed.observedResponses },
    { ok: true, expected: 2, observed: 2 });
  assert.equal(c.confirmComplete(), confirmed, "confirmation is stable");
  assert.equal(c.mayStart(), false);
  assert.equal(c.closed, true, "confirmation ends observation");
  // Delayed events after the close (e.g. arriving while the
  // success verdict is being sent or during the save) are not
  // accepted and cannot change the sealed snapshot or evidence.
  assert.equal(c.ingest(reqEv("late", urls[0])), false);
  assert.equal(c.ingest(reqEv("late-unknown", "https://evil.example/x")), false);
  assert.equal(c.observePlatform(platform(urls[0])), false);
  assert.equal(c.failure, null);
  const sealed = c.finalize();
  assert.equal(sealed.ok, true);
  assert.equal(sealed.observedRequests, 2);
  assert.equal(sealed.observedResponses, 2);

  // The same anomaly before the close fails confirmation, so it
  // is detected before any save and no snapshot is sealed.
  c = correlator();
  feedAll(c);
  assert.equal(c.ingest(reqEv("boundary", "https://evil.example/x")), false);
  assert.equal(c.confirmComplete().ok, false);
  assert.equal(c.confirmComplete().reason, "unknown-resource-request");
  assert.equal(c.mayStart(), false);
  assert.equal(c.finalize().ok, false);

  // Missing platform observation: confirmation fails irreversibly,
  // even if the missing piece arrives afterwards.
  c = correlator();
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a")])
    c.ingest(e);
  c.observePlatform(platform(urls[0]));
  for (const e of [reqEv("b", urls[1]), reqX("b"), resEv("b", urls[1]), resX("b")])
    c.ingest(e);
  assert.equal(c.confirmComplete().ok, false);
  assert.equal(c.observePlatform(platform(urls[1])), false);
  assert.equal(c.mayStart(), false);
  assert.equal(c.finalize().ok, false);

  // Anomaly recorded between verdicts blocks the next start.
  c = correlator();
  for (const e of [reqEv("a", urls[0]), reqX("a"), resEv("a", urls[0]), resX("a")])
    c.ingest(e);
  assert.equal(c.observePlatform(platform(urls[0])), true);
  assert.equal(c.mayStart(), true);
  assert.equal(c.ingest(reqEv("x", "https://evil.example/x")), false);
  assert.equal(c.mayStart(), false);
  assert.equal(c.confirmComplete().ok, false);
});

test("verdict gate binds runId+seq+kind and cleans up timers/listeners", async () => {
  const gate = createRunVerdictGate();
  // Same seq in two runs: resolving run A never settles run B.
  const a = gate.wait("run-a", 1, "response", { timeoutMs: 1000 });
  const b = gate.wait("run-b", 1, "response", { timeoutMs: 1000 });
  assert.equal(gate.resolve("run-a", 1, "start", { ok: true }), false,
    "kind must match");
  assert.equal(gate.resolve("run-a", 1, "response", { ok: true }), true);
  assert.deepEqual(await a, { ok: true });
  assert.equal(gate.pendingCount("run-a"), 0);
  assert.equal(gate.pendingCount("run-b"), 1);
  // Duplicate wait fails closed without replacing the waiter.
  assert.equal((await gate.wait("run-b", 1, "response")).reason,
    "duplicate-verdict-wait");
  assert.equal(gate.pendingCount("run-b"), 1);
  // rejectRun settles only that run.
  assert.equal(gate.rejectRun("run-b"), 1);
  assert.equal((await b).reason, "run-stopped");
  assert.equal(gate.pendingCount(), 0);

  // Timeout removes the waiter; a late verdict is refused and the
  // next run at the same seq starts clean.
  const timed = gate.wait("run-a", 1, "response", { timeoutMs: 20 });
  assert.equal((await timed).reason, "verdict-timeout");
  assert.equal(gate.pendingCount(), 0);
  assert.equal(gate.resolve("run-a", 1, "response", { ok: true }), false);
  const next = gate.wait("run-b", 1, "response", { timeoutMs: 1000 });
  assert.equal(gate.resolve("run-a", 1, "response", { ok: true }), false,
    "stale run verdict must not settle the new run");
  assert.equal(gate.pendingCount("run-b"), 1);
  assert.equal(gate.resolve("run-b", 1, "response", { ok: true }), true);
  assert.deepEqual(await next, { ok: true });

  // Abort settles and cleans up; an already-aborted signal and an
  // invalid wait fail closed immediately.
  const controller = new AbortController();
  const aborted = gate.wait("run-c", 2, "start",
    { signal: controller.signal, timeoutMs: 1000 });
  controller.abort();
  assert.equal((await aborted).reason, "aborted");
  assert.equal(gate.pendingCount(), 0);
  assert.equal((await gate.wait("run-c", 3, "start",
    { signal: controller.signal })).reason, "aborted");
  assert.equal((await gate.wait("", 1, "start")).reason, "invalid-verdict-wait");
  assert.equal(gate.pendingCount(), 0);
});

test("fetch start gate: exact permit consumed pre-send, negatives never arrive", () => {
  const providerOrigin = "https://tiles.example";
  const style = providerOrigin + "/styles/liberty";
  const tile = providerOrigin + "/12/1/2.pbf";
  const mk = () => createFetchStartGate({
    expectedUrls: [style, tile], expectedCounts: { [style]: 2 },
    providerOrigin, pageOrigin: origin,
    moduleNames: ["offline-map-plan.mjs"],
  });
  // Simulated server arrivals: only an allowed decision is sent.
  const arrivals = [];
  const send = (gate, request) => {
    const d = gate.decide(request);
    if (d.allow && request.url.startsWith(providerOrigin))
      arrivals.push(request.url);
    return d;
  };
  let g = mk();
  assert.equal(send(g, { url: origin + "/", method: "GET" }).allow, true);
  assert.equal(send(g, { url: origin + "/modules/offline-map-plan.mjs",
    method: "GET" }).allow, true);
  assert.equal(g.grant(1, style), true);
  assert.equal(send(g, { url: style, method: "GET", headers: {} }).allow, true);
  assert.equal(g.grant(2, style), true);
  assert.equal(send(g, { url: style, method: "GET", headers: {} }).allow, true);
  assert.equal(g.grant(3, tile), true);
  assert.equal(send(g, { url: tile, method: "GET", headers: {} }).allow, true);
  assert.deepEqual(arrivals, [style, style, tile]);
  assert.deepEqual(g.snapshot(), { failure: null, closed: false,
    blocked: 0, granted: 3, consumed: 3, outstanding: 0 });
  // Excess duplicate permit is refused and poisons the run.
  assert.equal(g.grant(4, style), false);
  assert.equal(g.failure, "fetch-start-permit-rejected");

  // No permit: blocked pre-send, zero arrivals, run poisoned.
  g = mk(); arrivals.length = 0;
  assert.equal(send(g, { url: style, method: "GET", headers: {} }).allow, false);
  assert.deepEqual(arrivals, []);
  assert.equal(g.failure, "provider-without-start-permit");
  // A later grant cannot repair the poisoned run.
  assert.equal(g.grant(1, style), false);

  // Unknown provider URL, dirty request, external, excess duplicate
  // send, and after-close each block pre-send with zero arrivals.
  for (const [setup, request, reason] of [
    [g2 => g2.grant(1, style),
      { url: providerOrigin + "/unknown", method: "GET", headers: {} },
      "provider-unknown-url"],
    [g2 => g2.grant(1, style),
      { url: style, method: "GET", headers: { Cookie: "x=1" } },
      "provider-request-rejected"],
    [g2 => g2.grant(1, style),
      { url: "https://evil.example/x", method: "GET", headers: {} },
      "external-request-rejected"],
    [g2 => { g2.grant(1, tile); send(g2, { url: tile, method: "GET",
        headers: {} }); arrivals.length = 0; },
      { url: tile, method: "GET", headers: {} },
      "provider-without-start-permit"],
    [g2 => { g2.grant(1, style); g2.close(); },
      { url: style, method: "GET", headers: {} },
      "provider-after-close"],
  ]) {
    g = mk(); arrivals.length = 0; setup(g);
    assert.equal(send(g, request).allow, false, reason);
    assert.deepEqual(arrivals, [], reason);
    assert.equal(g.failure, reason);
  }
});

test("reopen evidence: full meta, row digests, count/bytes cross-check", () => {
  const hex = ch => ch.repeat(64);
  const meta = { profileId: "device-font-6.23.1-v1",
    scope: "storage-only-v1", savedAt: "2027-01-01T00:00:00.000Z",
    resourceCount: 6, totalBytes: 1234, planDigest: hex("a"),
    entriesDigest: hex("b"), iconReferenceCoverageVerified: false,
    renderingVerified: false };
  const base = { exists: true, metaCount: 1, metaKeys: ["current"],
    meta, profileId: meta.profileId, savedAt: meta.savedAt,
    scope: meta.scope, iconReferenceCoverageVerified: false,
    renderingVerified: false, resourceCount: 6, storedBytes: 1234,
    kinds: { style: 1, sprite: 4, tile: 1 },
    keyDigest: hex("c"), contentDigest: hex("d"), metaDigest: hex("e"),
    rowDigests: ["style:liberty", "sprite:ofm.json", "sprite:ofm.png",
      "sprite:ofm@2x.json", "sprite:ofm@2x.png", "tile:12/1/2"]
      .map((key, i) => ({ key, digest: hex(String(i + 1)) })) };
  const clone = () => structuredClone(base);
  assert.equal(reopenEvidenceMatches(base, clone()), true);
  // Row order is not evidence; the sorted key/digest set is.
  const reordered = clone();
  reordered.rowDigests.reverse();
  assert.equal(reopenEvidenceMatches(base, reordered), true);

  const mutations = [
    // Every meta field mutated or missing on the actual side.
    ...Object.keys(meta).flatMap(field => [
      [`meta.${field} mutated`, side => {
        side.meta[field] = typeof meta[field] === "number"
          ? meta[field] + 1
          : typeof meta[field] === "boolean" ? true : meta[field] + "x";
      }],
      [`meta.${field} missing`, side => { delete side.meta[field]; }],
    ]),
    ["meta extra field", side => { side.meta.extra = 1; }],
    ["meta missing", side => { delete side.meta; }],
    ["scope not storage-only", side => {
      side.meta.scope = side.scope = "strict"; }],
    ["icon coverage claimed", side => {
      side.meta.iconReferenceCoverageVerified = true;
      side.iconReferenceCoverageVerified = true; }],
    ["rendering claimed", side => {
      side.meta.renderingVerified = true;
      side.renderingVerified = true; }],
    ["planDigest not a digest", side => {
      side.meta.planDigest = "not-a-digest"; }],
    ["entriesDigest uppercase", side => {
      side.meta.entriesDigest = hex("B"); }],
    // Flattened fields mutated or missing.
    ...["profileId", "savedAt", "scope", "resourceCount",
      "storedBytes", "keyDigest", "contentDigest", "metaDigest",
      "metaCount", "metaKeys", "kinds", "rowDigests", "exists"]
      .flatMap(field => [
        [`${field} mutated`, side => {
          side[field] = Array.isArray(base[field]) ? []
            : typeof base[field] === "number" ? base[field] + 1
            : typeof base[field] === "boolean" ? false
            : base[field] + "x";
        }],
        [`${field} missing`, side => { delete side[field]; }],
      ]),
    ["metaKeys wrong key", side => { side.metaKeys = ["other"]; }],
    ["keyDigest not a digest", side => { side.keyDigest = "aa"; }],
    ["contentDigest same-size byte change", side => {
      side.contentDigest = hex("f"); }],
    ["metaDigest changed", side => { side.metaDigest = hex("f"); }],
    // Meta count/bytes inconsistent with the actual rows, even
    // when both sides would carry the same inconsistency.
    ["meta resourceCount vs rows", side => {
      side.meta.resourceCount = 7; }],
    ["meta totalBytes vs rows", side => { side.meta.totalBytes = 1235; }],
    ["rows vs meta resourceCount", side => { side.resourceCount = 5; }],
    ["rows vs meta totalBytes", side => { side.storedBytes = 1233; }],
    ["kinds sum vs resourceCount", side => {
      side.kinds = { style: 1, sprite: 4 }; }],
    ["kinds glyph present", side => {
      side.kinds = { style: 1, sprite: 3, tile: 1, glyph: 1 }; }],
    ["kinds glyph zero added", side => {
      side.kinds = { ...base.kinds, glyph: 0 }; }],
    // Per-row key/content digests.
    ["row digest changed", side => {
      side.rowDigests[0].digest = hex("f"); }],
    ["row key swapped", side => {
      side.rowDigests[0].key = "style:other"; }],
    ["row digest missing", side => {
      delete side.rowDigests[0].digest; }],
    ["row key missing", side => { delete side.rowDigests[0].key; }],
    ["row digests short", side => { side.rowDigests.pop(); }],
    ["row digests duplicated key", side => {
      side.rowDigests[1].key = side.rowDigests[0].key; }],
    ["row digest not a digest", side => {
      side.rowDigests[0].digest = "zz"; }],
  ];
  for (const [name, mutate] of mutations) {
    const actual = clone();
    mutate(actual);
    assert.equal(reopenEvidenceMatches(base, actual), false, name);
    // The same defect on the expected side is also a mismatch:
    // neither side is trusted as the reference.
    const expected = clone();
    mutate(expected);
    assert.equal(reopenEvidenceMatches(expected, clone()), false,
      `expected side: ${name}`);
  }
  // Internally consistent but different saves never match.
  const other = clone();
  other.meta.savedAt = other.savedAt = "2027-01-01T00:00:01.000Z";
  assert.equal(reopenEvidenceMatches(base, other), false);
  assert.equal(reopenEvidenceMatches(base, null), false);
  assert.equal(reopenEvidenceMatches(null, clone()), false);
});
