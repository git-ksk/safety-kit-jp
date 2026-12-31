import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyCdpNetworkEvent,
  cdpRequestObservation,
  createBrowserObservationLedger,
  createCdpObservationCorrelator,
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
