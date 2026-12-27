import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

import {
  BASEMAP_LIMITS,
  decideBasemapAutoShow,
  decideSchematicVisible,
  planBasemapLocation,
  projectBasemapLocation,
  basemapTileBounds,
  basemapTileUrl,
  createBasemapSession,
  planBasemapPins,
  planBasemapTiles,
  projectBasemapPins,
  shiftBasemapCenter,
} from "../public/basemap.js";

import { parseRow, searchRecords, projectSchematicMap } from "../public/logic.js";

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

test("basemap public profile: shelters-only build retains basemap and excludes other features", () => {
  const build = readFileSync(new URL("../scripts/build.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(build, /rmSync\(join\(outDir, "basemap(?:-ui)?\.js"\)/);
  assert.doesNotMatch(build, /rmSync\(join\(outDir, "vendor"\)/);
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // Source carries marked optional sections; the public build keeps
  // only the basemap sections and strips address/hazard/pet sections.
  // The real shelters-only artifact is checked in pwa.test.mjs.
  assert.match(build, /Keep the two basemap sections/);
  assert.match(build, /connect-src 'self' https:\/\/cyberjapandata\.gsi\.go\.jp; img-src 'self' data: blob:/);
  const marked = html.match(/<!-- full-pwa:start -->[\s\S]*?<!-- full-pwa:end -->/g) || [];
  assert.equal(marked.length, 6);
  assert.ok(marked.some((s) => s.includes('id="basemap-show"')));
  assert.ok(marked.some((s) => s.includes('href="basemap.css"')));
  const common = html.replace(/<!-- full-pwa:start -->[\s\S]*?<!-- full-pwa:end -->/g, "");
  assert.match(common, /id="basemap-disclosure"/);
  assert.match(common, /id="basemap-auto"/);
  assert.doesNotMatch(common, /id="basemap-(?:show|view|panel|controls|close)"/);
  assert.ok(common.indexOf('id="basemap-disclosure"') < common.indexOf('id="geolocate"'));
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /basemap\.js|cyberjapandata/);
});

test("basemap slice 3: vendored Leaflet is pinned with license", () => {
  const dir = new URL("../public/vendor/leaflet-1.9.4/", import.meta.url);
  const hashes = {
    "LICENSE": "53e8dc25862014e4324741ca18fbe3611e11d42ef69f59f86ea8c5389647d4cb",
    "images/layers-2x.png": "066daca850d8ffbef007af00b06eac0015728dee279c51f3cb6c716df7c42edf",
    "images/layers.png": "1dbbe9d028e292f36fcba8f8b3a28d5e8932754fc2215b9ac69e4cdecf5107c6",
    "images/marker-icon-2x.png": "00179c4c1ee830d3a108412ae0d294f55776cfeb085c60129a39aa6fc4ae2528",
    "images/marker-icon.png": "574c3a5cca85f4114085b6841596d62f00d7c892c7b03f28cbfa301deb1dc437",
    "images/marker-shadow.png": "264f5c640339f042dd729062cfc04c17f8ea0f29882b538e3848ed8f10edb4da",
    "leaflet.css": "a7837102824184820dfa198d1ebcd109ff6d0ff9a2672a074b9a1b4d147d04c6",
    "leaflet.js": "db49d009c841f5ca34a888c96511ae936fd9f5533e90d8b2c4d57596f4e5641a",
  };
  for (const [file, hash] of Object.entries(hashes)) {
    assert.equal(createHash("sha256").update(readFileSync(new URL(file, dir))).digest("hex"), hash, file);
  }
  const js = readFileSync(new URL("leaflet.js", dir), "utf8");
  assert.match(js, /1\.9\.4/);
  assert.match(readFileSync(new URL("LICENSE", dir), "utf8"), /BSD 2-Clause License/);
  assert.match(readFileSync(new URL("VENDOR.md", dir), "utf8"), /23fae724e282fa25745aff82ca4d394748db7d8d/);
  assert.match(readFileSync(new URL("leaflet.css", dir), "utf8"), /\.leaflet-pane/);
  const build = readFileSync(new URL("../scripts/build.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(build, /rmSync\(join\(outDir, "vendor"\)/);
});


const tick = () => new Promise((resolve) => setImmediate(resolve));
const viewport = (x, y, widthPx, heightPx, zoom = 15) => {
  const size = 256 * 2 ** zoom;
  const lon = x / size * 360 - 180;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / size))) * 180 / Math.PI;
  return { lat, lon, zoom, widthPx, heightPx };
};

test("fractional right/bottom edges cover the overlapping tile; exact edges do not", () => {
  const center = 16384 * 256;
  const covered = planBasemapTiles(viewport(center - 0.25, center - 0.25, 1, 1));
  assert.deepEqual(covered.map(({ x, y }) => [x, y]), [
    [16383, 16383], [16384, 16383], [16383, 16384], [16384, 16384],
  ]);
  const exact = planBasemapTiles(viewport(center - 128, center - 128, 256, 256));
  assert.deepEqual(exact.map(({ x, y }) => [x, y]), [[16383, 16383]]);
});

test("supersede and close drop queued old tiles; ignored abort still holds both slots", async () => {
  let at = 0;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t, signal) {
    const gate = deferred(); calls.push({ t, signal, gate }); return gate.promise;
  } });
  const old = session.showView([tile(1), tile(2), tile(3), tile(4)]);
  assert.deepEqual(calls.map(c => c.t.x), [1, 2]);
  at = 2000;
  const fresh = session.showView([tile(5), tile(6), tile(7)]);
  assert.ok(calls.every(c => c.signal.aborted));
  assert.equal(calls.length, 2);
  calls[0].gate.resolve("old"); await tick();
  assert.deepEqual(calls.map(c => c.t.x), [1, 2, 5]);
  session.close();
  assert.ok(calls[2].signal.aborted);
  calls[1].gate.reject(new Error("late")); calls[2].gate.resolve("late");
  assert.equal((await old).state, "superseded");
  assert.equal((await fresh).state, "superseded");
  assert.equal(calls.length, 3);
  at = 4000;
  const reopened = session.showView([tile(8)]);
  calls[3].gate.resolve("fresh");
  assert.equal((await reopened).state, "ok");
  assert.equal(session.starts, 4);
});

test("too-soon view change invalidates old work, including pending results", async () => {
  let at = 0;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t, signal) {
    const gate = deferred(); calls.push({ t, signal, gate }); return gate.promise;
  } });
  const old = session.showView([tile(1), tile(2), tile(3)]);
  at = 1999;
  assert.equal((await session.showView([tile(4)])).state, "too-soon");
  assert.ok(calls.every(c => c.signal.aborted));
  calls.forEach(c => c.gate.resolve("stale"));
  assert.equal((await old).state, "superseded");
  assert.deepEqual(calls.map(c => c.t.x), [1, 2]);
  at = 2000;
  const next = session.showView([tile(5)]); calls[2].gate.resolve("new");
  assert.equal((await next).state, "ok");
});

test("actual view start after delayed slots also enforces the 2s interval", async () => {
  let at = 0;
  const gates = [];
  const session = createBasemapSession({ now: () => at, fetchTile() {
    const gate = deferred(); gates.push(gate); return gate.promise;
  } });
  const old = session.showView([tile(1), tile(2)]);
  at = 2000;
  const next = session.showView([tile(3)]);
  at = 10000;
  gates[0].resolve("old"); await tick();
  assert.equal(gates.length, 3);
  at = 10001;
  assert.equal((await session.showView([tile(4)])).state, "too-soon");
  gates[1].resolve("old"); gates[2].resolve("new");
  assert.equal((await old).state, "superseded");
  assert.equal((await next).state, "superseded");
  assert.equal(gates.length, 3);
});

test("parallel explicit retries share slots; revisits do not retry failures automatically", async () => {
  let at = 0, initial = true;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t, signal) {
    if (initial) throw new Error("offline");
    const gate = deferred(); calls.push({ t, signal, gate }); return gate.promise;
  } });
  assert.equal((await session.showView([tile(1), tile(2), tile(3)])).state, "partial");
  initial = false;
  session.close();
  at = 2000;
  assert.equal((await session.showView([tile(1), tile(2), tile(3)])).state, "partial");
  assert.equal(calls.length, 0);
  const a = session.retry(tile(1)), b = session.retry(tile(2)), c = session.retry(tile(3));
  assert.equal((await session.retry(tile(3))).state, "not-retryable");
  assert.equal(calls.length, 2);
  session.close();
  assert.ok(calls.every(x => x.signal.aborted));
  assert.equal((await c).state, "superseded");
  calls.forEach(x => x.gate.resolve("stale"));
  assert.equal((await a).state, "superseded");
  assert.equal((await b).state, "superseded");
  at = 4000;
  assert.equal((await session.showView([tile(1), tile(2), tile(3)])).state, "partial");
  assert.equal((await session.retry(tile(1))).state, "not-retryable");
  assert.equal((await session.retry(tile(2))).state, "not-retryable");
  const retry = session.retry(tile(3)); calls[2].gate.resolve("ok");
  assert.equal((await retry).state, "ok");
  assert.equal(session.starts, 6);
  assert.equal((await session.retry(tile(3))).state, "not-retryable");
});

test("63/64 boundary with abort-ignoring older view and competing queued work", async () => {
  let at = 0, hold = false;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t, signal) {
    if (!hold) return "ok";
    const gate = deferred(); calls.push({ t, signal, gate }); return gate.promise;
  } });
  for (let n = 0; n < 5; n += 1) {
    await session.showView(Array.from({ length: 12 }, (_, k) => tile(n * 12 + k)));
    at += 2000;
  }
  hold = true;
  const old = session.showView([tile(100), tile(101), tile(102)]);
  assert.equal(session.starts, 62);
  at += 2000;
  const fresh = session.showView([tile(200), tile(201), tile(202)]);
  assert.equal(session.starts, 62);
  calls[0].gate.resolve("old"); await tick();
  assert.equal(session.starts, 63);
  calls[1].gate.resolve("old"); await tick();
  assert.equal(session.starts, 64);
  calls[2].gate.resolve("fresh"); calls[3].gate.reject(new Error("failed"));
  assert.equal((await old).state, "superseded");
  const result = await fresh;
  assert.equal(result.state, "limit-reached");
  assert.deepEqual(result.skipped, [tile(202)]);
  assert.deepEqual(calls.map(c => c.t.x), [100, 101, 200, 201]);
  assert.equal((await session.retry(tile(201))).state, "limit-reached");
  assert.equal(session.remaining, 0);
});

test("63/64 boundary with three parallel explicit retries consumes only one", async () => {
  let at = 0, hold = false;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t) {
    if (!hold) {
      if (t.x >= 100) throw new Error("mock missing");
      return "ok";
    }
    const gate = deferred(); calls.push({ t, gate }); return gate.promise;
  } });
  for (let n = 0; n < 5; n += 1) {
    await session.showView(Array.from({ length: 12 }, (_, k) => tile(n * 12 + k)));
    at += 2000;
  }
  await session.showView([tile(100), tile(101), tile(102)]);
  assert.equal(session.starts, 63);
  hold = true;
  const a = session.retry(tile(100)), b = session.retry(tile(101)), c = session.retry(tile(102));
  assert.equal(calls.length, 1);
  assert.equal((await b).state, "limit-reached");
  assert.equal((await c).state, "limit-reached");
  calls[0].gate.resolve("ok");
  assert.equal((await a).state, "ok");
  assert.equal(session.starts, 64);
});

test("abort is not a recorded network failure eligible for explicit retry", async () => {
  let at = 0, abort = true;
  const session = createBasemapSession({ now: () => at, fetchTile() {
    if (abort) throw new DOMException("cancelled", "AbortError");
    return "ok";
  } });
  const result = await session.showView([tile(1)]);
  assert.equal(result.state, "partial");
  assert.equal(result.results[0].cancelled, true);
  assert.equal((await session.retry(tile(1))).state, "not-retryable");
  at = 2000; abort = false;
  assert.equal((await session.showView([tile(1)])).state, "ok");
});


test("first actual start of a failed-only revisit is its explicit retry", async () => {
  let at = 0, initial = true;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t, signal) {
    if (initial) throw new Error("offline");
    const gate = deferred(); calls.push({ t, signal, gate }); return gate.promise;
  } });
  await session.showView([tile(1)]);
  initial = false; at = 2000;
  assert.equal((await session.showView([tile(1)])).state, "partial");
  assert.equal(calls.length, 0);
  at = 10000;
  const retry = session.retry(tile(1));
  at = 10001;
  assert.equal((await session.showView([tile(2)])).state, "too-soon");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, true);
  calls[0].gate.resolve("late");
  assert.equal((await retry).state, "superseded");
});

test("close between inner queue completion and public result discards view and retry", async () => {
  for (const retry of [false, true]) {
    const gate = deferred();
    let initial = retry;
    const session = createBasemapSession({ now: () => 0, fetchTile() {
      if (initial) throw new Error("offline");
      return gate.promise;
    } });
    if (retry) {
      await session.showView([tile(1)]);
      initial = false;
    }
    const outcome = retry ? session.retry(tile(1)) : session.showView([tile(1)]);
    gate.resolve("late");
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => session.close())));
    assert.equal((await outcome).state, "superseded");
  }
});

test("basemap auto display: decision is fail-closed per condition", () => {
  const ok = {
    autoEnabled: true, online: true, hasResults: true,
    hasCoordinates: true, alreadyVisible: false, suppressedByClose: false,
  };
  assert.deepEqual(decideBasemapAutoShow(ok), { show: true, reason: "show" });
  // Each single broken condition (the counterexample set) blocks the
  // fetch, so auto display can never fire on page load, offline,
  // after the user closed the map, or with the toggle off.
  for (const [patch, reason] of [
    [{ hasResults: false }, "no-results"],
    [{ autoEnabled: false }, "disabled"],
    [{ suppressedByClose: true }, "closed-by-user"],
    [{ alreadyVisible: true }, "already-visible"],
    [{ online: false }, "offline"],
    [{ hasCoordinates: false }, "no-coordinates"],
    [{ autoEnabled: "yes" }, "disabled"],
    [{ online: undefined }, "offline"],
  ]) {
    assert.deepEqual(decideBasemapAutoShow({ ...ok, ...patch }),
      { show: false, reason }, JSON.stringify(patch));
  }
  assert.deepEqual(decideBasemapAutoShow(), { show: false, reason: "no-results" });
  assert.deepEqual(decideBasemapAutoShow(null), { show: false, reason: "no-results" });
});

test("basemap auto display: wiring keeps caps, toggle, notice, close suppression", () => {
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(ui, /decideBasemapAutoShow\(\{/);
  assert.match(ui, /autoEnabled: autoToggle \? autoToggle\.checked : false/);
  assert.match(ui, /suppressedByClose: autoSuppressed/);
  assert.match(ui, /autoSuppressed = true;/);
  assert.match(ui, /safety-kit-jp:basemap-auto/);
  assert.match(html, /id="basemap-auto" type="checkbox" checked/);
  assert.match(html, /検索後に背景地図を自動で表示する/);
  assert.ok(html.indexOf('id="basemap-disclosure"') < html.indexOf('id="geolocate"'));
  assert.ok(html.indexOf('id="basemap-auto"') < html.indexOf('id="geolocate"'));
  assert.match(html, /検索後は標準でオンライン背景地図を表示/);
  assert.match(ui, /!autoToggle.checked && activeView\?\.automatic/);
});

test("basemap current location: plan/project fail closed, never clamp", () => {
  assert.deepEqual(
    planBasemapLocation({ lat: 35.6812, lon: 139.7671, accuracyMeters: 25 }),
    { lat: 35.6812, lon: 139.7671, accuracyMeters: 25 });
  // Unknown accuracy keeps the dot, drops the circle.
  assert.equal(planBasemapLocation(
    { lat: 35.6812, lon: 139.7671, accuracyMeters: Number.NaN }).accuracyMeters, null);
  assert.equal(planBasemapLocation({ lat: 91, lon: 139 }), null);
  assert.equal(planBasemapLocation(null), null);
  const tiles = planBasemapTiles(
    { lat: 35.6812, lon: 139.7671, zoom: 15, widthPx: 512, heightPx: 384 });
  const inside = projectBasemapLocation(
    { lat: 35.6812, lon: 139.7671, accuracyMeters: 25 }, tiles);
  assert.ok(inside.left > 0 && inside.left < 1 && inside.top > 0 && inside.top < 1);
  assert.ok(inside.accuracyRadiusFraction > 0 && inside.accuracyRadiusFraction < 1);
  assert.equal(projectBasemapLocation(
    { lat: 35.6812, lon: 139.7671, accuracyMeters: null }, tiles)
    .accuracyRadiusFraction, null);
  // Outside the view: no dot, never clamped to an edge.
  assert.equal(projectBasemapLocation(
    { lat: 34.0, lon: 135.0, accuracyMeters: 25 }, tiles), null);
  assert.throws(() => projectBasemapLocation({ lat: "x" }, tiles), TypeError);
});

test("basemap current location: wiring clears on edit, draws on-device only", () => {
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.equal((app.match(/basemap-location-changed/g) || []).length, 2);
  assert.match(ui, /addEventListener\("basemap-location-changed"/);
  assert.match(ui, /currentLocation = null;/);
  assert.match(ui, /basemap-location-accuracy/);
  assert.match(html, /青点と精度円も端末内だけで重ねて描きます/);
});

test("basemap schematic: fallback only while no usable map is shown", () => {
  assert.equal(decideSchematicVisible(
    { hasSchematic: true, mapUsable: false }), true);
  assert.equal(decideSchematicVisible(
    { hasSchematic: true, mapUsable: true }), false);
  assert.equal(decideSchematicVisible(
    { hasSchematic: false, mapUsable: false }), false);
  // Unknown map state keeps the only position cue visible.
  assert.equal(decideSchematicVisible({ hasSchematic: true }), true);
  assert.equal(decideSchematicVisible(), false);
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  assert.match(ui, /syncSchematic\(current\.request\.available\.size > 0\)/);
  assert.match(ui, /syncSchematic\(false\)/);
});

test("basemap slice 4: UI wiring starts fetches only via button or auto decision", () => {
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // Fetching starts only from the show button through the bounded
  // session; close aborts via the session. The only timers cancel or
  // fail image placement; asset load hooks cannot start a fetch.
  assert.match(ui, /showButton\.addEventListener\("click"/);
  assert.match(ui, /session\.showView\(tiles\)/);
  assert.match(ui, /session\.close\(\)/);
  assert.match(ui, /session\.retry\(tile\)/);
  assert.match(ui, /createImageBitmap\(blob\)/);
  assert.match(readFileSync(new URL("../public/basemap.css", import.meta.url), "utf8"),
    /\.basemap-view\[hidden\] \{ display: none; \}/);
  assert.doesNotMatch(ui, /setInterval|window\.addEventListener\("load"|requestIdleCallback/);
  assert.deepEqual([...ui.matchAll(/setTimeout\([^\n]+/g)].map((m) => m[0].split(";")[0]),
    ["setTimeout(abort, TILE_TIMEOUT_MS)", "setTimeout(onError, PLACEMENT_TIMEOUT_MS)"]);
  for (const option of [
    'credentials: "omit"', 'cache: "no-store"', 'referrerPolicy: "no-referrer"',
    'redirect: "error"', 'mode: "cors"',
  ]) assert.ok(ui.includes(option), option);
  assert.match(ui, /parseCoordinateInput\(request\.lat, request\.lon\)/);
  assert.match(ui, /readBoundedResponseBytes\(response, MAX_BASEMAP_TILE_BYTES\)/);
  // Pre-action explanation and attribution are in the marked UI.
  assert.match(html, /タイル座標（ズーム12〜18）と通信元IP等が国土地理院へ伝わり、表示範囲付近の位置が推定できます/);
  assert.match(html, /国土地理院（地理院タイル）/);
  assert.match(html, /安全性を示さず/);
  // Dev CSP allows exactly the tile host plus blob: tile images.
  assert.match(html, /connect-src[^"]*https:\/\/cyberjapandata\.gsi\.go\.jp/);
  assert.match(html, /img-src 'self' data: blob:/);
});

test("basemap slice 6: pin plan caps at 20 and counts overflow/invalid", () => {
  const facility = (i, extra = {}) => ({
    name: "施設" + i, lat: 35.46 + i / 1000, lon: 139.62, ...extra,
  });
  const many = Array.from({ length: 25 }, (_, i) => facility(i));
  const snapshot = JSON.stringify(many);
  const plan = planBasemapPins(many);
  assert.equal(plan.pins.length, BASEMAP_LIMITS.maxPins);
  assert.equal(plan.total, 25);
  assert.equal(plan.overflow, 5);
  assert.equal(plan.invalid, 0);
  // Displayed order and list positions are preserved; input untouched.
  assert.deepEqual(plan.pins.map((pin) => pin.index),
    Array.from({ length: 20 }, (_, i) => i));
  assert.equal(JSON.stringify(many), snapshot);

  // Invalid name/coordinate entries are excluded and counted, never
  // pinned at a guessed position; later valid entries still pin.
  const mixed = planBasemapPins([
    facility(0),
    facility(1, { lat: Number.NaN }),
    facility(2, { lon: 181 }),
    facility(3, { name: "  " }),
    null,
    facility(4, { lat: 35.46, lon: 139.62 }),
    facility(5, { lat: 35.46, lon: 139.62 }),
  ]);
  assert.deepEqual(mixed.pins.map((pin) => pin.index), [0, 5, 6]);
  assert.equal(mixed.invalid, 4);
  assert.equal(mixed.overflow, 0);
  // Same-coordinate facilities both stay; grouping is a rendering choice.
  assert.equal(mixed.pins[1].lat, mixed.pins[2].lat);

  assert.deepEqual(planBasemapPins([]),
    { pins: [], total: 0, overflow: 0, invalid: 0 });
  assert.throws(() => planBasemapPins(null), TypeError);
  assert.throws(() => planBasemapPins({}), TypeError);
});


test("pin plan uses actual grouped search results and the same list/schematic representative", () => {
  const row = (kind, name, lat, mask, id) =>
    parseRow([kind, name, "試験住所", lat, 139.62, mask, "試験市", id], "神奈川県");
  const records = [
    row(1, "新田中学校", 35.5412, 0, "A"),
    row(0, "新田中学校 校舎６（３階以上）", 35.5413, 1, "B"),
    row(0, "新田中学校 校舎６", 35.5411, 5, "C"),
    row(1, "別の中学校", 35.54, 0, "D"),
  ];
  const center = { lat: 35.5415, lon: 139.62 };
  const groups = searchRecords(records, { ...center, groupFacilities: true, limit: 10 });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].members.length, 3);
  assert.equal(groups[0].members[0].commonId, "B");
  assert.equal(groups[0].lat, undefined);
  const snapshot = JSON.stringify(groups);
  const plan = planBasemapPins(groups);
  const names = ["新田中学校（最寄りの指定：新田中学校 校舎６（３階以上））", "別の中学校"];
  assert.deepEqual(plan.pins.map((pin) => [pin.index, pin.name, pin.lat, pin.lon]), [
    [0, names[0], 35.5413, 139.62],
    [1, names[1], 35.54, 139.62],
  ]);
  assert.deepEqual([plan.total, plan.invalid, plan.overflow], [2, 0, 0]);
  assert.equal(JSON.stringify(groups), snapshot);
  const schematic = projectSchematicMap(center, groups.map(({ name, members }) => {
    const nearest = members[0];
    return { ...nearest, name: members.length === 1 || name === nearest.name ? nearest.name
      : `${name}（最寄りの指定：${nearest.name}）` };
  }));
  assert.deepEqual(schematic.entries.map(({ index, name }) => [index, name]),
    plan.pins.map(({ index, name }) => [index + 1, name]));

  const raw = searchRecords(records, { ...center, limit: 10 });
  const legacy = planBasemapPins(raw);
  assert.deepEqual(legacy.pins.map(({ index, name, lat, lon }) => [index, name, lat, lon]),
    raw.map(({ name, lat, lon }, index) => [index, name, lat, lon]));
  assert.deepEqual(planBasemapPins(raw.map((hit) => ({ name: hit.name, members: [hit] }))), legacy);
});

test("pin accounting includes sparse rows, invalid first members and invalid overflow rows", () => {
  const hit = (name, extra = {}) => ({ name, lat: 35, lon: 139, ...extra });
  const groups = [
    { name: "not a fallback", members: [hit("invalid", { lat: NaN }), hit("valid later")] },
    , // a missing array slot is invalid, not lost from total
    { name: "empty", members: [] },
    { name: "  ", members: [hit("nearest"), hit("later")] },
    { name: "canonical", members: [hit("  "), hit("later")] },
    ...Array.from({ length: 21 }, (_, i) => ({ name: "施設" + i, members: [hit("施設" + i)] })),
    { name: "invalid after cap", members: [hit("invalid", { lon: 181 })] },
    hit("<b>施設</b>"),
    { name: "nearest", members: [hit("nearest"), hit("other")] },
  ];
  const plan = planBasemapPins(groups);
  assert.deepEqual(plan.pins.map((pin) => pin.index), Array.from({ length: 20 }, (_, i) => i + 5));
  assert.equal(plan.invalid, 6);
  assert.equal(plan.overflow, 3);
  assert.equal(plan.total, plan.pins.length + plan.invalid + plan.overflow);
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.pins), true);
  assert.equal(plan.pins.every(Object.isFrozen), true);
  assert.equal(planBasemapPins([hit("<b>施設</b>")]).pins[0].name, "<b>施設</b>");
  assert.equal(planBasemapPins([{ name: "nearest", members: [hit("nearest"), hit("other")] }])
    .pins[0].name, "nearest");
});

test("basemap slice 7: pins project inside the tile rectangle, outside counted not clamped", () => {
  const center = { lat: 35.5415, lon: 139.62 };
  const tiles = planBasemapTiles({ ...center, zoom: 15, widthPx: 512, heightPx: 384 });
  const plan = planBasemapPins([
    { name: "中心", ...center },
    { name: "東", lat: center.lat, lon: center.lon + 0.002 },
    { name: "南", lat: center.lat - 0.002, lon: center.lon },
    { name: "遠方", lat: 34.0, lon: 135.0 },
  ]);
  const projected = projectBasemapPins(plan.pins, tiles);
  assert.deepEqual(projected.positioned.map((pin) => pin.index), [0, 1, 2]);
  assert.equal(projected.outside, 1);
  for (const pin of projected.positioned) {
    assert.ok(pin.left >= 0 && pin.left < 1 && pin.top >= 0 && pin.top < 1);
  }
  // East is right of centre, south is below centre: no axis swap.
  assert.ok(projected.positioned[1].left > projected.positioned[0].left);
  assert.ok(projected.positioned[2].top > projected.positioned[0].top);
  assert.equal(Object.isFrozen(projected), true);
  // Counterexample: a pin just outside must not appear clamped to an edge.
  const outsideOnly = projectBasemapPins(
    [{ index: 0, name: "外", lat: center.lat, lon: center.lon + 0.05 }], tiles);
  assert.deepEqual(outsideOnly.positioned, []);
  assert.equal(outsideOnly.outside, 1);
  // Fail closed on geometry/input the renderer cannot trust.
  assert.throws(() => projectBasemapPins(plan.pins, tiles.slice(1)), RangeError);
  assert.throws(() => projectBasemapPins(plan.pins,
    [...tiles.slice(1), { ...tiles[0], z: 16 }]), RangeError);
  assert.throws(() => projectBasemapPins(
    [{ index: 0, name: "x", lat: Number.NaN, lon: 139 }], tiles), TypeError);
  assert.throws(() => projectBasemapPins(null, tiles), TypeError);
  assert.throws(() => projectBasemapPins(plan.pins, []), TypeError);
});

test("basemap slice 7: pin overlay is on-device text only and follows displayed results", () => {
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(ui, /addEventListener\("basemap-results-changed"/);
  assert.match(ui, /planBasemapPins\(groups\)/);
  assert.match(ui, /projectBasemapPins\(pinPlan\.pins, request\.tiles\)/);
  assert.match(ui, /marker\.textContent = String\(pin\.index \+ 1\)/);
  assert.match(ui, /setAttribute\("aria-label"/);
  assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML/);
  // Stale pins clear with results/coordinate/browse changes; the hooks
  // are full-pwa only so the shelters-only build strips them (build.mjs
  // retains the expected hooks in the public build).
  assert.equal((app.match(/basemap-results-changed/g) || []).length, 3);
  assert.match(html, /id="basemap-pins-status"/);
  assert.match(html, /ピンは端末内だけで重ねて描き、検索結果自体は送信しません/);
  assert.doesNotMatch(html, /避難場所のピンなし/);
});

test("pin rectangle includes zero, excludes right/bottom edges and never clamps", () => {
  const n = 2 ** 15;
  const lonRight = 360 / n;
  const latBottom = Math.atan(Math.sinh(-2 * Math.PI / n)) * 180 / Math.PI;
  const tiles = [{ x: n / 2, y: n / 2, z: 15 }];
  const pin = (index, lat, lon) => ({ index, name: "pin" + index, lat, lon });
  const result = projectBasemapPins([
    pin(0, 0, 0),
    pin(1, latBottom + 1e-9, lonRight - 1e-9),
    pin(2, 0, lonRight),
    pin(3, latBottom - 1e-9, 0),
    pin(4, 1e-9, 0),
    pin(5, 0, -1e-9),
  ], tiles);
  assert.deepEqual(result.positioned.map((item) => item.index), [0, 1]);
  assert.equal(result.positioned[0].left, 0);
  assert.equal(result.positioned[0].top, 0);
  assert.ok(result.positioned[1].left > 0.999 && result.positioned[1].left < 1);
  assert.ok(result.positioned[1].top > 0.999 && result.positioned[1].top < 1);
  assert.equal(result.outside, 4);
  assert.throws(() => projectBasemapPins([pin(0, 0, 0)], [tiles[0], tiles[0]]), RangeError);
});

test("basemap slice 9: explicit pan shifts the centre, edges fail closed", () => {
  const center = { lat: 35.6895, lon: 139.6917 };
  const east = shiftBasemapCenter({ ...center, zoom: 15, dxPx: 256, dyPx: 0 });
  assert.ok(east.lon > center.lon);
  assert.ok(Math.abs(east.lat - center.lat) < 1e-9);
  const north = shiftBasemapCenter({ ...center, zoom: 15, dxPx: 0, dyPx: -192 });
  assert.ok(north.lat > center.lat);
  assert.ok(Math.abs(north.lon - center.lon) < 1e-9);
  // Round trip returns to the input centre; no drift accumulates.
  const back = shiftBasemapCenter({ ...east, zoom: 15, dxPx: -256, dyPx: 0 });
  assert.ok(Math.abs(back.lat - center.lat) < 1e-9);
  assert.ok(Math.abs(back.lon - center.lon) < 1e-9);
  // One pan step east moves the planned tile rectangle exactly one
  // tile east at the same zoom, still inside the per-view cap.
  const before = planBasemapTiles({ ...center, zoom: 15, widthPx: 512, heightPx: 384 });
  const after = planBasemapTiles({ ...east, zoom: 15, widthPx: 512, heightPx: 384 });
  assert.equal(after.length, before.length);
  assert.deepEqual(after.map((t) => t.x), before.map((t) => t.x + 1));
  assert.deepEqual(after.map((t) => t.y), before.map((t) => t.y));
  // Counterexamples: no-op, oversized step, out-of-range zoom and
  // leaving the world throw instead of wrapping/clamping/fetching.
  assert.throws(() => shiftBasemapCenter({ ...center, zoom: 15, dxPx: 0, dyPx: 0 }), RangeError);
  assert.throws(() => shiftBasemapCenter({ ...center, zoom: 15, dxPx: 769, dyPx: 0 }), RangeError);
  assert.throws(() => shiftBasemapCenter({ ...center, zoom: 19, dxPx: 1, dyPx: 0 }), RangeError);
  assert.throws(() => shiftBasemapCenter({ lat: 0, lon: 179.99, zoom: 12, dxPx: 768, dyPx: 0 }), RangeError);
  assert.throws(() => shiftBasemapCenter({ lat: 85.05112878, lon: 0, zoom: 18, dxPx: 0, dyPx: -192 }), RangeError);
  assert.throws(() => shiftBasemapCenter({ ...center, zoom: 15, dxPx: Number.NaN, dyPx: 0 }), RangeError);
});

test("basemap slice 9: pan/zoom controls are explicit and bounded", () => {
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const action of ["pan-north", "pan-south", "pan-east", "pan-west",
    "zoom-in", "zoom-out", "reset"]) {
    assert.ok(html.includes(`data-basemap-action="${action}"`), action);
  }
  assert.match(html, /id="basemap-controls" hidden/);
  assert.match(html, /ズーム12〜18/);
  // Moves go through the same bounded session; interval and session
  // cap refusals happen before any new view starts.
  assert.match(ui, /shiftBasemapCenter\(/);
  assert.match(ui, /session\.remaining <= 0/);
  assert.match(ui, /session\.viewRetryAfterMs > 0/);
  assert.match(ui, /session\.tryMoveView\(tiles\)/);
  assert.match(ui, /request\.zoom >= BASEMAP_LIMITS\.maxZoom/);
  assert.match(ui, /request\.zoom <= BASEMAP_LIMITS\.minZoom/);
  // Leaflet's own tile layer would bypass the caps/PNG validation.
  assert.doesNotMatch(ui, /tileLayer/);
  assert.doesNotMatch(ui, /addEventListener\("(?:wheel|touchmove|pointermove|drag)"/);
});

test("move admission refuses until the first actual retry interval without invalidating it", async () => {
  let at = 0, initial = true;
  const calls = [];
  const session = createBasemapSession({ now: () => at, fetchTile(t, signal) {
    if (initial) throw new Error("offline");
    const gate = deferred(); calls.push({ t, signal, gate }); return gate.promise;
  } });
  await session.showView([tile(1)]);
  initial = false; at = 2000;
  assert.equal((await session.showView([tile(1)])).state, "partial");
  assert.equal(calls.length, 0);
  at = 10000;
  const retry = session.retry(tile(1));
  at = 10001;
  assert.equal(session.viewRetryAfterMs, 1999);
  assert.deepEqual(session.tryMoveView([tile(2)]), { state: "too-soon", retryAfterMs: 1999 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  calls[0].gate.resolve("fresh");
  assert.equal((await retry).state, "ok");
  at = 12000;
  const move = session.tryMoveView([tile(2)]);
  assert.equal(move.state, "started");
  calls[1].gate.resolve("moved");
  assert.equal((await move.result).state, "ok");
});

test("basemap slice 10: tile bounds invert planning for Leaflet placement", () => {
  // The tile planned for Yokohama station contains that point, and
  // its centre plans back to the same single tile.
  const bounds = basemapTileBounds(tile(29092, 12927));
  assert.ok(bounds.south < 35.4657 && 35.4657 < bounds.north, JSON.stringify(bounds));
  assert.ok(bounds.west < 139.6223 && 139.6223 < bounds.east, JSON.stringify(bounds));
  const centre = {
    lat: (bounds.north + bounds.south) / 2,
    lon: (bounds.west + bounds.east) / 2,
  };
  assert.deepEqual(
    planBasemapTiles({ ...centre, zoom: 15, widthPx: 128, heightPx: 128 }),
    [tile(29092, 12927)]);
  // Adjacent tiles share edges exactly: no gap, no overlap.
  const east = basemapTileBounds(tile(29093, 12927));
  const south = basemapTileBounds(tile(29092, 12928));
  assert.equal(east.west, bounds.east);
  assert.equal(south.north, bounds.south);
  assert.equal(east.north, bounds.north);
  // Adopted zoom corners still parse; outside them is rejected the
  // same way the tile URL rejects, never clamped to a different area.
  assert.ok(basemapTileBounds(tile(0, 0, 12)).north > 85);
  assert.ok(basemapTileBounds(tile(2 ** 18 - 1, 2 ** 18 - 1, 18)).south < -85);
  assert.throws(() => basemapTileBounds(tile(0, 0, 11)), RangeError);
  assert.throws(() => basemapTileBounds(tile(0, 0, 19)), RangeError);
  assert.throws(() => basemapTileBounds(tile(2 ** 15)), RangeError);
  assert.throws(() => basemapTileBounds({ z: 15, x: 1, y: -1 }), RangeError);
  assert.throws(() => basemapTileBounds(null), TypeError);
  assert.ok(Object.isFrozen(bounds));
});

test("basemap slice 11: Leaflet places fetched tiles only, interactions off", () => {
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // Vendored Leaflet loads before the UI module in both profiles.
  const leafletAt = html.indexOf('src="vendor/leaflet-1.9.4/leaflet.js"');
  assert.ok(leafletAt > 0 && leafletAt < html.indexOf('src="basemap-ui.js"'));
  assert.match(html, /href="vendor\/leaflet-1\.9\.4\/leaflet\.css"/);
  const marked = html.match(/<!-- full-pwa:start -->[\s\S]*?<!-- full-pwa:end -->/g) || [];
  assert.ok(marked.some((section) => section.includes("vendor/leaflet-1.9.4/leaflet.js")));
  assert.doesNotMatch(
    html.replace(/<!-- full-pwa:start -->[\s\S]*?<!-- full-pwa:end -->/g, ""),
    /leaflet/);
  // Tiles are placed from geographic bounds as image overlays of the
  // already-validated blobs; no tile layer, no URL template fetch.
  assert.match(ui, /basemapTileBounds\(tile\)/);
  assert.match(ui, /L\.imageOverlay\(url, bounds/);
  assert.doesNotMatch(ui, /tileLayer|\{z\}|\{x\}|\{y\}/);
  // Every Leaflet interaction is off: explicit buttons stay the only
  // way to move, so no drag/wheel/pinch can reveal unfetched area.
  for (const option of [
    "dragging: false", "scrollWheelZoom: false", "doubleClickZoom: false",
    "boxZoom: false", "keyboard: false", "touchZoom: false",
    "zoomControl: false", "attributionControl: false",
  ]) assert.ok(ui.includes(option), option);
  assert.match(ui, /const bounds = \[\[south, west\], \[north, east\]\]/);
  assert.match(ui, /map\.fitBounds\(bounds/);
  assert.match(ui, /map\.invalidateSize\(\{ pan: false, animate: false \}\)/);
  // Missing tiles stay explicit holes; pins keep the missing-tile
  // accounting and facility names never enter an HTML string.
  assert.match(ui, /L\.rectangle\(bounds/);
  assert.match(ui, /html: String\(pin\.index \+ 1\)/);
  assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML/);
  // Renderer failure falls back to the grid instead of losing the
  // fetched view, and closing tears the map down.
  assert.match(ui, /mountFrame\(current\.request, current\.frame, "grid"\)/);
  assert.match(ui, /renderGrid\(current\)/);
  assert.match(ui, /map\.remove\(\)/);
});

test("basemap slice 12: isolated-browser QA mocks tiles locally", () => {
  const qa = readFileSync(new URL("../qa/basemap-browser.mjs", import.meta.url), "utf8");
  const ui = readFileSync(new URL("../public/basemap-ui.js", import.meta.url), "utf8");
  // Tile fetch is replaced in-page before any page script runs, and
  // the QA asserts zero non-loopback network requests, so running it
  // never contacts the tile provider.
  assert.match(qa, /addScriptToEvaluateOnNewDocument/);
  assert.match(qa, /cyberjapandata\.gsi\.go\.jp/);
  assert.match(qa, /no network request left loopback/);
  assert.match(qa, /no tile fetch before any search or button/);
  assert.match(qa, /leaflet-image-layer/);
  // Closing removes Leaflet's leftover container classes too.
  assert.match(ui, /name\.startsWith\("leaflet-"\)/);
});
