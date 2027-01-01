import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { describeOfflineVectorSaveConfirmation } from "../experiments/offline-map/offline-map-vector-confirm.mjs";
import { classifyBrowserCors, validateRealPreflight, expectedRealUrls, captureBrowserTransport }
  from "../experiments/offline-map/offline-map-vector-real-policy.mjs";
import * as acceptance from "../experiments/offline-map/offline-map-vector-acceptance.mjs";
import { existsSync } from "node:fs";

const plan = planOfflineMapTiles({lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13});
const origin = "https://example.invalid";
const destination = {provider: "OpenFreeMap", sends: "tile-coordinates"};
const gate = describeOfflineVectorSaveConfirmation({plan, estimatedBytes: 1000000, destination,
  confirmation: {radiusMeters: plan.radiusMeters, tileCount: plan.tileCount, estimatedBytes: 1000000,
    provider: "OpenFreeMap", planKey: JSON.stringify(plan)}});
assert.equal(gate.saveCandidate, true);
const now = Date.parse("2026-12-31T00:00:00.000Z");
const proof = {provider: "OpenFreeMap", profileId: "device-font-6.23.1-v1",
  planKey: gate.summary.planKey, origin, reviewedAt: new Date(now).toISOString(),
  termsUrl: "https://openfreemap.org/tos/", termsConfirmed: true, licensesConfirmed: true,
  corsWildcardConfirmed: true, webRefererConfirmed: true, urls: expectedRealUrls(plan)};
const valid = (p, where=origin) => validateRealPreflight(p, gate.canonicalPlan, gate.summary, where, now);

test("real preflight binds terms, licenses, CORS, exact profile / URL set / plan / origin and freshness", () => {
  assert.equal(valid(proof), true);
  for (const extra of [{termsConfirmed:false},{licensesConfirmed:false},
    {corsWildcardConfirmed:false},{webRefererConfirmed:false},
    {planKey:"different"}, {profileId:"other"}, {origin:"https://wrong.invalid"},
    {termsUrl:"https://wrong.invalid"}, {reviewedAt:"2026-12-29T00:00:00.000Z"},
    {urls:proof.urls.slice(1)}, {urls:[proof.urls[1], ...proof.urls.slice(1)]},
    {urls:[...proof.urls, "https://outside.invalid/"]}]) {
    assert.equal(valid({...proof,...extra}), false);
  }
  assert.equal(valid(null),false);
  assert.equal(valid({...proof, origin:"http://localhost"}, "http://localhost"),false);
  assert.equal(valid({...proof, origin:"https://tiles.openfreemap.org"}, "https://tiles.openfreemap.org"),false);
  assert.equal(proof.urls.length, plan.tileCount + 6);
});
test("real preflight rejects getter-backed and extra proof fields", () => {
  let calls = 0;
  const bad = {...proof};
  Object.defineProperty(bad, "termsConfirmed", {enumerable:true,get(){calls++;return true;}});
  assert.equal(valid(bad), false);
  assert.equal(calls,0);
  assert.equal(valid({...proof, unexpected:true}),false);
});
test("browser CORS success is not equivalent to visible raw wildcard", () => {
  assert.equal(classifyBrowserCors("cors", "*"), "wildcard-observed");
  assert.equal(classifyBrowserCors("cors", null), "cors-only");
  for (const args of [["cors","https://other.invalid"],["opaque",null],["basic","*"],["cors",""]])
    assert.equal(classifyBrowserCors(...args), "rejected");
});
test("no public factory brands a caller verdict channel (F2)", () => {
  assert.equal(captureBrowserTransport({}), null);
  // The generic API exposes no session factory and no phase-token
  // consume: caller input alone cannot mint real authority. The
  // witness module that branded arbitrary verdictChannels is gone;
  // real confirmation lives only in the non-distributed QA runner.
  assert.equal("createRealWitnessSession" in acceptance, false);
  assert.equal("bindRealWitnessSession" in acceptance, false);
  assert.equal("consumeOfflineVectorRealPhase" in acceptance, false);
  assert.equal(existsSync(new URL(
    "../experiments/offline-map/offline-map-vector-real-witness.mjs",
    import.meta.url)), false);
});
