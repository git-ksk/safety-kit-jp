import assert from "node:assert/strict";
import test from "node:test";
import { createRealWitnessTransport }
  from "../experiments/offline-map/offline-map-vector-real-witness.mjs";

const url = path => `https://tiles.openfreemap.org${path}`;
const response = (status = 200, path = "/styles/liberty") => ({
  status, type: "cors", ok: status === 200, url: url(path),
  body: { cancelled: false, async cancel() { this.cancelled = true; } },
});
const corsOnly = () => "cors-only";

function gate({ witness, transport } = {}) {
  const events = [];
  const calls = [];
  const g = createRealWitnessTransport({
    transport: transport ?? (async u => { calls.push(u); return response(200, new URL(u).pathname); }),
    cors: corsOnly,
    witness: witness ?? (async event => { events.push(event); return { ok: true }; }),
    timeoutMs: 200,
  });
  return { g, events, calls };
}

test("real witness: gated responses report wildcard only after verdict", async () => {
  const { g, events, calls } = gate();
  const res = await g.transport(url("/styles/liberty"), {});
  assert.equal(g.cors(res), "wildcard-observed");
  assert.equal(g.cors(response()), "cors-only"); // unwitnessed stays cors-only
  assert.equal(g.cors(res), "cors-only"); // mark is single-use
  assert.deepEqual(events.map(e => e.phase), ["start", "response"]);
  assert.deepEqual(calls, [url("/styles/liberty")]);
  assert.deepEqual(await g.confirm(1), { ok: true, reason: null });
  assert.equal(events.at(-1).phase, "confirm");
  await assert.rejects(g.transport(url("/planet"), {}), /witness-closed/);
  assert.equal(calls.length, 1);
});

test("real witness: start rejection prevents the fetch entirely", async () => {
  const { g, calls } = gate({
    witness: async event => event.phase === "start"
      ? { ok: false, reason: "observation-failed" } : { ok: true },
  });
  await assert.rejects(g.transport(url("/styles/liberty"), {}),
    /observation-failed/);
  assert.equal(calls.length, 0);
  // Sticky: a later fetch does not start either.
  await assert.rejects(g.transport(url("/planet"), {}), /observation-failed/);
  assert.equal(calls.length, 0);
  assert.equal((await g.confirm(0)).ok, false);
});

test("real witness: response rejection cancels body and stops later fetches", async () => {
  const bodies = [];
  const { g, calls } = gate({
    transport: async u => { calls.push(u); const r = response(); bodies.push(r); return r; },
    witness: async event => event.phase === "response"
      ? { ok: false, reason: "raw-cors-unverified" } : { ok: true },
  });
  await assert.rejects(g.transport(url("/styles/liberty"), {}),
    /raw-cors-unverified/);
  assert.equal(bodies[0].body.cancelled, true);
  await assert.rejects(g.transport(url("/planet"), {}), /raw-cors-unverified/);
  assert.deepEqual(calls, [url("/styles/liberty")]);
});

test("real witness: non-provider URL never reaches transport or witness", async () => {
  const { g, events, calls } = gate();
  await assert.rejects(g.transport("https://example.com/styles/liberty", {}),
    /witness-url-rejected/);
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);
});

test("real witness: witness timeout fails closed", async () => {
  const { g, calls } = gate({ witness: () => new Promise(() => {}) });
  await assert.rejects(g.transport(url("/styles/liberty"), {}),
    /witness-timeout/);
  assert.equal(calls.length, 0);
});

test("real witness: transport failure is reported and stays sticky", async () => {
  const { g, events, calls } = gate({
    transport: async u => { calls.push(u); throw new Error("network down"); },
  });
  await assert.rejects(g.transport(url("/styles/liberty"), {}), /network down/);
  assert.deepEqual(events.map(e => [e.phase, e.readable]),
    [["start", undefined], ["response", false]]);
  await assert.rejects(g.transport(url("/planet"), {}), /transport-failed/);
  assert.equal(calls.length, 1);
});

test("real witness: confirm requires exact count and witness approval", async () => {
  const { g } = gate();
  await g.transport(url("/styles/liberty"), {});
  assert.deepEqual(await g.confirm(2),
    { ok: false, reason: "witness-count-mismatch" });

  const denied = gate({
    witness: async event => event.phase === "confirm"
      ? { ok: false, reason: "ledger-incomplete" } : { ok: true },
  });
  await denied.g.transport(url("/styles/liberty"), {});
  assert.deepEqual(await denied.g.confirm(1),
    { ok: false, reason: "ledger-incomplete" });
  await assert.rejects(denied.g.transport(url("/planet"), {}),
    /ledger-incomplete/);
});

test("real witness: fetch starts are serialized through the header verdict", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const { g } = gate({
    transport: async u => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlight -= 1;
      return response(200, new URL(u).pathname);
    },
  });
  await Promise.all([
    g.transport(url("/styles/liberty"), {}),
    g.transport(url("/planet"), {}),
    g.transport(url("/sprites/ofm_f384/ofm.json"), {}),
  ]);
  assert.equal(maxInFlight, 1);
  assert.equal(g.stats().completed, 3);
  assert.deepEqual(await g.confirm(3), { ok: true, reason: null });
});

test("real witness: rejected platform CORS is never upgraded", async () => {
  const g = createRealWitnessTransport({
    transport: async () => response(),
    cors: () => "rejected",
    witness: async () => ({ ok: true }),
  });
  await assert.rejects(g.transport(url("/styles/liberty"), {}),
    /witness-response-mismatch/);
});
