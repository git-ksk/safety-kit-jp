import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  BASEMAP_LIMITS,
  basemapTileUrl,
  createBasemapSession,
  planBasemapTiles,
} from "../public/basemap.js";

const tile = (x, y = 0, z = 15) => ({ z, x, y });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test("basemap slice 1: tile URL and planning stay inside adopted bounds", () => {
  assert.equal(basemapTileUrl(tile(29000, 12900)),
    "https://cyberjapandata.gsi.go.jp/xyz/pale/15/29000/12900.png");
  assert.throws(() => basemapTileUrl(tile(0, 0, 11)), RangeError);
  assert.throws(() => basemapTileUrl(tile(0, 0, 19)), RangeError);
  assert.throws(() => basemapTileUrl(tile(2 ** 15)), RangeError);
  assert.throws(() => basemapTileUrl({ z: 15, x: 1.5, y: 0 }), RangeError);

  const tiles = planBasemapTiles({ lat: 35.4657, lon: 139.6223, zoom: 15, widthPx: 768, heightPx: 480 });
  assert.ok(tiles.length >= 1 && tiles.length <= BASEMAP_LIMITS.maxTilesPerView);
  assert.ok(tiles.every((t) => t.z === 15));
  // Yokohama station area is inside the planned view.
  assert.ok(tiles.some((t) => t.x === 29093 && t.y === 12927), JSON.stringify(tiles));
  assert.throws(() => planBasemapTiles({ lat: 91, lon: 139, zoom: 15, widthPx: 256, heightPx: 256 }), RangeError);
  assert.throws(() => planBasemapTiles({ lat: 35, lon: 139, zoom: 15, widthPx: 769, heightPx: 256 }), RangeError);
  assert.throws(() => planBasemapTiles({ lat: 35, lon: Number.NaN, zoom: 15, widthPx: 256, heightPx: 256 }), RangeError);
});

test("basemap slice 1: concurrency is capped at 2 and failures are partial", async () => {
  let active = 0, peak = 0;
  const gates = [];
  const session = createBasemapSession({
    now: () => 0,
    fetchTile: async (t) => {
      active += 1; peak = Math.max(peak, active);
      const gate = deferred(); gates.push(gate);
      try { return await gate.promise; } finally { active -= 1; }
    },
  });
  const view = session.showView([tile(1), tile(2), tile(3), tile(4)]);
  await new Promise((r) => setImmediate(r));
  assert.equal(peak, 2);
  gates[0].resolve("a"); gates[1].reject(new Error("mock 404"));
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 4);
  gates[2].resolve("c"); gates[3].resolve("d");
  const result = await view;
  assert.equal(result.state, "partial");
  assert.deepEqual(result.results.map((r) => r.ok), [true, false, true, true]);
  assert.equal(session.starts, 4);
});

test("basemap slice 1: view interval, session cap and close do not reset", async () => {
  let at = 1000;
  const fetched = [];
  const session = createBasemapSession({
    now: () => at,
    fetchTile: async (t) => { fetched.push(t); return "ok"; },
  });
  assert.equal((await session.showView([tile(1)])).state, "ok");
  at += 1999;
  const soon = await session.showView([tile(2)]);
  assert.equal(soon.state, "too-soon");
  assert.equal(soon.retryAfterMs, 1);
  assert.equal(fetched.length, 1);
  session.close();
  at += 1;
  assert.equal((await session.showView([tile(2)])).state, "ok");
  // Fill the session cap: 62 more starts allowed, then hard stop.
  for (let i = 0; i < 6; i += 1) {
    at += 2000;
    const tiles = Array.from({ length: 12 }, (_, k) => tile(100 + i * 12 + k));
    await session.showView(tiles);
  }
  assert.equal(session.starts, BASEMAP_LIMITS.maxSessionStarts);
  at += 2000;
  const capped = await session.showView([tile(999)]);
  assert.equal(capped.state, "limit-reached");
  assert.equal(capped.skipped.length, 1);
  assert.equal(session.starts, BASEMAP_LIMITS.maxSessionStarts);
});

test("basemap slice 1: superseded view aborts and discards late results", async () => {
  let at = 0;
  const gates = [];
  const signals = [];
  const session = createBasemapSession({
    now: () => at,
    fetchTile: (t, signal) => {
      signals.push(signal);
      const gate = deferred(); gates.push(gate);
      return gate.promise; // ignores abort on purpose
    },
  });
  const first = session.showView([tile(1)]);
  await new Promise((r) => setImmediate(r));
  at += 2000;
  const second = session.showView([tile(2)]);
  assert.equal(signals[0].aborted, true);
  gates[0].resolve("stale");
  assert.deepEqual(await first, { state: "superseded", results: [], skipped: [] });
  await new Promise((r) => setImmediate(r));
  gates[1].resolve("fresh");
  const result = await second;
  assert.equal(result.state, "ok");
  assert.equal(result.results[0].value, "fresh");
});

test("basemap slice 1: failed tile retries once, explicitly, within cap", async () => {
  let attempts = 0;
  const session = createBasemapSession({
    now: () => 0,
    fetchTile: async () => { attempts += 1; throw new Error("mock offline"); },
  });
  assert.equal((await session.showView([tile(7)])).state, "partial");
  assert.equal((await session.retry(tile(8))).state, "not-retryable");
  assert.equal((await session.retry(tile(7))).state, "partial");
  assert.equal(attempts, 2);
  assert.equal((await session.retry(tile(7))).state, "not-retryable");
  assert.equal(attempts, 2);
});

test("basemap slice 1: shelters-only build excludes the basemap module", () => {
  const build = readFileSync(new URL("../scripts/build.mjs", import.meta.url), "utf8");
  assert.match(build, /rmSync\(join\(outDir, "basemap\.js"\), \{ force: true \}\)/);
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /basemap|cyberjapandata/);
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /basemap\.js|cyberjapandata/);
});

test("basemap slice 3: vendored Leaflet is pinned with license, dev-only", () => {
  const dir = new URL("../public/vendor/leaflet-1.9.4/", import.meta.url);
  const js = readFileSync(new URL("leaflet.js", dir), "utf8");
  assert.match(js, /1\.9\.4/);
  assert.match(readFileSync(new URL("LICENSE", dir), "utf8"), /BSD 2-Clause License/);
  assert.match(readFileSync(new URL("VENDOR.md", dir), "utf8"), /23fae724e282fa25745aff82ca4d394748db7d8d/);
  assert.match(readFileSync(new URL("leaflet.css", dir), "utf8"), /\.leaflet-pane/);
  const build = readFileSync(new URL("../scripts/build.mjs", import.meta.url), "utf8");
  assert.match(build, /rmSync\(join\(outDir, "vendor"\)/);
});
