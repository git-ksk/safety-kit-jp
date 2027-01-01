#!/usr/bin/env node
/**
 * Non-distributed REAL acceptance runner (Issue #440). One explicit,
 * operator-started run only: it serves the acceptance page from a
 * loopback HTTPS origin, lets the page fetch the fixed provider
 * resources from tiles.openfreemap.org through platform fetch, gates
 * every fetch start/response on the external CDP observation (raw
 * Access-Control-Allow-Origin and actually-sent Referer), and only
 * after this runner's own ledger confirmComplete() succeeds for the
 * same run/plan/generation/response set does runner-internal code
 * save to native IndexedDB with an independent read-back. It never
 * retries, never publishes, and is not part of `npm test` or CI.
 *
 * Trust boundary (F2): the generic acquire/acceptance API cannot
 * mint real authority from caller input -- there is no public
 * witness-session factory and a bare always-ok callback, a hand-made
 * session object, or `realAcceptance: true` are refused there
 * before any request or storage access. Real fetch and confirmed
 * save are closed inside this runner: stage 1 prepares an
 * unconfirmed candidate through the acquire stage with this
 * runner's gated transport; stage 2 (confirm + existing device-font
 * save/read-back) runs only in runner-injected code after the
 * external ledger confirmation. This is an API-misuse boundary, not
 * isolation against code controlling the browser realm.
 *
 * Every precondition must be stated explicitly on the command line;
 * missing confirmation flags refuse before Chrome or any provider
 * communication starts:
 *
 *   node packages/pwa/qa/offline-map-real-acceptance.mjs \
 *     --real-acceptance --chrome <path> \
 *     --lat 35.4437 --lon 139.638 --radius-meters 1000 \
 *     --min-zoom 12 --max-zoom 14 --estimated-bytes 10000000 \
 *     --reviewed-at <ISO timestamp within 24h> \
 *     --confirm-terms --confirm-licenses \
 *     --confirm-cors-wildcard --confirm-web-referer
 *
 * The save scope is storage-only-v1 (Issue #440 F5): dynamic
 * icon references are classified, not coverage-verified, the
 * bundle lands in the dedicated storage-only IndexedDB, and
 * neither the strict read-back nor the renderer can consume
 * it. Icon-reference coverage and rendering stay unverified
 * (real rendering is Issue #452).
 *
 * Local verification (no provider communication; synthetic fixture
 * on a second loopback HTTPS origin, non-loopback blocked):
 *
 *   node packages/pwa/qa/offline-map-real-acceptance.mjs \
 *     --local-fixture --chrome <path>
 *
 * It proves on the same local HTTPS/CDP path: a general caller's
 * always-ok callback/session and storage-scope selection are
 * refused with zero arrivals and the old save unchanged; only
 * the trusted runner's normal case saves (upstream Liberty
 * dynamic icon shapes + static patterns, non-canonical
 * sprite-index JSON on both indexes, F4) into the dedicated
 * storage-only database, with the strict database untouched
 * and renderer/strict-read-back consumption refused; raw ACAO
 * missing/mismatch, Referer mismatch, an unconfirmed
 * (withheld confirm) run, a duplicate-key 2x sprite index, a
 * structurally invalid 1x sprite index, an unknown icon
 * expression, and a missing static icon stop without saving;
 * F1 start-permit arrival counts are exact; and the F3
 * native-IndexedDB reopen inventory (key set + every byte digest)
 * matches after a new document loads.
 *
 * Printed evidence is aggregate only (counts, bytes, verdicts); it
 * contains no raw URLs, location input, or resource bodies.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBrowserObservationLedger,
  createCdpObservationCorrelator,
  createFetchStartGate,
  reopenEvidenceMatches,
} from "../experiments/offline-map/offline-map-vector-browser-runner.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "../experiments/offline-map/offline-map-vector-device-font-profile.mjs";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { OFM_FIXTURE, SPRITE_SUFFIXES, providerResourceUrl }
  from "../experiments/offline-map/offline-map-vector-provider.mjs";
import { expectedRealUrls }
  from "../experiments/offline-map/offline-map-vector-real-policy.mjs";

const args = process.argv.slice(2);
const opts = { confirm: new Set() };
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--real-acceptance") opts.realAcceptance = true;
  else if (a === "--local-fixture") opts.localFixture = true;
  else if (a.startsWith("--confirm-")) opts.confirm.add(a);
  else if (["--chrome", "--lat", "--lon", "--radius-meters", "--min-zoom",
    "--max-zoom", "--estimated-bytes", "--reviewed-at", "--proxy-server"]
    .includes(a) && args[i + 1])
    opts[a.slice(2)] = args[++i];
  else throw new Error(`unknown or incomplete argument: ${a}`);
}
assert.ok(Boolean(opts.realAcceptance) !== Boolean(opts.localFixture),
  "refusing: exactly one of --real-acceptance / --local-fixture is required");
const local = opts.localFixture === true;
let reviewedAt, planInput, estimatedBytes;
if (local) {
  reviewedAt = new Date().toISOString();
  planInput = { lat: 35.4437, lon: 139.638, radiusMeters: 1,
    minZoom: 12, maxZoom: 12 };
  estimatedBytes = 1_000_000;
} else {
  for (const flag of ["--confirm-terms", "--confirm-licenses",
    "--confirm-cors-wildcard", "--confirm-web-referer"])
    assert.ok(opts.confirm.has(flag), `refusing: ${flag} is required`);
  reviewedAt = opts["reviewed-at"];
  const reviewedMs = Date.parse(reviewedAt ?? "");
  assert.ok(Number.isFinite(reviewedMs) &&
    new Date(reviewedMs).toISOString() === reviewedAt &&
    reviewedMs <= Date.now() && Date.now() - reviewedMs <= 86_400_000,
    "refusing: --reviewed-at must be an ISO timestamp within 24h");
  planInput = {
    lat: Number(opts.lat), lon: Number(opts.lon),
    radiusMeters: Number(opts["radius-meters"]),
    minZoom: Number(opts["min-zoom"]), maxZoom: Number(opts["max-zoom"]),
  };
  estimatedBytes = Number(opts["estimated-bytes"]);
  assert.ok(Number.isSafeInteger(estimatedBytes) && estimatedBytes > 0 &&
    estimatedBytes <= 50_000_000, "refusing: invalid --estimated-bytes");
}
const chromePath = opts.chrome || process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
assert.ok(existsSync(chromePath), `Chrome executable not found: ${chromePath}`);
const plan = planOfflineMapTiles(planInput);
assert.ok(plan.maxZoom <= OFM_FIXTURE.sourceMaxZoom,
  "refusing: real acceptance plan exceeds source max zoom");
assert.ok(plan.tileCount <= 14,
  "refusing: real acceptance plan exceeds 14 tiles");
const planKey = JSON.stringify(plan);
assert.ok(planKey.length <= 512, "planKey exceeds ledger bound");
const generation = OFM_FIXTURE.tileBase.split("/").at(-1);
const providerUrls = [OFM_FIXTURE.styleUrl, OFM_FIXTURE.sourceUrl,
  OFM_FIXTURE.styleUrl,
  ...SPRITE_SUFFIXES.map(s => providerResourceUrl("sprite", "ofm" + s)),
  ...plan.tiles.map(t => providerResourceUrl("tile", `${t.z}/${t.x}/${t.y}`))];
assert.ok(providerUrls.every(Boolean), "provider URL construction failed");
const providerExpectedUrls = [...new Set(providerUrls)];
assert.deepEqual([...expectedRealUrls(plan)].sort(),
  [...providerExpectedUrls].sort(),
  "expected URL set mismatch with real preflight policy");

if (typeof WebSocket === "undefined" && !process.env.SKJ_RUNNER_WS_REEXEC) {
  const child = spawn(process.execPath,
    ["--experimental-websocket", fileURLToPath(import.meta.url), ...args],
    { stdio: "inherit", env: { ...process.env, SKJ_RUNNER_WS_REEXEC: "1" } });
  process.exit(await new Promise(done => child.once("exit", code => done(code ?? 1))));
}
assert.equal(typeof WebSocket, "function", "WebSocket client unavailable");

// --- Throwaway loopback certificate, pinned by SPKI fingerprint ---
const work = mkdtempSync(join(tmpdir(), "skj-offline-real-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
  "-keyout", join(work, "key.pem"), "-out", join(work, "cert.pem"),
  "-days", "1", "-subj", "/CN=127.0.0.1",
  "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });
const spki = execFileSync("openssl", ["x509", "-in", join(work, "cert.pem"),
  "-pubkey", "-noout"], { encoding: "utf8" });
const spkiDer = execFileSync("openssl", ["pkey", "-pubin", "-outform", "der"],
  { input: spki });
const spkiPin = createHash("sha256").update(spkiDer).digest("base64");
const tls = { key: readFileSync(join(work, "key.pem")),
  cert: readFileSync(join(work, "cert.pem")) };
const modulesDir = fileURLToPath(new URL("../experiments/offline-map/", import.meta.url));
const moduleNames = new Set(readdirSync(modulesDir).filter(n => n.endsWith(".mjs")));
const pageServer = createServer(tls, (req, res) => {
  const url = new URL(req.url, "https://127.0.0.1");
  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end("<!doctype html><title>offline-map real acceptance</title>");
    return;
  }
  if (url.pathname.startsWith("/modules/")) {
    const name = basename(url.pathname);
    if (moduleNames.has(name)) {
      res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" });
      res.end(readFileSync(join(modulesDir, name)));
      return;
    }
  }
  res.writeHead(404); res.end();
});
await new Promise(done => pageServer.listen(0, "127.0.0.1", done));
const pageOrigin = `https://127.0.0.1:${pageServer.address().port}`;

// --- Local fixture resource origin (synthetic, loopback only) ---
let resourceOrigin = null;
let acaoMode = "wildcard"; // wildcard | missing | exact
let spriteMode = "normal"; // normal | duplicate-2x | invalid-1x
let styleMode = "normal"; // normal | unknown-icon | missing-static
const fixtureHits = [];
let resourceServer = null;
if (local) {
  const host = `https://${OFM_FIXTURE.host}`;
  const encoder = new TextEncoder();
  // Upstream Liberty image-reference shapes (F5): literal,
  // match/get, to-string/get, concat/get, step/zoom icons and
  // static fill patterns, plus the labelled place layer.
  const symbol = (id, iconImage, extra = {}) => ({
    id, type: "symbol", source: "openmaptiles", "source-layer": "poi",
    layout: { "icon-image": iconImage, ...extra },
  });
  const matchIcon = ["match", ["get", "subclass"],
    ["florist", "furniture"], ["get", "subclass"], ["get", "class"]];
  const styleLayers = [
    { id: "background", type: "background" },
    { id: "landcover_wetland", type: "fill", source: "openmaptiles",
      "source-layer": "landcover",
      paint: { "fill-pattern": "wetland_bg_11" } },
    { id: "road_area_pattern", type: "fill", source: "openmaptiles",
      "source-layer": "transportation",
      paint: { "fill-pattern": "pedestrian_polygon" } },
    symbol("road_one_way_arrow", "arrow"),
    symbol("road_one_way_arrow_opposite", "arrow"),
    symbol("poi_r20", matchIcon),
    symbol("poi_r7", matchIcon),
    symbol("poi_r1", matchIcon),
    symbol("poi_transit", ["to-string", ["get", "class"]]),
    symbol("highway-shield-non-us",
      ["concat", "road_", ["get", "ref_length"]]),
    symbol("highway-shield-us-interstate",
      ["concat", ["get", "network"], "_", ["get", "ref_length"]]),
    symbol("road_shield_us",
      ["concat", ["get", "network"], "_", ["get", "ref_length"]]),
    symbol("airport", "airport_11"),
    symbol("label_village", ["step", ["zoom"], "circle_11_black", 10, ""]),
    symbol("label_town", ["step", ["zoom"], "circle_11_black", 10, ""]),
    symbol("label_city", ["step", ["zoom"], "circle_11_black", 9, ""]),
    symbol("label_city_capital",
      ["step", ["zoom"], "circle_11_black", 9, ""]),
    { id: "place", type: "symbol", source: "openmaptiles",
      layout: { "text-field": "{name:ja}",
        "text-font": ["Noto Sans Regular"], "icon-image": "park" } },
  ];
  const styleWith = extraLayers => ({
    version: 8,
    sources: { openmaptiles: { type: "vector", url: `${host}/planet`, maxzoom: 14 } },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: [...styleLayers, ...extraLayers],
  });
  const style = styleWith([]);
  const styleVariant = () => encoder.encode(JSON.stringify(
    styleMode === "unknown-icon"
      ? styleWith([symbol("unknown", ["image", ["get", "class"]])])
      : styleMode === "missing-static"
        ? styleWith([symbol("missing", "missing_icon")])
        : style, null, 2));
  const tilejson = {
    tiles: [`${host}/planet/${generation}/{z}/{x}/{y}.pbf`],
    attribution: "© OpenMapTiles Data from OpenStreetMap",
    minzoom: 0, maxzoom: 14,
  };
  // F4: provider sprite indexes are ordinary JSON, not compact
  // JSON.stringify output. The 1x index is pretty-printed with a
  // trailing newline; the 2x index reorders keys, escapes a member
  // name equivalently, and spells numbers non-canonically.
  const spriteNames = ["park", "arrow", "airport_11",
    "circle_11_black", "wetland_bg_11", "pedestrian_polygon"];
  const spriteIndexObject = ratio => Object.fromEntries(
    spriteNames.map((name, i) => [name, {
      width: 24 * ratio, height: 24 * ratio,
      x: i * 24 * ratio, y: 0, pixelRatio: ratio }]));
  const spriteIndex = ratio => ratio === 1
    ? encoder.encode(JSON.stringify(spriteIndexObject(1), null, 2) + "\n")
    : encoder.encode(JSON.stringify(spriteIndexObject(2))
        .replace('"park"', '"par\\u006b"')
        .replace('"pixelRatio":2', '"pixelRatio":2.0') + "\r\n");
  const spriteIndexBad = pathname => {
    if (spriteMode === "duplicate-2x" &&
        pathname === "/sprites/ofm_f384/ofm@2x.json")
      return encoder.encode('{"park":{"width":48,"height":48,"x":0,'
        + '"y":0,"pixelRatio":2},"par\\u006b":{"width":48,"height":48,'
        + '"x":0,"y":0,"pixelRatio":2}}');
    if (spriteMode === "invalid-1x" &&
        pathname === "/sprites/ofm_f384/ofm.json")
      return encoder.encode(JSON.stringify({
        park: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1,
          unexpected: true },
      }, null, 2));
    return null;
  };
  const payload = (seed, length) =>
    Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
  const fixture = new Map([
    ["/styles/liberty", encoder.encode(JSON.stringify(style, null, 2))],
    ["/planet", encoder.encode(JSON.stringify(tilejson))],
    ["/sprites/ofm_f384/ofm.json", spriteIndex(1)],
    ["/sprites/ofm_f384/ofm.png", payload(9, 40)],
    ["/sprites/ofm_f384/ofm@2x.json", spriteIndex(2)],
    ["/sprites/ofm_f384/ofm@2x.png", payload(10, 50)],
    ...plan.tiles.map((t, i) => [
      `/planet/${generation}/${t.z}/${t.x}/${t.y}.pbf`, payload(i + 1, 64 + i)]),
  ]);
  for (const u of providerUrls)
    assert.ok(fixture.has(new URL(u).pathname), `fixture missing ${u}`);
  resourceServer = createServer(tls, (req, res) => {
    const url = new URL(req.url, "https://127.0.0.1");
    fixtureHits.push(url.pathname);
    const body = url.pathname === "/styles/liberty"
      ? styleVariant()
      : spriteIndexBad(url.pathname) ?? fixture.get(url.pathname);
    if (!body) { res.writeHead(404); res.end(); return; }
    const headers = {
      "Content-Type": "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    };
    if (acaoMode === "wildcard")
      headers["Access-Control-Allow-Origin"] = "*";
    else if (acaoMode === "exact")
      headers["Access-Control-Allow-Origin"] = pageOrigin;
    res.writeHead(200, headers);
    res.end(body);
  });
  await new Promise(done => resourceServer.listen(0, "127.0.0.1", done));
  resourceOrigin = `https://127.0.0.1:${resourceServer.address().port}`;
  assert.notEqual(pageOrigin, resourceOrigin);
}
const expectedUrls = local
  ? [...new Set(providerUrls.map(u => resourceOrigin + new URL(u).pathname))]
  : providerExpectedUrls;
const expectedCounts = {
  [(local ? resourceOrigin : `https://${OFM_FIXTURE.host}`) + "/styles/liberty"]: 2,
};
const providerOrigin = local ? resourceOrigin : `https://${OFM_FIXTURE.host}`;
// Some operator environments reach the internet only through a proxy;
// Chrome must use it explicitly or platform fetch fails before any
// provider response exists. Loopback page traffic always bypasses it.
// Credentials in the proxy URL are refused (process-list exposure).
const proxyServer = local ? null
  : opts["proxy-server"] || process.env.HTTPS_PROXY ||
    process.env.https_proxy || null;
if (proxyServer) {
  const parsed = new URL(proxyServer);
  assert.ok(!parsed.username && !parsed.password,
    "refusing: proxy URL must not contain credentials");
}

// --- Runner-owned page code (injected via CDP, never served) ---
// This function is serialized into the page by the runner only. It
// is not a module a general caller can import: the two-stage real
// flow (prepare unconfirmed candidate -> runner confirm -> save)
// exists only here, bound to this runner's external observation.
async function pageSetup() {
  if (navigator.serviceWorker?.controller)
    throw new Error("service worker controls acceptance page");
  const [planMod, acceptance, profile, policy, runnerMod, confirmMod,
    acquireMod, saveMod, readbackMod, idbMod, leaseMod, fetchMod,
    renderMod] = await Promise.all([
    import("/modules/offline-map-plan.mjs"),
    import("/modules/offline-map-vector-acceptance.mjs"),
    import("/modules/offline-map-vector-device-font-profile.mjs"),
    import("/modules/offline-map-vector-real-policy.mjs"),
    import("/modules/offline-map-vector-browser-runner.mjs"),
    import("/modules/offline-map-vector-confirm.mjs"),
    import("/modules/offline-map-vector-acquire.mjs"),
    import("/modules/offline-map-vector-device-font-save.mjs"),
    import("/modules/offline-map-vector-device-font-readback.mjs"),
    import("/modules/offline-map-vector-device-font-idb.mjs"),
    import("/modules/offline-map-vector-adapter-lease.mjs"),
    import("/modules/offline-map-vector-fetch.mjs"),
    import("/modules/offline-map-vector-device-font-render.mjs"),
  ]);
  const gate = runnerMod.createRunVerdictGate();
  window.__skjResolveVerdict = (runId, seq, kind, verdict) =>
    gate.resolve(runId, seq, kind, verdict);

  window.__skjRealRun = async cfg => {
    const plan = planMod.planOfflineMapTiles(cfg.planInput);
    const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
    const confirmation = { radiusMeters: plan.radiusMeters,
      tileCount: plan.tileCount, estimatedBytes: cfg.estimatedBytes,
      provider: "OpenFreeMap", planKey: JSON.stringify(plan) };
    const described = confirmMod.describeOfflineVectorSaveConfirmation(
      { plan, estimatedBytes: cfg.estimatedBytes, destination, confirmation });
    const fail = (reason, stage, evidence = null) => ({
      stored: false, reason, stage, evidence, inventoryVerified: false,
      storageOnlyInventoryVerified: false });
    if (!described.saveCandidate) return fail(described.reason, "confirmation");
    const canonical = described.canonicalPlan;
    const bound = Object.freeze({ radiusMeters: canonical.radiusMeters,
      tileCount: canonical.tileCount,
      estimatedBytes: described.summary.estimatedBytes,
      provider: described.summary.destination,
      planKey: described.summary.planKey });
    const dest = Object.freeze({ provider: described.summary.destination,
      sends: described.summary.sends });
    const captured = policy.captureBrowserTransport(globalThis.indexedDB);
    if (!captured) return fail("real-browser-preflight-unverified", "confirmation");
    if (!policy.validateRealPreflight({
      provider: "OpenFreeMap",
      profileId: profile.DEVICE_FONT_PROFILE_ID,
      planKey: JSON.stringify(plan),
      origin: location.origin,
      reviewedAt: cfg.reviewedAt,
      termsUrl: "https://openfreemap.org/tos/",
      termsConfirmed: true, licensesConfirmed: true,
      corsWildcardConfirmed: true, webRefererConfirmed: true,
      urls: [...policy.expectedRealUrls(plan)],
    }, canonical, described.summary, captured.origin, Date.now()))
      return fail("real-browser-preflight-unverified", "confirmation");

    // One factory lease spans prepare, confirm, save, and read-back.
    let factoryLease;
    try {
      factoryLease = leaseMod.acquireOfflineVectorAdapter(globalThis.indexedDB);
    } catch { return fail("indexeddb-unavailable", "confirmation"); }
    let ambiguous = false;
    try {
      // Stage 1: prepare an unconfirmed candidate. Every fetch start
      // and response is gated on the runner's external verdict
      // before the next fetch starts or anything is saved.
      const expected = new Set(cfg.providerExpectedUrls);
      const counts = new Map([...expected].map(u =>
        [u, cfg.providerExpectedCounts[u] ?? 1]));
      let seq = 0, starts = 0, completed = 0, wildcard = 0;
      let failure = null;
      let queue = Promise.resolve();
      const startedByUrl = new Map();
      const ask = async (phase, seqN, payload) => {
        const verdictPromise = gate.wait(cfg.runId, seqN, phase,
          { timeoutMs: 10000 });
        window.__skjWitness(JSON.stringify(
          { runId: cfg.runId, phase, seq: seqN, ...payload }));
        return verdictPromise;
      };
      const gatedTransport = (providerUrl, init) => {
        const task = queue.then(async () => {
          if (failure) throw new Error(failure);
          if (!expected.has(providerUrl) ||
              (startedByUrl.get(providerUrl) ?? 0) >= counts.get(providerUrl)) {
            failure = "witness-url-rejected";
            throw new Error(failure);
          }
          const mySeq = ++seq;
          const actualUrl = cfg.resourceOrigin
            ? cfg.resourceOrigin + new URL(providerUrl).pathname
            : providerUrl;
          const startVerdict = await ask("start", mySeq, { url: actualUrl });
          if (!startVerdict.ok) {
            failure = startVerdict.reason ?? "witness-start-rejected";
            throw new Error(failure);
          }
          starts += 1;
          startedByUrl.set(providerUrl,
            (startedByUrl.get(providerUrl) ?? 0) + 1);
          let response = null, fetchError = null;
          try {
            response = await captured.transport(actualUrl, {
              method: "GET", mode: "cors", credentials: "omit",
              referrerPolicy: cfg.referrerPolicy ?? "origin",
              redirect: "error", cache: "no-store",
              signal: init?.signal ?? undefined });
          } catch (error) { fetchError = error; }
          if (!response) {
            await ask("response", mySeq, { url: actualUrl, readable: false,
              status: null, responseType: null }).catch(() => {});
            failure = "platform-fetch-failed";
            throw fetchError ?? new Error(failure);
          }
          const verdict = await ask("response", mySeq, { url: actualUrl,
            readable: true, status: response.status,
            responseType: response.type });
          if (!verdict.ok || captured.cors(response) === "rejected") {
            try { await response.body?.cancel(); } catch { /* failing */ }
            failure = verdict.ok ? "witness-response-mismatch"
              : verdict.reason ?? "raw-cors-witness-rejected";
            throw new Error(failure);
          }
          completed += 1;
          wildcard += 1; // external verdict proved raw ACAO "*"
          if (!cfg.resourceOrigin) return response;
          // Local fixture only: rebind the body to the provider URL
          // the acquire stage expects, under the run byte cap.
          const reader = response.body.getReader();
          const chunks = [];
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > cfg.estimatedBytes) {
              await reader.cancel().catch(() => {});
              failure = "observation-gate-byte-cap";
              throw new Error(failure);
            }
            chunks.push(value);
          }
          const bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
          return { ok: response.ok, status: response.status,
            url: providerUrl, redirected: false,
            body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
        });
        queue = task.catch(() => {});
        return task;
      };
      const acquired = await acquireMod.acquireOfflineVectorBundle({
        plan: canonical, estimatedBytes: bound.estimatedBytes,
        destination: dest, confirmation: bound,
        fetchImpl: gatedTransport, syntheticOnly: true,
        storageScope: "storage-only-v1",
        profileId: profile.DEVICE_FONT_PROFILE_ID });
      const evidenceOf = (confirmed = null) => ({
        radiusMeters: canonical.radiusMeters, minZoom: canonical.minZoom,
        maxZoom: canonical.maxZoom, tileCount: canonical.tileCount,
        resourceCount: acquired.entries.length,
        preliminaryRequests: acquired.preliminaryRequests,
        resourceRequests: acquired.resourceRequests,
        tileFetchStarts: acquired.session.tileFetchStarts,
        maxConcurrency: acquired.session.maxConcurrency,
        receivedBytes: acquired.session.receivedBytes,
        storedBytes: confirmed ? confirmed.storedBytes : null,
        candidateStoredBytes: acquired.totalBytes,
        fontstackCount: acquired.fontstacks.length,
        sourceMaxZoom: acquired.sourceMaxZoom,
        savedAt: confirmed ? confirmed.savedAt : null,
        profileId: profile.DEVICE_FONT_PROFILE_ID,
        realAcceptance: false,
        realRoute: !cfg.resourceOrigin,
        localFixture: Boolean(cfg.resourceOrigin),
        browserCorsAcceptedResponses: completed,
        corsWildcardObservedResponses: wildcard,
        spriteFailureIndex: acquired.spriteFailureIndex ?? null,
        spriteFailureKind: acquired.spriteFailureKind ?? null,
        scope: acquired.scope ?? null,
        storageOnlyAcquired: acquired.storageOnlyAcquired ?? false,
        storageOnlySpriteVerified:
          acquired.storageOnlySpriteVerified ?? false,
        iconReferenceCoverageVerified: false,
        renderingVerified: false,
        corsExactObserved: completed > 0 && wildcard === completed &&
          completed === acquired.preliminaryRequests + acquired.resourceRequests,
        attribution: fetchMod.OFFLINE_VECTOR_FETCH_LIMITS.attribution,
      });
      if (!acquired.acquired)
        return fail(acquired.reason, acquired.stage,
          (acquired.preliminaryRequests || acquired.resourceRequests)
            ? evidenceOf() : null);
      const total = acquired.preliminaryRequests + acquired.resourceRequests;
      if (failure || starts !== total || completed !== total ||
          wildcard !== total)
        return fail("raw-cors-witness-unavailable", "fetch", evidenceOf());
      // Stage 2: the runner's external ledger must confirm the exact
      // response set before any save. An unconfirmed candidate is
      // discarded; nothing is stored.
      const confirmVerdict = await ask("confirm", 0,
        { expectedCount: total, observedResponses: completed });
      if (!confirmVerdict.ok)
        return fail("raw-cors-witness-unavailable", "fetch", evidenceOf());
      const now = new Date();
      const saveStore = idbMod.createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: globalThis.indexedDB, scope: "storage-only-v1" });
      let saved;
      try {
        saved = await saveMod.saveOfflineVectorDeviceFontStorageOnlyBundle({
          plan: canonical, resources: acquired.resources,
          entries: acquired.entries, session: acquired.session,
          blobs: acquired.blobs, savedAt: now.toISOString(),
          nowMs: now.getTime(), store: saveStore,
          scope: "storage-only-v1" });
      } catch (error) {
        const acknowledged = (() => { try {
          return idbMod.consumeOfflineVectorDeviceFontSaveAbort(error, saveStore);
        } catch { return false; } })();
        if (!acknowledged) ambiguous = true;
        return fail("save-failed", "save", evidenceOf());
      }
      if (!saved.saved)
        return fail(saved.reason ?? "save-rejected", "save", evidenceOf());
      const confirmed = { storedBytes: saved.totalBytes, savedAt: saved.savedAt };
      let verified;
      try {
        verified = await readbackMod
          .verifyOfflineVectorDeviceFontStorageOnlyStoredBundle({
            plan: canonical, resources: acquired.resources,
            entries: acquired.entries, session: acquired.session,
            nowMs: now.getTime(), scope: "storage-only-v1",
            store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
              { indexedDB: globalThis.indexedDB,
                scope: "storage-only-v1" }) });
      } catch {
        ambiguous = true;
        return fail("read-back-failed", "read-back", evidenceOf());
      }
      if (!verified.storageOnlyInventoryVerified ||
          !verified.storageOnlyReadbackVerified ||
          verified.inventoryVerified || verified.readbackVerified ||
          verified.savedAt !== saved.savedAt) {
        ambiguous = true;
        return fail(verified.reason ?? "read-back-mismatch", "read-back",
          evidenceOf());
      }
      // Local fixture only: prove the storage-only bundle
      // cannot be consumed by the strict read-back or the
      // renderer (adapter must stay uncalled).
      let consumption = null;
      if (cfg.resourceOrigin) {
        let adapterCalls = 0;
        const strict = await readbackMod
          .verifyOfflineVectorDeviceFontStoredBundle({
            plan: canonical, resources: acquired.resources,
            entries: acquired.entries, session: acquired.session,
            nowMs: now.getTime(),
            store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
              { indexedDB: globalThis.indexedDB,
                scope: "storage-only-v1" }) });
        const rendered = await renderMod
          .consumeOfflineVectorDeviceFontStoredBundle({
            plan: canonical, resources: acquired.resources,
            entries: acquired.entries, session: acquired.session,
            nowMs: now.getTime(),
            adapter: { renderLocal() { adapterCalls += 1; } },
            store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
              { indexedDB: globalThis.indexedDB,
                scope: "storage-only-v1" }) });
        consumption = {
          strictReadbackVerified: strict.readbackVerified,
          rendererConsumed: rendered.consumed,
          rendererAdapterCalls: adapterCalls,
        };
      }
      return { stored: true, reason: null, stage: "read-back",
        evidence: evidenceOf(confirmed), inventoryVerified: false,
        storageOnlyInventoryVerified: true, consumption };
    } finally {
      if (ambiguous) factoryLease.fenced = true;
      leaseMod.releaseOfflineVectorAdapter(globalThis.indexedDB, factoryLease);
    }
  };

  // General-caller counterexample (local verification): every
  // always-ok callback / hand-made session / real flag variant must
  // be refused by the generic API, and no witness factory module
  // exists to import.
  window.__skjCallerAttempt = async cfg => {
    const plan = planMod.planOfflineMapTiles(cfg.planInput);
    const alwaysOk = async () => ({ ok: true, reason: null });
    const base = {
      plan, estimatedBytes: cfg.estimatedBytes,
      destination: { provider: "OpenFreeMap", sends: "tile-coordinates" },
      confirmation: { radiusMeters: plan.radiusMeters,
        tileCount: plan.tileCount, estimatedBytes: cfg.estimatedBytes,
        provider: "OpenFreeMap", planKey: JSON.stringify(plan) },
      profileId: profile.DEVICE_FONT_PROFILE_ID,
      indexedDB: globalThis.indexedDB,
      savedAt: new Date().toISOString(), nowMs: Date.now(),
    };
    const attempts = [];
    for (const extra of [
      { realAcceptance: true, syntheticOnly: false, realWitness: alwaysOk },
      { realAcceptance: true, syntheticOnly: false,
        realWitnessSession: Object.freeze({ verdictChannel: alwaysOk }) },
      { syntheticOnly: true, fetchImpl: async () => { throw new Error("x"); },
        realWitness: alwaysOk },
      { syntheticOnly: true, fetchImpl: async () => { throw new Error("x"); },
        realWitnessSession: { ok: true } },
    ]) {
      const r = await acceptance.acquireAndStoreOfflineVectorBundle(
        { ...base, ...extra });
      attempts.push({ stored: r.stored, reason: r.reason, stage: r.stage });
    }
    const storageAttempt = await acceptance
      .acquireAndStoreOfflineVectorBundle({
        ...base, syntheticOnly: true,
        fetchImpl: async () => { throw new Error("x"); },
        storageScope: "storage-only-v1",
      });
    let witnessModuleAvailable = true;
    try {
      await import("/modules/offline-map-vector-real-witness.mjs");
    } catch { witnessModuleAvailable = false; }
    return { attempts, witnessModuleAvailable,
      storageAttempt: { stored: storageAttempt.stored,
        reason: storageAttempt.reason, stage: storageAttempt.stage } };
  };
  return true;
}

const profileDir = mkdtempSync(join(work, "profile-"));
let chrome, ws;
const blockedExternal = [];
let current = null; // active trusted run state (Node side)
try {
  chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--disable-background-networking",
    ...(local
      ? ["--no-proxy-server",
         "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
      : proxyServer
        ? [`--proxy-server=${proxyServer}`,
           "--proxy-bypass-list=127.0.0.1;localhost"]
        : ["--no-proxy-server"]),
    `--ignore-certificate-errors-spki-list=${spkiPin}`,
    "--no-first-run", "--no-default-browser-check",
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
    "--remote-debugging-port=0", `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  const browserWsUrl = await new Promise((resolveUrl, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`DevTools timeout: ${stderr}`)), 15000);
    chrome.stderr.on("data", chunk => {
      stderr += chunk;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolveUrl(m[1]); }
    });
    chrome.once("error", e => { clearTimeout(timer); reject(e); });
    chrome.once("exit", code => { clearTimeout(timer); reject(new Error(`Chrome exited (${code})`)); });
  });
  ws = new WebSocket(browserWsUrl);
  await new Promise((done, reject) => {
    ws.addEventListener("open", done, { once: true });
    ws.addEventListener("error", () => reject(new Error("DevTools open failed")), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    for (const fn of listeners) fn(message);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject, timer } = pending.get(message.id);
    pending.delete(message.id); clearTimeout(timer);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const send = (method, params = {}, sessionId, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params, timeoutMs) => send(method, params, sessionId, timeoutMs);
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Network.enable");
  await page("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  listeners.push(message => {
    if (message.sessionId !== sessionId ||
        message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    let allow;
    if (current) {
      const decision = current.fetchGate.decide(request);
      allow = decision.allow;
      if (!allow) blockedExternal.push(decision.reason);
    } else {
      // Idle: only the document, favicon, and known module GETs.
      const url = request.url;
      const path = typeof url === "string" && url.startsWith(pageOrigin + "/")
        ? url.slice(pageOrigin.length) : null;
      const moduleName = path?.startsWith("/modules/")
        ? path.slice("/modules/".length) : null;
      allow = url === "about:blank" ||
        (request.method === "GET" && path !== null &&
          (path === "/" || path === "/favicon.ico" ||
            (moduleName && moduleNames.has(moduleName) &&
              !moduleName.includes("/"))));
      if (!allow) blockedExternal.push("idle-request-blocked");
    }
    if (allow)
      page("Fetch.continueRequest", { requestId }).catch(() => {});
    else
      page("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
        .catch(() => {});
  });
  await page("Runtime.addBinding", { name: "__skjWitness" });
  const evaluate = async (expression, timeoutMs = 30000) => {
    const result = await page("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description || "evaluation failed");
    return result.result.value;
  };
  await page("Page.navigate", { url: pageOrigin + "/" });
  await new Promise(done => setTimeout(done, 300));
  const { frameTree } = await page("Page.getFrameTree");
  const frameId = frameTree.frame.id;

  const resolveVerdict = (run, seq, kind, verdict) => {
    run.verdictLog.push({ seq, kind, ok: verdict.ok,
      reason: verdict.reason ?? null });
    return evaluate(
      `window.__skjResolveVerdict(${JSON.stringify(run.runId)}, ${seq}, ` +
      `${JSON.stringify(kind)}, ${JSON.stringify(verdict)})`).catch(() => {});
  };
  listeners.push(message => {
    if (message.sessionId !== sessionId || !current) return;
    const run = current;
    if (message.method?.startsWith("Network.")) {
      run.correlator.ingest(message);
    } else if (message.method === "Runtime.bindingCalled" &&
               message.params.name === "__skjWitness") {
      const payload = JSON.parse(message.params.payload);
      if (payload.runId !== run.runId) return;
      if (payload.phase === "start") {
        const count = (run.startCounts.get(payload.url) ?? 0) + 1;
        let ok = run.correlator.mayStart() && !run.fetchGate.failure &&
          payload.seq === run.nextStartSeq &&
          expectedUrls.includes(payload.url) &&
          count <= (expectedCounts[payload.url] ?? 1);
        // Grant the one-time pre-send permit for this exact URL;
        // Fetch.requestPaused must consume it before sending.
        if (ok) ok = run.fetchGate.grant(payload.seq, payload.url);
        if (ok) {
          run.nextStartSeq += 1;
          run.seqUrls.set(payload.seq, payload.url);
          run.startCounts.set(payload.url, count);
        }
        resolveVerdict(run, payload.seq, "start",
          { ok, reason: ok ? null
            : run.fetchGate.failure ?? run.correlator.failure ??
              "start-seq-mismatch" });
        return;
      }
      (async () => {
        if (payload.phase === "confirm") {
          if (run.confirmMode === "withhold") {
            await resolveVerdict(run, 0, "confirm",
              { ok: false, reason: "confirm-withheld" });
            return;
          }
          const gateSnap = run.fetchGate.snapshot();
          const confirmed = (!run.fetchGate.failure &&
              gateSnap.outstanding === 0 &&
              gateSnap.consumed === gateSnap.granted)
            ? run.correlator.confirmComplete()
            : { ok: false, reason: run.fetchGate.failure ??
                "fetch-permit-outstanding" };
          if (confirmed.ok) run.fetchGate.close();
          await resolveVerdict(run, 0, "confirm",
            { ok: confirmed.ok,
              reason: confirmed.ok ? null : confirmed.reason });
          return;
        }
        if (run.seqUrls.get(payload.seq) !== payload.url) {
          await resolveVerdict(run, payload.seq, "response",
            { ok: false, reason: "seq-url-mismatch" });
          return;
        }
        const deadline = Date.now() + 5000;
        while (!run.correlator.cdpComplete(payload.url) &&
               !run.correlator.failure && Date.now() < deadline)
          await new Promise(done => setTimeout(done, 20));
        let verdict;
        if (run.correlator.failure) {
          verdict = { ok: false, reason: run.correlator.failure };
        } else if (!run.correlator.cdpComplete(payload.url)) {
          verdict = { ok: false, reason: "cdp-observation-incomplete" };
        } else if (!payload.readable) {
          verdict = { ok: false, reason: "platform-fetch-failed" };
        } else {
          const ok = run.correlator.observePlatform({ url: payload.url,
            status: payload.status, responseType: payload.responseType });
          verdict = { ok, reason: ok ? null
            : run.correlator.rawAcao(payload.url) !== "*"
              ? "raw-cors-unverified" : run.correlator.failure ?? "gate-rejected" };
        }
        await resolveVerdict(run, payload.seq, "response", verdict);
      })();
    }
  });

  // Load modules and install runner-owned page code before any run,
  // so module GETs never enter a run's observation ledger.
  await evaluate(`(${pageSetup.toString()})()`);

  const providerExpectedCounts = { [OFM_FIXTURE.styleUrl]: 2 };
  async function runTrusted({ runId, referrerPolicy = "origin",
      confirmMode = "confirm" }) {
    const ledger = createBrowserObservationLedger({
      runId, planKey, generation, origin: pageOrigin,
      expectedUrls, expectedCounts,
    });
    const correlator = createCdpObservationCorrelator({
      ledger, sessionId, frameId, pageOrigin, expectedUrls, expectedCounts,
    });
    const fetchGate = createFetchStartGate({
      expectedUrls, expectedCounts, providerOrigin, pageOrigin,
      moduleNames: [...moduleNames],
    });
    const run = { runId, ledger, correlator, fetchGate, confirmMode,
      nextStartSeq: 1, seqUrls: new Map(), startCounts: new Map(),
      verdictLog: [] };
    const hitsBefore = fixtureHits.length;
    current = run;
    try {
      const out = await evaluate(`window.__skjRealRun(${JSON.stringify({
        runId, planInput, estimatedBytes, reviewedAt, resourceOrigin,
        providerExpectedUrls, providerExpectedCounts, referrerPolicy,
      })})`, 90000);
      return { out, evidence: correlator.finalize(),
        fetchGate: fetchGate.snapshot(), verdicts: run.verdictLog,
        arrivals: fixtureHits.length - hitsBefore,
        correlatorFailure: correlator.failure };
    } finally { current = null; }
  }

  // Native-IndexedDB inventory (aggregate + internal digests only).
  const inventoryExpression = storageOnly => `(async () => {
    const idb = await import(
      "/modules/offline-map-vector-device-font-idb.mjs");
    const cfg = ${storageOnly}
      ? idb.OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB
      : idb.OFFLINE_VECTOR_DEVICE_FONT_IDB;
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(cfg.databaseName, cfg.version);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const readAll = store => new Promise((resolve, reject) => {
        // A never-opened database (the strict one, in the
        // storage-only flow) has no stores yet: that is the
        // empty inventory, not an error.
        if (!db.objectStoreNames.contains(store)) {
          resolve({ values: [], keys: [] });
          return;
        }
        const tx = db.transaction(store, "readonly").objectStore(store);
        const get = tx.getAll(), keys = tx.getAllKeys();
        let values, ks;
        get.onsuccess = () => { values = get.result;
          if (ks) resolve({ values, keys: ks }); };
        keys.onsuccess = () => { ks = keys.result;
          if (values) resolve({ values, keys: ks }); };
        get.onerror = keys.onerror = () => reject(get.error ?? keys.error);
      });
      const meta = await readAll(cfg.metaStore);
      const resources = await readAll(cfg.resourceStore);
      const rows = resources.values.map((row, i) => ({
        key: String(resources.keys[i]), kind: row.kind, id: row.id,
        bytes: row.bytes instanceof Uint8Array ? row.bytes
          : new Uint8Array(row.bytes),
      })).sort((a, b) => a.key.localeCompare(b.key));
      const hex = buf => [...new Uint8Array(buf)]
        .map(b => b.toString(16).padStart(2, "0")).join("");
      const enc = new TextEncoder();
      const keyDigest = hex(await crypto.subtle.digest("SHA-256",
        enc.encode(JSON.stringify(rows.map(r => r.key)))));
      const chunks = [];
      let total = 0;
      for (const row of rows) {
        const head = enc.encode(row.key + "\\0" + row.kind + "\\0" +
          row.id + "\\0" + row.bytes.length + "\\0");
        chunks.push(head, row.bytes);
        total += head.length + row.bytes.length;
      }
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset);
        offset += chunk.length; }
      return {
        metaCount: meta.values.length,
        metaKeys: meta.keys.map(String),
        savedAt: meta.values[0]?.savedAt ?? null,
        profileId: meta.values[0]?.profileId ?? null,
        scope: meta.values[0]?.scope ?? null,
        iconReferenceCoverageVerified:
          meta.values[0]?.iconReferenceCoverageVerified ?? null,
        renderingVerified: meta.values[0]?.renderingVerified ?? null,
        resourceCount: rows.length,
        storedBytes: rows.reduce((sum, r) => sum + r.bytes.length, 0),
        kinds: rows.reduce((acc, r) => {
          acc[r.kind] = (acc[r.kind] ?? 0) + 1; return acc; }, {}),
        keyDigest,
        contentDigest: hex(await crypto.subtle.digest("SHA-256", joined)),
      };
    } finally { db.close(); }
  })()`;
  const snapshot = () => evaluate(inventoryExpression(true));
  const strictSnapshot = () => evaluate(inventoryExpression(false));
  const sameSnapshot = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const startedAt = new Date().toISOString();
  const scenarios = [];
  let caller = null;
  let normal;
  if (local) {
    // Trusted normal case: the only scenario that may save.
    normal = await runTrusted({ runId: "local-normal" });
    scenarios.push({ name: "trusted-normal", ...summarize(normal) });
    const saved = await snapshot();
    const strictSaved = await strictSnapshot();
    // General caller: always-ok callback/session refused, zero
    // arrivals, old save unchanged.
    const hitsBeforeCaller = fixtureHits.length;
    const blockedBeforeCaller = blockedExternal.length;
    const callerOut = await evaluate(`window.__skjCallerAttempt(${
      JSON.stringify({ planInput, estimatedBytes })})`);
    caller = { ...callerOut,
      arrivals: fixtureHits.length - hitsBeforeCaller,
      blockedProbes: blockedExternal.length - blockedBeforeCaller,
      snapshotUnchanged: sameSnapshot(saved, await snapshot()) };
    // Negative trusted cases: each stops without saving.
    for (const [name, mode, extra] of [
      ["raw-acao-missing", "missing", {}],
      ["raw-acao-mismatch", "exact", {}],
      ["referer-mismatch", "wildcard", { referrerPolicy: "no-referrer" }],
      ["unconfirmed", "wildcard", { confirmMode: "withhold" }],
    ]) {
      acaoMode = mode;
      try {
        const run = await runTrusted({ runId: `local-${name}`, ...extra });
        scenarios.push({ name, ...summarize(run),
          snapshotUnchanged: sameSnapshot(saved, await snapshot()),
          strictSnapshotUnchanged:
            sameSnapshot(strictSaved, await strictSnapshot()) });
      } finally { acaoMode = "wildcard"; }
    }
    // F4 negatives: one bad sprite index (duplicate keys on 2x,
    // invalid structure on 1x) is refused after the full fetch,
    // before any save, with the old save unchanged.
    for (const [name, mode] of [
      ["sprite-duplicate-2x", "duplicate-2x"],
      ["sprite-invalid-1x", "invalid-1x"],
    ]) {
      spriteMode = mode;
      try {
        const run = await runTrusted({ runId: `local-${name}` });
        scenarios.push({ name, ...summarize(run),
          snapshotUnchanged: sameSnapshot(saved, await snapshot()),
          strictSnapshotUnchanged:
            sameSnapshot(strictSaved, await strictSnapshot()) });
      } finally { spriteMode = "normal"; }
    }
    // F5 negatives: an unknown icon expression and a missing
    // static icon are refused after the full fetch, before
    // any save, with both databases unchanged.
    for (const [name, mode] of [
      ["unknown-icon", "unknown-icon"],
      ["missing-static", "missing-static"],
    ]) {
      styleMode = mode;
      try {
        const run = await runTrusted({ runId: `local-${name}` });
        scenarios.push({ name, ...summarize(run),
          snapshotUnchanged: sameSnapshot(saved, await snapshot()),
          strictSnapshotUnchanged:
            sameSnapshot(strictSaved, await strictSnapshot()) });
      } finally { styleMode = "normal"; }
    }
  } else {
    normal = await runTrusted({ runId: "real-440" });
  }
  function summarize(run) {
    return {
      stored: run.out.stored, stage: run.out.stage, reason: run.out.reason,
      arrivals: run.arrivals,
      fetchGate: run.fetchGate,
      witnessOk: run.evidence.ok,
      witnessReason: run.evidence.reason ?? null,
      observedResponses: run.evidence.observedResponses,
      expectedCount: run.evidence.expectedCount,
      corsWildcardObservedResponses:
        run.out.evidence?.corsWildcardObservedResponses ?? null,
      spriteFailureIndex: run.out.evidence?.spriteFailureIndex ?? null,
      spriteFailureKind: run.out.evidence?.spriteFailureKind ?? null,
      scope: run.out.evidence?.scope ?? null,
      storageOnlyInventoryVerified:
        run.out.storageOnlyInventoryVerified ?? false,
      inventoryVerified: run.out.inventoryVerified ?? false,
      consumption: run.out.consumption ?? null,
    };
  }

  // Persistence across a document reopen in the same profile/origin
  // (F3): capture the verified inventory before reload, wait for a
  // genuinely new document / execution context (not a fixed sleep),
  // then require the reopened inventory to match exactly. Only
  // aggregate values are reported.
  const out = normal.out;
  let reopen = null;
  let reopenVerified = false;
  if (out.stored) {
    const before = await snapshot();
    const beforeOrigin = await evaluate(
      "window.__skjBeforeReload = performance.timeOrigin; " +
      "performance.timeOrigin");
    await page("Page.reload", { ignoreCache: true });
    const deadline = Date.now() + 15000;
    let newDocument = false;
    while (Date.now() < deadline) {
      try {
        const state = await evaluate(
          "({ ready: document.readyState, origin: performance.timeOrigin," +
          " marker: window.__skjBeforeReload ?? null })");
        if (state.ready === "complete" && state.marker === null &&
            state.origin > beforeOrigin) { newDocument = true; break; }
      } catch { /* context replaced mid-navigation; keep waiting */ }
      await new Promise(done => setTimeout(done, 50));
    }
    assert.ok(newDocument, "reopen: new document/context not confirmed");
    const after = await snapshot();
    reopenVerified = reopenEvidenceMatches(before, after) &&
      after.profileId === DEVICE_FONT_PROFILE_ID &&
      after.scope === "storage-only-v1" &&
      after.iconReferenceCoverageVerified === false &&
      after.renderingVerified === false &&
      JSON.stringify(after.metaKeys) === JSON.stringify(before.metaKeys);
    reopen = {
      metaCount: after.metaCount, savedAt: after.savedAt,
      profileId: after.profileId, scope: after.scope,
      iconReferenceCoverageVerified:
        after.iconReferenceCoverageVerified,
      renderingVerified: after.renderingVerified,
      resourceCount: after.resourceCount,
      storedBytes: after.storedBytes, kinds: after.kinds,
      newDocument, reopenVerified,
    };
  }

  if (local) {
    const byName = Object.fromEntries(scenarios.map(s => [s.name, s]));
    const total = providerUrls.length;
    assert.equal(byName["trusted-normal"].stored, true,
      `trusted normal not stored: ${byName["trusted-normal"].reason}`);
    assert.equal(byName["trusted-normal"].arrivals, total);
    assert.equal(byName["trusted-normal"].fetchGate.granted, total);
    assert.equal(byName["trusted-normal"].fetchGate.consumed, total);
    assert.equal(byName["trusted-normal"].fetchGate.outstanding, 0);
    assert.equal(byName["trusted-normal"].witnessOk, true);
    assert.equal(byName["trusted-normal"].scope, "storage-only-v1");
    assert.equal(
      byName["trusted-normal"].storageOnlyInventoryVerified, true);
    assert.equal(byName["trusted-normal"].inventoryVerified, false);
    assert.deepEqual(byName["trusted-normal"].consumption, {
      strictReadbackVerified: false, rendererConsumed: false,
      rendererAdapterCalls: 0,
    });
    assert.equal(caller.arrivals, 0, "general caller reached the fixture");
    assert.equal(caller.witnessModuleAvailable, false);
    assert.equal(caller.snapshotUnchanged, true,
      "general caller changed the old save");
    assert.ok(caller.attempts.every(a => a.stored === false &&
      a.reason === "real-acquisition-unapproved"),
      "general caller attempt was not refused");
    assert.equal(caller.storageAttempt.stored, false);
    assert.equal(caller.storageAttempt.reason,
      "storage-scope-unapproved");
    for (const name of ["raw-acao-missing", "raw-acao-mismatch",
      "referer-mismatch"]) {
      assert.equal(byName[name].stored, false, `${name} saved`);
      assert.equal(byName[name].arrivals, 1,
        `${name} did not stop after the first response`);
      assert.equal(byName[name].snapshotUnchanged, true,
        `${name} changed the old save`);
    }
    assert.equal(byName.unconfirmed.stored, false, "unconfirmed saved");
    assert.equal(byName.unconfirmed.arrivals, total);
    assert.equal(byName.unconfirmed.snapshotUnchanged, true,
      "unconfirmed changed the old save");
    for (const [name, reason, indexId, kind] of [
      ["sprite-duplicate-2x", "invalid-sprite-json", "ofm@2x.json",
        "duplicate"],
      ["sprite-invalid-1x", "invalid-sprite-icon", "ofm.json",
        "structure"],
    ]) {
      assert.equal(byName[name].stored, false, `${name} saved`);
      assert.equal(byName[name].stage, "verify", `${name} stage`);
      assert.equal(byName[name].reason, reason, `${name} reason`);
      assert.equal(byName[name].spriteFailureIndex, indexId,
        `${name} failure index`);
      assert.equal(byName[name].spriteFailureKind, kind,
        `${name} failure kind`);
      assert.equal(byName[name].arrivals, total,
        `${name} did not fetch the full set before refusing`);
      assert.equal(byName[name].snapshotUnchanged, true,
        `${name} changed the old save`);
    }
    for (const [name, reason] of [
      ["unknown-icon", "unknown-image-expression"],
      ["missing-static", "missing-sprite-icon"],
    ]) {
      assert.equal(byName[name].stored, false, `${name} saved`);
      assert.equal(byName[name].stage, "verify", `${name} stage`);
      assert.equal(byName[name].reason, reason, `${name} reason`);
      assert.equal(byName[name].arrivals, total,
        `${name} did not fetch the full set before refusing`);
      assert.equal(byName[name].snapshotUnchanged, true,
        `${name} changed the old save`);
      assert.equal(byName[name].strictSnapshotUnchanged, true,
        `${name} changed the strict database`);
    }
    assert.equal(reopenVerified, true, "reopen inventory mismatch");
    assert.equal(reopen.scope, "storage-only-v1");
    assert.equal(reopen.iconReferenceCoverageVerified, false);
    assert.equal(reopen.renderingVerified, false);
    console.log(JSON.stringify({
      localFixture: true, startedAt, finishedAt: new Date().toISOString(),
      providerCommunication: 0,
      scenarios, caller, reopen,
      blockedExternalCount: blockedExternal.length,
    }, null, 2));
  } else {
    const evidence = normal.evidence;
    const report = {
      startedAt,
      finishedAt: new Date().toISOString(),
      stored: out.stored,
      stage: out.stage,
      reason: out.reason,
      inventoryVerified: out.inventoryVerified,
      storageOnlyInventoryVerified:
        out.storageOnlyInventoryVerified ?? false,
      evidence: out.evidence,
      witness: {
        ok: evidence.ok, reason: evidence.reason ?? null,
        observedResponses: evidence.observedResponses,
        expectedCount: evidence.expectedCount,
        generation: evidence.generation,
      },
      reopen,
      blockedExternalCount: blockedExternal.length,
      fetchGate: normal.fetchGate,
      verdicts: normal.verdicts,
      correlatorFailure: normal.correlatorFailure,
    };
    console.log(JSON.stringify(report, null, 2));
    assert.equal(out.stored, true, `real acceptance not stored: ${out.reason}`);
    assert.equal(evidence.ok, true, `witness ledger not ok: ${evidence.reason}`);
    assert.equal(reopen?.metaCount, 1, "reopen readback missing");
    assert.equal(reopen.resourceCount, out.evidence.resourceCount,
      "reopen resource count mismatch");
    assert.equal(reopen.storedBytes, out.evidence.storedBytes,
      "reopen stored bytes mismatch");
    assert.equal(reopen.savedAt, out.evidence.savedAt,
      "reopen savedAt mismatch");
    assert.equal(reopen.kinds.glyph ?? 0, 0, "glyph resources stored");
    assert.equal(reopen.profileId, DEVICE_FONT_PROFILE_ID,
      "reopen profile mismatch");
    assert.equal(reopen.scope, "storage-only-v1",
      "reopen scope mismatch");
    assert.equal(reopen.iconReferenceCoverageVerified, false,
      "icon coverage must stay unverified");
    assert.equal(reopen.renderingVerified, false,
      "rendering must stay unverified");
    assert.equal(out.storageOnlyInventoryVerified, true,
      "storage-only inventory not verified");
    assert.equal(out.inventoryVerified, false,
      "strict inventory must stay unverified");
    assert.equal(reopenVerified, true,
      "reopen key/content digest mismatch");
    assert.equal(normal.fetchGate.failure, null,
      `fetch gate failure: ${normal.fetchGate.failure}`);
    assert.equal(blockedExternal.length, 0, "blocked request during run");
  }
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  if (chrome?.pid && chrome.exitCode === null) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
    await new Promise(done => { chrome.once("exit", done); setTimeout(done, 5000); });
  }
  pageServer.closeAllConnections?.();
  await new Promise(done => pageServer.close(done));
  if (resourceServer) {
    resourceServer.closeAllConnections?.();
    await new Promise(done => resourceServer.close(done));
  }
  rmSync(work, { recursive: true, force: true });
}
