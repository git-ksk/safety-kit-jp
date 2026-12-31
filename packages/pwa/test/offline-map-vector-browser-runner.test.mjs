import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyCdpNetworkEvent,
  cdpRequestObservation,
  createBrowserObservationLedger,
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
      headers: { "Access-Control-Allow-Origin": "*" } } }), true);
  assert.equal(applyCdpNetworkEvent(l, { method: "Network.loadingFinished",
    params: { requestId: "a" } }), false);
});

test("runner QA script is non-distributed and blocks non-loopback hosts", () => {
  const src = readFileSync(new URL("../qa/offline-map-browser-runner.mjs", import.meta.url), "utf8");
  assert.match(src, /host-resolver-rules=MAP \* ~NOTFOUND, EXCLUDE 127\.0\.0\.1/);
  assert.match(src, /not part of `npm test`/);
  assert.doesNotMatch(src, /tiles\.openfreemap\.org/);
});
