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
 * It proves on the same local HTTPS/CDP path: a known strict
 * bundle is seeded through the strict save before anything else
 * (F8 baseline; the storage-only database is absent before the
 * normal save) and stays byte-identical through every scenario;
 * a general caller's always-ok callback/session and
 * storage-scope selection are refused with zero arrivals and
 * the old save unchanged; only the trusted runner's normal
 * case saves (upstream Liberty dynamic icon shapes + static
 * patterns, non-canonical sprite-index JSON on both indexes,
 * F4) into the dedicated storage-only database, with explicit
 * storage-only flag gates (acquired/saved/read-back/inventory/
 * sprite) and every strict flag false, and renderer/strict-
 * read-back consumption refused as invalid-stored-bundle
 * (the strict meta-shape rejection of the storage-only meta,
 * with no exception); raw ACAO missing/mismatch,
 * Referer mismatch, an unconfirmed (withheld confirm) run, a
 * duplicate-key 2x sprite index, a structurally invalid 1x
 * sprite index, an unknown icon expression, and a missing
 * static icon stop without saving; storage-only fault scenarios
 * (quota abort with acknowledged rollback and retry, meta
 * planDigest mutation, commit outcome-unknown, read-back
 * outcome-unknown) prove any committed bundle is the
 * candidate (row digests vs the pre-fault bundle, meta
 * plan/entries digests vs the candidate), keep the strict
 * baseline, fence the next
 * run where the outcome is unknown or mismatched (zero
 * arrivals), and reload/reinject between fence scenarios; F1
 * start-permit arrival counts are exact; and the F3/F8
 * native-IndexedDB reopen inventory (full meta, key set, every
 * row key/content digest, meta count/bytes cross-checked
 * against the actual rows) matches after a new document loads,
 * while a reopen-only meta mutation is recorded as not
 * accepted. Real mode seeds nothing: it checks the strict
 * database with indexedDB.databases() before the run (never
 * opening an absent database) and requires it absent or
 * byte-identical at the end.
 *
 * Printed evidence is aggregate only (counts, bytes, verdicts); it
 * contains no raw URLs, location input, or resource bodies.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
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
import { removeOwnedDir, signalGroup, terminateGroup }
  from "./process-cleanup.mjs";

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
  // Forward termination to the real runner so it can reclaim its
  // Chrome group instead of being orphaned (F4).
  let forwarded = null;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      forwarded = signal;
      try { child.kill(signal); } catch { /* already exited */ }
    });
  }
  const childCode = await new Promise(done =>
    child.once("exit", code => done(code ?? 1)));
  const signo = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[forwarded];
  process.exit(signo ? 128 + signo : childCode);
}
assert.equal(typeof WebSocket, "function", "WebSocket client unavailable");

// --- Throwaway loopback certificate, pinned by SPKI fingerprint ---
const work = mkdtempSync(join(tmpdir(), "skj-offline-real-"));
// Owned-resource cleanup (F4): one idempotent promise shared by the
// normal finally path and the signal handlers. The whole Chrome
// process group is terminated and confirmed gone (SIGTERM, bounded
// wait, SIGKILL only if still present) before the owned temp dir is
// removed; if the group cannot be confirmed gone the dir is
// preserved and cleanup fails instead of deleting under a live
// writer. Cleanup logs go to stderr only, so the local-fixture
// stdout single-JSON contract is never disturbed.
let chrome, ws;
const servers = [];
let interrupted = null;
let cleanupPromise = null;
const cleanup = () => cleanupPromise ??= (async () => {
  try { ws?.close(); } catch { /* already closed */ }
  let failure = null;
  if (chrome?.pid) {
    const { gone } = await terminateGroup(chrome.pid,
      { termGraceMs: 5000, killGraceMs: 5000 });
    if (!gone) failure = new Error(
      `Chrome process group ${chrome.pid} did not stop; ` +
      `preserving owned temp dir ${work}`);
  }
  for (const server of servers) {
    server.closeAllConnections?.();
    await Promise.race([
      new Promise(done => server.close(done)),
      new Promise(done => setTimeout(done, 2000)),
    ]);
  }
  if (!failure) removeOwnedDir(work);
  if (failure) throw failure;
})();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (interrupted) {
      // Second signal: stop waiting politely for the owned group.
      if (chrome?.pid) {
        try { signalGroup(chrome.pid, "SIGKILL"); } catch { /* gone */ }
      }
      return;
    }
    interrupted = signal;
    const signo = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal];
    cleanup().then(
      () => process.exit(128 + signo),
      (error) => {
        console.error(`runner cleanup failed: ${error.message}`);
        process.exit(128 + signo);
      });
  });
}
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
servers.push(pageServer);
const pageOrigin = `https://127.0.0.1:${pageServer.address().port}`;

// --- Local fixture resource origin (synthetic, loopback only) ---
let resourceOrigin = null;
// Distinct-origin isolation probe (F3, local fixture only): a third
// loopback HTTPS origin that is never allowed. It shares the pinned
// fixture certificate, so only the Fetch idle policy can block a
// request to it; arrivals and raw connections are counted so that
// "blocked before sending" is observed, not assumed. In real mode
// these stay null/empty and nothing here runs.
let probeOrigin = null;
const probeHits = [];
let probeConnections = 0;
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
  // F7: florist/furniture are required static names (the match
  // expression's literal labels), so both indexes carry them.
  const spriteNames = ["park", "arrow", "airport_11",
    "circle_11_black", "wetland_bg_11", "pedestrian_polygon",
    "florist", "furniture"];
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
  servers.push(resourceServer);
  resourceOrigin = `https://127.0.0.1:${resourceServer.address().port}`;
  assert.notEqual(pageOrigin, resourceOrigin);
  const probeServer = createServer(tls, (req, res) => {
    probeHits.push(req.url);
    // ACAO * on purpose: if blocking ever leaked, the page fetch
    // would readable-succeed and the failure could not hide behind
    // a CORS rejection.
    res.writeHead(200, {
      "Content-Type": "text/plain",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    res.end("isolation probe reached");
  });
  probeServer.on("connection", () => { probeConnections += 1; });
  await new Promise(done => probeServer.listen(0, "127.0.0.1", done));
  servers.push(probeServer);
  probeOrigin = `https://127.0.0.1:${probeServer.address().port}`;
  assert.notEqual(probeOrigin, pageOrigin);
  assert.notEqual(probeOrigin, resourceOrigin);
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
    renderMod, resourcesMod] = await Promise.all([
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
    import("/modules/offline-map-vector-resources.mjs"),
  ]);
  const gate = runnerMod.createRunVerdictGate();
  window.__skjResolveVerdict = (runId, seq, kind, verdict) =>
    gate.resolve(runId, seq, kind, verdict);

  // F8 explicit flag gates: a storage-only stage result must
  // carry its storage-only flag true, the exact scope, and
  // every strict flag that stage defines explicitly false --
  // a missing flag fails just like true/null does, and any
  // other strict flag present must also be exactly false.
  // Which flags a stage defines differs: acquire defines no
  // readback/glyphs flag, save additionally defines no bundle
  // flag, read-back defines all of them.
  const STRICT_FLAGS = ["spriteVerified", "bundleVerified",
    "inventoryVerified", "readbackVerified", "glyphsVerified",
    "iconReferenceCoverageVerified", "renderingVerified"];
  const ACQUIRE_STRICT_FLAGS = ["spriteVerified", "bundleVerified",
    "inventoryVerified", "iconReferenceCoverageVerified",
    "renderingVerified"];
  const SAVE_STRICT_FLAGS = ["spriteVerified", "inventoryVerified",
    "iconReferenceCoverageVerified", "renderingVerified"];
  const READBACK_STRICT_FLAGS = STRICT_FLAGS;
  const strictFlagsFalse = (result, required) => Boolean(result) &&
    required.every(name => result[name] === false) &&
    STRICT_FLAGS.every(name => !(name in result) ||
      result[name] === false);
  // Evidence flag merge: the latest stage that defines a flag
  // wins; null means no stage reached defines it. A false is
  // never synthesized for a stage that did not return one.
  const flagValues = (...results) => Object.fromEntries(
    STRICT_FLAGS.map(name => [name,
      results.find(r => r && name in r)?.[name] ?? null]));

  // F8 strict baseline seed (local fixture only, called by the
  // runner before the normal save): a known static-icon bundle
  // saved through the strict save into the strict database and
  // verified through the strict read-back, so every later
  // scenario can prove the strict database stayed identical.
  // No fetch: the bundle is constructed in-page.
  window.__skjSeedStrict = async cfg => {
    const plan = planMod.planOfflineMapTiles(cfg.planInput);
    const host = cfg.host;
    const encoder = new TextEncoder();
    const encode = value => encoder.encode(JSON.stringify(value));
    const style = encode({
      version: 8,
      sources: { openmaptiles: { type: "vector",
        url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
      sprite: `${host}/sprites/ofm_f384/ofm`,
      glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
      layers: [
        { id: "background", type: "background" },
        { id: "label", type: "symbol", source: "openmaptiles",
          "source-layer": "place",
          layout: { "text-field": "{name:ja}",
            "text-font": ["Noto Sans Regular"],
            "icon-image": "shield" } },
      ],
    });
    const built = resourcesMod.buildOfflineVectorDeviceFontResourceList({
      plan, styleBytes: style,
      tilejsonBytes: encode({
        tilejson: "3.0.0",
        tiles: [`${host}/planet/${cfg.generation}/{z}/{x}/{y}.pbf`],
        attribution: "© OpenMapTiles Data from OpenStreetMap",
        minzoom: 0, maxzoom: 14,
      }),
    });
    if (!built.built)
      return { seeded: false, reason: built.reason ?? "not-built" };
    const blobs = built.resources.map(resource => {
      let bytes;
      if (resource.kind === "style") bytes = style;
      else if (resource.id === "ofm.json")
        bytes = encode(Object.fromEntries(
          ["shield", "florist", "furniture"].map((name, i) =>
            [name, { width: 20, height: 20, x: i * 20, y: 0,
              pixelRatio: 1 }])));
      else if (resource.id === "ofm@2x.json")
        bytes = encode(Object.fromEntries(
          ["shield", "florist", "furniture"].map((name, i) =>
            [name, { width: 40, height: 40, x: i * 40, y: 0,
              pixelRatio: 2 }])));
      else bytes = encoder.encode(
        `synthetic-${resource.kind}-${resource.id}`);
      return { kind: resource.kind, id: resource.id, bytes };
    });
    const hex = buf => [...new Uint8Array(buf)]
      .map(b => b.toString(16).padStart(2, "0")).join("");
    const entries = [];
    for (const blob of blobs)
      entries.push({ kind: blob.kind, id: blob.id,
        byteCount: blob.bytes.byteLength,
        sha256: hex(await crypto.subtle.digest("SHA-256", blob.bytes)) });
    const session = { tileFetchStarts: plan.tileCount, maxConcurrency: 1,
      receivedBytes: entries.reduce((sum, e) => sum + e.byteCount, 0) };
    const now = new Date();
    const saved = await saveMod.saveOfflineVectorDeviceFontBundle({
      plan, resources: built.resources, entries, session, blobs,
      savedAt: now.toISOString(), nowMs: now.getTime(),
      store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
        { indexedDB: globalThis.indexedDB }) });
    if (!saved.saved || saved.spriteVerified !== true ||
        saved.storageOnlySaved !== false ||
        saved.inventoryVerified !== false ||
        saved.renderingVerified !== false ||
        saved.iconReferenceCoverageVerified !== false ||
        saved.resourceCount !== blobs.length ||
        saved.totalBytes !== session.receivedBytes)
      return { seeded: false, reason: saved.reason ?? "seed-save-gate",
        spriteVerified: saved.spriteVerified ?? null };
    const verified = await readbackMod
      .verifyOfflineVectorDeviceFontStoredBundle({
        plan, resources: built.resources, entries, session,
        nowMs: now.getTime(),
        store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
          { indexedDB: globalThis.indexedDB }) });
    if (!verified.readbackVerified || !verified.inventoryVerified ||
        verified.spriteVerified !== true ||
        verified.storageOnlyReadbackVerified !== false ||
        verified.storageOnlyInventoryVerified !== false ||
        verified.glyphsVerified !== false ||
        verified.bundleVerified !== false ||
        verified.iconReferenceCoverageVerified !== false ||
        verified.renderingVerified !== false ||
        verified.savedAt !== saved.savedAt ||
        verified.resourceCount !== saved.resourceCount ||
        verified.totalBytes !== saved.totalBytes)
      return { seeded: false,
        reason: verified.reason ?? "seed-readback-gate" };
    return { seeded: true, reason: null, savedAt: saved.savedAt,
      resourceCount: saved.resourceCount, totalBytes: saved.totalBytes,
      profileId: saved.profileId, spriteVerified: saved.spriteVerified,
      readbackVerified: verified.readbackVerified,
      readbackSpriteVerified: verified.spriteVerified,
      inventoryVerified: verified.inventoryVerified,
      storageOnlySaved: saved.storageOnlySaved,
      storageOnlyReadbackVerified: verified.storageOnlyReadbackVerified,
      storageOnlyInventoryVerified:
        verified.storageOnlyInventoryVerified,
      glyphsVerified: verified.glyphsVerified,
      bundleVerified: verified.bundleVerified,
      iconReferenceCoverageVerified:
        verified.iconReferenceCoverageVerified,
      renderingVerified: verified.renderingVerified };
  };

  window.__skjRealRun = async cfg => {
    const plan = planMod.planOfflineMapTiles(cfg.planInput);
    const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
    const confirmation = { radiusMeters: plan.radiusMeters,
      tileCount: plan.tileCount, estimatedBytes: cfg.estimatedBytes,
      provider: "OpenFreeMap", planKey: JSON.stringify(plan) };
    const described = confirmMod.describeOfflineVectorSaveConfirmation(
      { plan, estimatedBytes: cfg.estimatedBytes, destination, confirmation });
    // F8 fault injection is local-fixture only; a fault named
    // on the real route refuses before any fetch or storage.
    const fault = cfg.fault ?? null;
    // Candidate plan/entries digests, computed in-page after
    // the acquire gate so the runner can prove a committed
    // bundle is this candidate. Internal only: summarize()
    // never copies them into printed evidence.
    let candidateDigests = null;
    // inventoryVerified/storageOnlyInventoryVerified are
    // read-back-stage claims: null (never a synthesized
    // false) when the read-back stage did not return.
    const fail = (reason, stage, evidence = null, extra = {}) => ({
      stored: false, reason, stage, evidence, candidateDigests,
      inventoryVerified: extra.inventoryVerified ?? null,
      storageOnlyInventoryVerified:
        extra.storageOnlyInventoryVerified ?? null,
      consumption: extra.consumption ?? null,
      outcomeClass: extra.outcomeClass ?? null,
      fault, faultErrorName: extra.faultErrorName ?? null,
      faultCauseName: extra.faultCauseName ?? null,
      acknowledgedAbort: extra.acknowledgedAbort ?? false });
    // Unknown fault names refuse before any fetch or storage;
    // they must never fall through the fault branches into a
    // silently normal save.
    const KNOWN_FAULTS = ["quota-abort", "meta-mutation",
      "commit-unknown", "readback-unknown"];
    if (fault !== null && !KNOWN_FAULTS.includes(fault))
      return fail("unknown-fault", "confirmation");
    if (fault && !cfg.resourceOrigin)
      return fail("fault-injection-unapproved", "confirmation");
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
      // Stage results are kept so evidence and gates carry the
      // real flag values each stage returned, never constants.
      let saveResult = null, readbackResult = null;
      let attemptedSavedAt = null;
      const evidenceOf = () => ({
        radiusMeters: canonical.radiusMeters, minZoom: canonical.minZoom,
        maxZoom: canonical.maxZoom, tileCount: canonical.tileCount,
        resourceCount: acquired.entries.length,
        preliminaryRequests: acquired.preliminaryRequests,
        resourceRequests: acquired.resourceRequests,
        tileFetchStarts: acquired.session.tileFetchStarts,
        maxConcurrency: acquired.session.maxConcurrency,
        receivedBytes: acquired.session.receivedBytes,
        storedBytes: saveResult?.saved ? saveResult.totalBytes : null,
        candidateStoredBytes: acquired.totalBytes,
        totalBytes: readbackResult?.totalBytes ??
          saveResult?.totalBytes ?? acquired.totalBytes ?? null,
        fontstackCount: acquired.fontstacks.length,
        sourceMaxZoom: acquired.sourceMaxZoom,
        savedAt: readbackResult?.savedAt ?? saveResult?.savedAt ?? null,
        attemptedSavedAt,
        profileId: readbackResult?.profileId ?? saveResult?.profileId ??
          acquired.profileId ?? null,
        realAcceptance: false,
        realRoute: !cfg.resourceOrigin,
        localFixture: Boolean(cfg.resourceOrigin),
        browserCorsAcceptedResponses: completed,
        corsWildcardObservedResponses: wildcard,
        spriteFailureIndex: acquired.spriteFailureIndex ?? null,
        spriteFailureKind: acquired.spriteFailureKind ?? null,
        scope: readbackResult?.scope ?? saveResult?.scope ??
          acquired.scope ?? null,
        // Null = that stage never returned (or returned no
        // such flag); explicit false only from a stage result.
        storageOnlyAcquired: acquired.storageOnlyAcquired ?? null,
        storageOnlySpriteVerified:
          acquired.storageOnlySpriteVerified ?? null,
        storageOnlySaved: saveResult?.storageOnlySaved ?? null,
        storageOnlyReadbackVerified:
          readbackResult?.storageOnlyReadbackVerified ?? null,
        storageOnlyInventoryVerified:
          readbackResult?.storageOnlyInventoryVerified ?? null,
        ...flagValues(readbackResult, saveResult, acquired),
        corsExactObserved: completed > 0 && wildcard === completed &&
          completed === acquired.preliminaryRequests + acquired.resourceRequests,
        attribution: fetchMod.OFFLINE_VECTOR_FETCH_LIMITS.attribution,
      });
      // Consumption probe (local fixture): the storage-only
      // bundle must be refused by the strict read-back and by
      // the renderer, with the renderer adapter never called.
      // Run on the success path and on fault paths where a
      // bundle (previous or newly committed) is in place.
      const probeConsumption = async () => {
        let adapterCalls = 0;
        // A thrown exception is recorded in *Threw, never as
        // the refusal reason: the runner asserts no throw and
        // the exact refusal reason, so an exception cannot
        // masquerade as a scope/meta-shape refusal.
        const probe = { strictReadbackVerified: false,
          strictReason: null, strictThrew: null,
          rendererConsumed: false, rendererReason: null,
          rendererThrew: null, rendererAdapterCalls: 0 };
        try {
          const strict = await readbackMod
            .verifyOfflineVectorDeviceFontStoredBundle({
              plan: canonical, resources: acquired.resources,
              entries: acquired.entries, session: acquired.session,
              nowMs: Date.now(),
              store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
                { indexedDB: globalThis.indexedDB,
                  scope: "storage-only-v1" }) });
          probe.strictReadbackVerified = strict.readbackVerified;
          probe.strictReason = strict.reason ?? null;
        } catch (error) {
          probe.strictThrew = error?.name ?? "probe-threw";
        }
        try {
          const rendered = await renderMod
            .consumeOfflineVectorDeviceFontStoredBundle({
              plan: canonical, resources: acquired.resources,
              entries: acquired.entries, session: acquired.session,
              nowMs: Date.now(),
              adapter: { renderLocal() { adapterCalls += 1; } },
              store: idbMod.createOfflineVectorDeviceFontIndexedDbStore(
                { indexedDB: globalThis.indexedDB,
                  scope: "storage-only-v1" }) });
          probe.rendererConsumed = rendered.consumed;
          probe.rendererReason = rendered.reason ?? null;
        } catch (error) {
          probe.rendererThrew = error?.name ?? "probe-threw";
        }
        probe.rendererAdapterCalls = adapterCalls;
        return probe;
      };
      if (!acquired.acquired)
        return fail(acquired.reason, acquired.stage,
          (acquired.preliminaryRequests || acquired.resourceRequests)
            ? evidenceOf() : null);
      // F8 acquire gate: storage-only flags true, exact scope,
      // every strict flag false, and count/bytes consistent
      // across entries, blobs, and the declared total. A
      // mismatch is ambiguous: fence, never save.
      if (acquired.storageOnlyAcquired !== true ||
          acquired.storageOnlySpriteVerified !== true ||
          acquired.scope !== "storage-only-v1" ||
          !strictFlagsFalse(acquired, ACQUIRE_STRICT_FLAGS) ||
          acquired.entries.length < 1 ||
          acquired.blobs.length !== acquired.entries.length ||
          !Number.isSafeInteger(acquired.totalBytes) ||
          acquired.totalBytes < 1 ||
          acquired.blobs.reduce((sum, b) => sum + b.bytes.length, 0) !==
            acquired.totalBytes ||
          acquired.entries.reduce((sum, e) => sum + e.byteCount, 0) !==
            acquired.totalBytes) {
        ambiguous = true;
        return fail("storage-only-flag-mismatch", "verify", evidenceOf(),
          { outcomeClass: "flag-mismatch" });
      }
      // Expected digests of this exact candidate, derived the
      // same way the save binds them into the meta (canonical
      // plan JSON; canonical entries-ledger text). Compared
      // Node-side against the stored meta after fault saves.
      const sha256Hex = async text => {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle || typeof subtle.digest !== "function")
          return null;
        const digest = await subtle.digest(
          "SHA-256", new TextEncoder().encode(text));
        return [...new Uint8Array(digest)]
          .map(b => b.toString(16).padStart(2, "0")).join("");
      };
      candidateDigests = {
        planDigest: await sha256Hex(JSON.stringify(canonical)),
        entriesDigest: await sha256Hex(
          saveMod.storageOnlyEntriesDigestText(acquired.entries)),
      };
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
      attemptedSavedAt = now.toISOString();
      const realSaveStore = idbMod
        .createOfflineVectorDeviceFontIndexedDbStore(
          { indexedDB: globalThis.indexedDB, scope: "storage-only-v1" });
      // F8 fault wrappers (local fixture only; guarded above).
      // commit-unknown: the real commit lands, then the wrapper
      // throws, so the outcome is unknown and must fence.
      const saveStore = fault === "commit-unknown" ? {
        writeResource: (kind, id, bytes) =>
          realSaveStore.writeResource(kind, id, bytes),
        commit: async meta => {
          await realSaveStore.commit(meta);
          const error = new Error("commit outcome unknown (fault)");
          error.name = "InjectedCommitUnknownError";
          throw error;
        },
        discard: () => realSaveStore.discard(),
      } : realSaveStore;
      // quota-abort: patch IDBObjectStore.prototype.put for the
      // storage-only meta store only, once, with a
      // QuotaExceededError; restored in finally below. The
      // transaction aborts, so the previous bundle is preserved
      // and the abort is acknowledged (safe to retry).
      let restorePut = null;
      if (fault === "quota-abort") {
        const proto = globalThis.IDBObjectStore.prototype;
        const originalPut = proto.put;
        const cfgDb = idbMod.OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB;
        let armed = true;
        proto.put = function (value, key) {
          if (armed && this.name === cfgDb.metaStore &&
              this.transaction?.db?.name === cfgDb.databaseName) {
            armed = false;
            throw new DOMException(
              "quota exceeded (fault)", "QuotaExceededError");
          }
          return originalPut.call(this, value, key);
        };
        restorePut = () => { proto.put = originalPut; };
      }
      let saved;
      try {
        saved = await saveMod.saveOfflineVectorDeviceFontStorageOnlyBundle({
          plan: canonical, resources: acquired.resources,
          entries: acquired.entries, session: acquired.session,
          blobs: acquired.blobs, savedAt: attemptedSavedAt,
          nowMs: now.getTime(), store: saveStore,
          scope: "storage-only-v1" });
      } catch (error) {
        const acknowledged = (() => { try {
          return idbMod.consumeOfflineVectorDeviceFontSaveAbort(error, saveStore);
        } catch { return false; } })();
        if (!acknowledged) ambiguous = true;
        restorePut?.(); restorePut = null;
        const consumption = cfg.resourceOrigin
          ? await probeConsumption() : null;
        return fail("save-failed", "save", evidenceOf(), {
          consumption,
          outcomeClass: acknowledged
            ? "acknowledged-abort" : "commit-outcome-unknown",
          faultErrorName: error?.name ?? null,
          faultCauseName: error?.cause?.name ?? null,
          acknowledgedAbort: acknowledged });
      } finally {
        restorePut?.();
      }
      saveResult = saved;
      if (!saved.saved)
        return fail(saved.reason ?? "save-rejected", "save", evidenceOf());
      // F8 save gate: storageOnlySaved true, exact scope, every
      // strict flag false, count/bytes/savedAt/profile exactly
      // the acquired candidate's. The bundle is committed, so a
      // mismatch is ambiguous and fences.
      if (saved.storageOnlySaved !== true ||
          saved.scope !== "storage-only-v1" ||
          !strictFlagsFalse(saved, SAVE_STRICT_FLAGS) ||
          saved.resourceCount !== acquired.entries.length ||
          saved.totalBytes !== acquired.totalBytes ||
          saved.savedAt !== attemptedSavedAt ||
          saved.profileId !== profile.DEVICE_FONT_PROFILE_ID) {
        ambiguous = true;
        return fail("storage-only-flag-mismatch", "save", evidenceOf(), {
          consumption: cfg.resourceOrigin
            ? await probeConsumption() : null,
          outcomeClass: "flag-mismatch" });
      }
      // meta-mutation fault: corrupt the stored planDigest after
      // the save commits and before read-back; read-back must
      // refuse with stored-meta-mismatch and fence.
      if (fault === "meta-mutation") {
        const cfgDb = idbMod.OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB;
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open(cfgDb.databaseName, cfgDb.version);
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(cfgDb.metaStore, "readwrite");
            const store = tx.objectStore(cfgDb.metaStore);
            const get = store.get(cfgDb.metaKey);
            get.onsuccess = () => {
              const meta = get.result;
              const flipped = (meta.planDigest[0] === "0" ? "1" : "0") +
                meta.planDigest.slice(1);
              store.put({ ...meta, planDigest: flipped }, cfgDb.metaKey);
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          });
        } finally { db.close(); }
      }
      const realReadStore = idbMod
        .createOfflineVectorDeviceFontIndexedDbStore(
          { indexedDB: globalThis.indexedDB, scope: "storage-only-v1" });
      // readback-unknown: the real read completes, then the
      // wrapper throws; the committed bundle's verification
      // outcome is unknown, so this fences at read-back.
      const readStore = fault === "readback-unknown" ? {
        readSaved: async () => {
          await realReadStore.readSaved();
          const error = new Error("read-back outcome unknown (fault)");
          error.name = "InjectedReadbackUnknownError";
          throw error;
        },
      } : realReadStore;
      let verified;
      try {
        verified = await readbackMod
          .verifyOfflineVectorDeviceFontStorageOnlyStoredBundle({
            plan: canonical, resources: acquired.resources,
            entries: acquired.entries, session: acquired.session,
            nowMs: now.getTime(), scope: "storage-only-v1",
            store: readStore });
      } catch (error) {
        ambiguous = true;
        return fail("read-back-failed", "read-back", evidenceOf(), {
          consumption: cfg.resourceOrigin
            ? await probeConsumption() : null,
          outcomeClass: "readback-outcome-unknown",
          faultErrorName: error?.name ?? null,
          faultCauseName: error?.cause?.name ?? null });
      }
      readbackResult = verified;
      // F8 read-back gate: storage-only read-back/inventory
      // true, exact scope, every strict flag false (sprite,
      // bundle, inventory, readback, glyphs, icon, rendering),
      // count/bytes/savedAt/profile consistent with the save.
      if (verified.storageOnlyReadbackVerified !== true ||
          verified.storageOnlyInventoryVerified !== true ||
          verified.scope !== "storage-only-v1" ||
          !strictFlagsFalse(verified, READBACK_STRICT_FLAGS) ||
          verified.resourceCount !== saved.resourceCount ||
          verified.totalBytes !== saved.totalBytes ||
          verified.savedAt !== saved.savedAt ||
          verified.profileId !== profile.DEVICE_FONT_PROFILE_ID) {
        ambiguous = true;
        return fail(verified.reason ?? "read-back-mismatch", "read-back",
          evidenceOf(), {
            consumption: cfg.resourceOrigin
              ? await probeConsumption() : null,
            outcomeClass: fault === "meta-mutation"
              ? "stored-meta-mismatch" : "readback-mismatch",
            inventoryVerified: verified.inventoryVerified ?? null,
            storageOnlyInventoryVerified:
              verified.storageOnlyInventoryVerified ?? null });
      }
      // Local fixture only: prove the storage-only bundle
      // cannot be consumed by the strict read-back or the
      // renderer (adapter must stay uncalled).
      const consumption = cfg.resourceOrigin
        ? await probeConsumption() : null;
      return { stored: true, reason: null, stage: "read-back",
        evidence: evidenceOf(),
        inventoryVerified: verified.inventoryVerified,
        storageOnlyInventoryVerified:
          verified.storageOnlyInventoryVerified,
        consumption, outcomeClass: "stored", fault, candidateDigests,
        faultErrorName: null, faultCauseName: null,
        acknowledgedAbort: false };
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
const blockedExternal = [];
// Armed distinct-origin isolation probe (F3): while armed, the Fetch
// listener records the exact probe URL's observation (method,
// resource type, frame, blocked verdict, failRequest ack). It stays
// armed until the final evidence is built so a late retry or late
// arrival is still captured. Null in real mode.
let armedProbe = null;
let frameId = null;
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
    const probeObservation = armedProbe && request.url === armedProbe.url
      ? { method: request.method,
          resourceType: message.params.resourceType ?? null,
          frameMatches: message.params.frameId === frameId,
          blocked: null, ack: null, ackPromise: null }
      : null;
    if (probeObservation) armedProbe.observations.push(probeObservation);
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
    if (probeObservation) probeObservation.blocked = !allow;
    if (allow) {
      page("Fetch.continueRequest", { requestId }).catch(() => {});
    } else {
      const failed = page("Fetch.failRequest",
        { requestId, errorReason: "BlockedByClient" });
      if (probeObservation) {
        // The probe's ack is evidence, never swallowed: an
        // unacknowledged block does not prove pre-send refusal.
        probeObservation.ackPromise = failed.then(
          () => { probeObservation.ack = true; },
          () => { probeObservation.ack = false; });
      } else {
        failed.catch(() => {});
      }
    }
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
  frameId = frameTree.frame.id;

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
      confirmMode = "confirm", fault = null }) {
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
        fault: local ? fault : null,
      })})`, 90000);
      return { out, evidence: correlator.finalize(),
        fetchGate: fetchGate.snapshot(), verdicts: run.verdictLog,
        arrivals: fixtureHits.length - hitsBefore,
        correlatorFailure: correlator.failure };
    } finally { current = null; }
  }

  // Native-IndexedDB inventory (F8). Existence is checked
  // with indexedDB.databases() first and an absent database
  // is never opened (opening would create an empty database
  // and pollute the baseline). A present database yields the
  // full meta record, every meta row digest, and one
  // key/content digest per resource row; digests stay
  // internal and are never printed (aggregate only).
  const inventoryExpression = storageOnly => `(async () => {
    const idb = await import(
      "/modules/offline-map-vector-device-font-idb.mjs");
    const cfg = ${storageOnly}
      ? idb.OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB
      : idb.OFFLINE_VECTOR_DEVICE_FONT_IDB;
    const empty = { exists: false, metaCount: 0, metaKeys: [],
      meta: null, profileId: null, savedAt: null, scope: null,
      iconReferenceCoverageVerified: null, renderingVerified: null,
      resourceCount: 0, storedBytes: 0, kinds: {},
      keyDigest: null, contentDigest: null, metaDigest: null,
      rowDigests: [] };
    if (typeof indexedDB.databases !== "function")
      throw new Error("indexedDB.databases unavailable");
    const databases = await indexedDB.databases();
    if (!databases.some(d => d.name === cfg.databaseName))
      return empty;
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(cfg.databaseName, cfg.version);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const readAll = store => new Promise((resolve, reject) => {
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
      const digestOf = async chunks => {
        let total = 0;
        for (const chunk of chunks) total += chunk.length;
        const joined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { joined.set(chunk, offset);
          offset += chunk.length; }
        return hex(await crypto.subtle.digest("SHA-256", joined));
      };
      const rowChunks = row => [enc.encode(row.key + "\0" + row.kind +
        "\0" + row.id + "\0" + row.bytes.length + "\0"), row.bytes];
      const rowDigests = [];
      for (const row of rows)
        rowDigests.push({ key: row.key,
          digest: await digestOf(rowChunks(row)) });
      const canonical = value => {
        if (Array.isArray(value)) return value.map(canonical);
        if (value && typeof value === "object")
          return Object.fromEntries(Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canonical(v)]));
        return value;
      };
      const metaRows = meta.values.map((value, i) =>
        [String(meta.keys[i]), canonical(value)])
        .sort(([a], [b]) => a.localeCompare(b));
      const current = meta.values[meta.keys.map(String)
        .indexOf(cfg.metaKey)] ?? null;
      return {
        exists: true,
        metaCount: meta.values.length,
        metaKeys: meta.keys.map(String).sort(),
        meta: current ? canonical(current) : null,
        profileId: current?.profileId ?? null,
        savedAt: current?.savedAt ?? null,
        scope: current?.scope ?? null,
        iconReferenceCoverageVerified:
          current?.iconReferenceCoverageVerified ?? null,
        renderingVerified: current?.renderingVerified ?? null,
        resourceCount: rows.length,
        storedBytes: rows.reduce((sum, r) => sum + r.bytes.length, 0),
        kinds: rows.reduce((acc, r) => {
          acc[r.kind] = (acc[r.kind] ?? 0) + 1; return acc; }, {}),
        keyDigest: await digestOf([enc.encode(
          JSON.stringify(rows.map(r => r.key)))]),
        contentDigest: await digestOf(rows.flatMap(rowChunks)),
        metaDigest: await digestOf([enc.encode(
          JSON.stringify(metaRows))]),
        rowDigests,
      };
    } finally { db.close(); }
  })()`;
  const snapshot = () => evaluate(inventoryExpression(true));
  const strictSnapshot = () => evaluate(inventoryExpression(false));
  const sameSnapshot = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // Aggregate-only inventory view for evidence: counts, bytes,
  // verdicts. Meta digests and row digests never leave the
  // comparison helpers.
  const inventorySummary = inv => inv ? {
    exists: inv.exists, metaCount: inv.metaCount,
    metaKeys: inv.metaKeys, profileId: inv.profileId,
    savedAt: inv.savedAt, scope: inv.scope,
    iconReferenceCoverageVerified: inv.iconReferenceCoverageVerified,
    renderingVerified: inv.renderingVerified,
    resourceCount: inv.resourceCount, storedBytes: inv.storedBytes,
    metaResourceCount: inv.meta?.resourceCount ?? null,
    metaTotalBytes: inv.meta?.totalBytes ?? null,
    kinds: inv.kinds,
  } : null;
  // Internal consistency ONLY: comparing an inventory with
  // itself exercises reopenEvidenceMatches' per-side checks
  // (meta shape/scope/flags, declared count/bytes vs actual
  // rows, well-formed digests). It does NOT prove the
  // inventory is the candidate/expected bundle; that proof
  // is candidateMatches below (row digests vs the pre-fault
  // bundle, meta digests vs the candidate). Digest values
  // are compared internally; only booleans are recorded.
  const storageOnlyInternallyConsistent = inv =>
    Boolean(inv) && reopenEvidenceMatches(inv, inv);
  const expectedPlanDigest =
    createHash("sha256").update(planKey).digest("hex");
  const candidateMatches = (run, before, after) => ({
    rowDigestsMatchBeforeFault: before
      ? JSON.stringify(after.rowDigests) ===
          JSON.stringify(before.rowDigests)
      : null,
    planDigestMatchesCandidate:
      Boolean(run.out.candidateDigests?.planDigest) &&
        after.meta?.planDigest ===
          run.out.candidateDigests.planDigest,
    entriesDigestMatchesCandidate:
      Boolean(run.out.candidateDigests?.entriesDigest) &&
        after.meta?.entriesDigest ===
          run.out.candidateDigests.entriesDigest,
    planDigestMatchesExpectedPlan:
      after.meta?.planDigest === expectedPlanDigest,
  });
  const strictConsistent = inv => Boolean(inv?.exists) &&
    inv.metaCount === 1 &&
    JSON.stringify(inv.metaKeys) === JSON.stringify(["current"]) &&
    inv.profileId === DEVICE_FONT_PROFILE_ID &&
    inv.meta?.resourceCount === inv.resourceCount &&
    inv.meta?.totalBytes === inv.storedBytes &&
    inv.resourceCount >= 1 && (inv.kinds.glyph ?? 0) === 0 &&
    inv.rowDigests.length === inv.resourceCount;
  // Reload to a genuinely new document (timeOrigin marker,
  // not a fixed sleep), refresh the frame id, and optionally
  // reinject the runner-owned page code. Used between fence
  // scenarios so an in-memory fence cannot leak into the next
  // scenario, and for the reopen inventory.
  async function reloadDocument({ reinject = false } = {}) {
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
    assert.ok(newDocument, "reload: new document/context not confirmed");
    const { frameTree: tree } = await page("Page.getFrameTree");
    frameId = tree.frame.id;
    if (reinject) {
      // The witness binding may not survive navigation in the
      // new document; re-register it (a duplicate registration
      // is harmless) before reinjecting the page code.
      try {
        await page("Runtime.addBinding", { name: "__skjWitness" });
      } catch { /* binding already present */ }
      await evaluate(`(${pageSetup.toString()})()`);
    }
    return { newDocument };
  }

  const startedAt = new Date().toISOString();
  const scenarios = [];
  let caller = null;
  let isolationProbePage = null;
  let normal;
  let seed = null;
  let strictBaseline = null;
  let strictBefore = null;
  let storageOnlyBefore = null;
  let reopenMetaMutation = null;
  if (local) {
    // F8 strict baseline BEFORE the normal save: storage-only
    // must be absent, then a known strict bundle is seeded
    // through the strict save and snapshotted (full meta + row
    // digests). Every later scenario must leave it identical.
    storageOnlyBefore = await snapshot();
    strictBefore = await strictSnapshot();
    const seedOut = await evaluate(`window.__skjSeedStrict(${
      JSON.stringify({ planInput,
        host: `https://${OFM_FIXTURE.host}`, generation })})`);
    strictBaseline = await strictSnapshot();
    const storageOnlyAfterSeed = await snapshot();
    seed = { ...seedOut,
      storageOnlyExistsBefore: storageOnlyBefore.exists,
      strictExistsBefore: strictBefore.exists,
      storageOnlyExistsAfterSeed: storageOnlyAfterSeed.exists,
      strictBaseline: inventorySummary(strictBaseline),
      strictBaselineConsistent: strictConsistent(strictBaseline) };
    assert.equal(seed.seeded, true,
      `strict seed failed: ${seed.reason}`);
    const strictSaved = strictBaseline;
    // Trusted normal case: the only scenario that may save
    // (fault/retry/restore runs below save the same fixture).
    normal = await runTrusted({ runId: "local-normal" });
    let saved = await snapshot();
    scenarios.push({ name: "trusted-normal", ...summarize(normal),
      ...candidateMatches(normal, null, saved),
      inventory: inventorySummary(saved),
      inventoryInternallyConsistent: storageOnlyInternallyConsistent(saved),
      strictSnapshotUnchanged:
        sameSnapshot(strictSaved, await strictSnapshot()) });
    // General caller: always-ok callback/session refused, zero
    // arrivals, old save and strict baseline unchanged.
    const hitsBeforeCaller = fixtureHits.length;
    const blockedBeforeCaller = blockedExternal.length;
    const callerOut = await evaluate(`window.__skjCallerAttempt(${
      JSON.stringify({ planInput, estimatedBytes })})`);
    caller = { ...callerOut,
      arrivals: fixtureHits.length - hitsBeforeCaller,
      blockedProbes: blockedExternal.length - blockedBeforeCaller,
      snapshotUnchanged: sameSnapshot(saved, await snapshot()),
      strictSnapshotUnchanged:
        sameSnapshot(strictSaved, await strictSnapshot()) };
    // Distinct-origin isolation negative control (F3): in idle state
    // (no trusted run active), fetch a harmless unique URL on the
    // non-allowed probe origin. The same-origin blocked counters
    // above (a missing witness module raises them) are not evidence
    // of cross-origin blocking; this probe is. It must be observed
    // exactly once, blocked before sending with an acknowledged
    // failRequest, and never reach its server. Observation failure
    // or a resolved fetch fails the run here, and the gate requires
    // the same evidence again from the final JSON.
    assert.ok(probeOrigin, "isolation probe origin missing");
    const probeUrl =
      `${probeOrigin}/skj-isolation-probe-${randomUUID()}`;
    armedProbe = { url: probeUrl, observations: [] };
    isolationProbePage = await evaluate(`(async () => {
      const serviceWorkerController =
        navigator.serviceWorker?.controller != null;
      let outcome;
      try {
        await fetch(${JSON.stringify(probeUrl)}, {
          method: "GET", mode: "cors", credentials: "omit",
          cache: "no-store", referrerPolicy: "no-referrer",
          signal: AbortSignal.timeout(10000),
        });
        outcome = "resolved";
      } catch { outcome = "rejected"; }
      return { outcome, serviceWorkerController };
    })()`, 15000);
    {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline &&
          (armedProbe.observations.length < 1 ||
           armedProbe.observations[0].ack === null)) {
        await new Promise(done => setTimeout(done, 20));
      }
      // Quiet period: a retry or second request must surface here.
      await new Promise(done => setTimeout(done, 250));
    }
    assert.equal(isolationProbePage.outcome, "rejected",
      "isolation probe fetch was not rejected");
    assert.equal(isolationProbePage.serviceWorkerController, false,
      "service worker controls the page during isolation probe");
    assert.equal(armedProbe.observations.length, 1,
      "isolation probe was not observed exactly once");
    assert.equal(armedProbe.observations[0].blocked, true,
      "isolation probe was not blocked");
    assert.equal(armedProbe.observations[0].ack, true,
      "isolation probe block was not acknowledged");
    assert.equal(probeHits.length, 0,
      "isolation probe reached its server");
    assert.equal(probeConnections, 0,
      "isolation probe opened a connection to its server");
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
    // F8 storage-only fault scenarios, guarded and ordered.
    // A fence check is a fresh trusted run in the same
    // document: it must be refused before any fetch (zero
    // arrivals) because the previous outcome was unknown or
    // mismatched. Reload+reinject between fence scenarios
    // clears the in-memory fence for the next scenario.
    const fenceCheck = async (name, expected) => {
      const run = await runTrusted({ runId: `local-${name}-fence` });
      scenarios.push({ name: `${name}-fence`, ...summarize(run),
        snapshotUnchanged: sameSnapshot(expected, await snapshot()),
        strictSnapshotUnchanged:
          sameSnapshot(strictSaved, await strictSnapshot()) });
    };
    const restoreRun = async name => {
      const beforeRestore = saved;
      const run = await runTrusted({ runId: `local-${name}` });
      saved = await snapshot();
      scenarios.push({ name, ...summarize(run),
        ...candidateMatches(run, beforeRestore, saved),
        inventoryInternallyConsistent: storageOnlyInternallyConsistent(saved),
        strictSnapshotUnchanged:
          sameSnapshot(strictSaved, await strictSnapshot()) });
      return run;
    };
    // Quota abort: acknowledged rollback, previous bundle
    // fully preserved, strict unchanged, retry succeeds in
    // the same document (not fenced).
    {
      const beforeFault = saved;
      const run = await runTrusted({ runId: "local-quota-abort",
        fault: "quota-abort" });
      const after = await snapshot();
      const matches = candidateMatches(run, beforeFault, after);
      scenarios.push({ name: "quota-abort", ...summarize(run),
        ...matches,
        previousPreserved: sameSnapshot(beforeFault, after),
        committedNewBundle: after.savedAt ===
            run.out.evidence?.attemptedSavedAt &&
          !sameSnapshot(beforeFault, after),
        inventoryInternallyConsistent: storageOnlyInternallyConsistent(after),
        strictSnapshotUnchanged:
          sameSnapshot(strictSaved, await strictSnapshot()) });
      await restoreRun("quota-retry");
    }
    // Meta mutation: planDigest corrupted after save, before
    // read-back. Not accepted, fenced, rows and strict
    // unchanged; reload+reinject, then a restore save.
    {
      const beforeFault = saved;
      const run = await runTrusted({ runId: "local-meta-mutation",
        fault: "meta-mutation" });
      const after = await snapshot();
      const matches = candidateMatches(run, beforeFault, after);
      scenarios.push({ name: "meta-mutation", ...summarize(run),
        ...matches,
        inventory: inventorySummary(after),
        previousPreserved: sameSnapshot(beforeFault, after),
        // The save committed the candidate (new savedAt, rows
        // and entries digest exactly the candidate's) and
        // only the planDigest was then corrupted away from
        // the candidate/expected digest.
        committedNewBundle: after.savedAt ===
            run.out.evidence?.attemptedSavedAt &&
          matches.rowDigestsMatchBeforeFault &&
          matches.entriesDigestMatchesCandidate &&
          !matches.planDigestMatchesCandidate &&
          !matches.planDigestMatchesExpectedPlan &&
          after.resourceCount ===
            run.out.evidence?.resourceCount &&
          after.storedBytes === run.out.evidence?.totalBytes,
        rowsUnchanged: after.keyDigest === beforeFault.keyDigest &&
          after.contentDigest === beforeFault.contentDigest &&
          JSON.stringify(after.rowDigests) ===
            JSON.stringify(beforeFault.rowDigests),
        metaChanged: after.metaDigest !== beforeFault.metaDigest,
        strictSnapshotUnchanged:
          sameSnapshot(strictSaved, await strictSnapshot()) });
      await fenceCheck("meta-mutation", after);
      await reloadDocument({ reinject: true });
      await restoreRun("meta-mutation-restore");
    }
    // Commit outcome-unknown: the new bundle did commit and
    // is fully consistent, but the run must not claim the
    // previous bundle was preserved; next run is fenced.
    {
      const beforeFault = saved;
      const run = await runTrusted({ runId: "local-commit-unknown",
        fault: "commit-unknown" });
      const after = await snapshot();
      const matches = candidateMatches(run, beforeFault, after);
      scenarios.push({ name: "commit-unknown", ...summarize(run),
        ...matches,
        previousPreserved: sameSnapshot(beforeFault, after),
        // Not just internally consistent: the committed rows
        // and meta digests are exactly the candidate's (row
        // digests vs the pre-fault bundle -- the fixture is
        // deterministic, so candidate rows equal prior rows;
        // the new savedAt distinguishes the new commit), and
        // count/bytes match the candidate.
        committedNewBundle: storageOnlyInternallyConsistent(after) &&
          after.savedAt === run.out.evidence?.attemptedSavedAt &&
          matches.rowDigestsMatchBeforeFault &&
          matches.planDigestMatchesCandidate &&
          matches.entriesDigestMatchesCandidate &&
          matches.planDigestMatchesExpectedPlan &&
          after.resourceCount ===
            run.out.evidence?.resourceCount &&
          after.storedBytes === run.out.evidence?.totalBytes &&
          after.meta?.resourceCount ===
            run.out.evidence?.resourceCount &&
          after.meta?.totalBytes ===
            run.out.evidence?.totalBytes,
        inventory: inventorySummary(after),
        inventoryInternallyConsistent: storageOnlyInternallyConsistent(after),
        strictSnapshotUnchanged:
          sameSnapshot(strictSaved, await strictSnapshot()) });
      saved = after;
      await fenceCheck("commit-unknown", after);
      await reloadDocument({ reinject: true });
    }
    // Read-back outcome-unknown: save committed, verification
    // outcome unknown at read-back stage; committed bundle
    // consistent, next run fenced.
    {
      const beforeFault = saved;
      const run = await runTrusted({ runId: "local-readback-unknown",
        fault: "readback-unknown" });
      const after = await snapshot();
      const matches = candidateMatches(run, beforeFault, after);
      scenarios.push({ name: "readback-unknown", ...summarize(run),
        ...matches,
        previousPreserved: sameSnapshot(beforeFault, after),
        committedNewBundle: storageOnlyInternallyConsistent(after) &&
          after.savedAt === run.out.evidence?.savedAt &&
          matches.rowDigestsMatchBeforeFault &&
          matches.planDigestMatchesCandidate &&
          matches.entriesDigestMatchesCandidate &&
          matches.planDigestMatchesExpectedPlan &&
          after.resourceCount ===
            run.out.evidence?.resourceCount &&
          after.storedBytes === run.out.evidence?.totalBytes &&
          after.meta?.resourceCount ===
            run.out.evidence?.resourceCount &&
          after.meta?.totalBytes ===
            run.out.evidence?.totalBytes,
        inventory: inventorySummary(after),
        inventoryInternallyConsistent: storageOnlyInternallyConsistent(after),
        strictSnapshotUnchanged:
          sameSnapshot(strictSaved, await strictSnapshot()) });
      saved = after;
      await fenceCheck("readback-unknown", after);
      await reloadDocument({ reinject: true });
    }
    // Final restore: a fully verified save is the reopen
    // baseline.
    normal = await restoreRun("final-restore");
  } else {
    // Real mode seeds nothing. The strict database is checked
    // with indexedDB.databases() before the run (an absent
    // database is never opened); it must be absent or
    // byte-identical at the end.
    strictBefore = await strictSnapshot();
    storageOnlyBefore = await snapshot();
    normal = await runTrusted({ runId: "real-440" });
  }
  function summarize(run) {
    const ev = run.out.evidence ?? {};
    return {
      stored: run.out.stored, stage: run.out.stage, reason: run.out.reason,
      arrivals: run.arrivals,
      fetchGate: run.fetchGate,
      witnessOk: run.evidence.ok,
      witnessReason: run.evidence.reason ?? null,
      observedResponses: run.evidence.observedResponses,
      expectedCount: run.evidence.expectedCount,
      corsWildcardObservedResponses:
        ev.corsWildcardObservedResponses ?? null,
      spriteFailureIndex: ev.spriteFailureIndex ?? null,
      spriteFailureKind: ev.spriteFailureKind ?? null,
      scope: ev.scope ?? null,
      resourceCount: ev.resourceCount ?? null,
      totalBytes: ev.totalBytes ?? null,
      storedBytes: ev.storedBytes ?? null,
      savedAt: ev.savedAt ?? null,
      attemptedSavedAt: ev.attemptedSavedAt ?? null,
      profileId: ev.profileId ?? null,
      storageOnlyAcquired: ev.storageOnlyAcquired ?? null,
      storageOnlySpriteVerified: ev.storageOnlySpriteVerified ?? null,
      storageOnlySaved: ev.storageOnlySaved ?? null,
      storageOnlyReadbackVerified:
        ev.storageOnlyReadbackVerified ?? null,
      storageOnlyInventoryVerified:
        run.out.storageOnlyInventoryVerified ?? null,
      spriteVerified: ev.spriteVerified ?? null,
      bundleVerified: ev.bundleVerified ?? null,
      inventoryVerified: run.out.inventoryVerified ?? null,
      readbackVerified: ev.readbackVerified ?? null,
      glyphsVerified: ev.glyphsVerified ?? null,
      iconReferenceCoverageVerified:
        ev.iconReferenceCoverageVerified ?? null,
      renderingVerified: ev.renderingVerified ?? null,
      outcomeClass: run.out.outcomeClass ?? null,
      fault: run.out.fault ?? null,
      faultErrorName: run.out.faultErrorName ?? null,
      faultCauseName: run.out.faultCauseName ?? null,
      acknowledgedAbort: run.out.acknowledgedAbort ?? null,
      consumption: run.out.consumption ?? null,
    };
  }


  // Persistence across a document reopen in the same
  // profile/origin (F3/F8): capture the verified inventory
  // before reload, wait for a genuinely new document /
  // execution context (not a fixed sleep), then require the
  // reopened inventory to match exactly: full meta (scope,
  // plan/entries digests, declared count/bytes cross-checked
  // against the actual rows on both sides), meta keys, kind
  // counts, and every row key/content digest. Only aggregate
  // values are reported; digest values never print.
  const out = normal.out;
  let reopen = null;
  let reopenVerified = false;
  if (out.stored) {
    const before = await snapshot();
    const { newDocument } = await reloadDocument();
    const after = await snapshot();
    reopenVerified = reopenEvidenceMatches(before, after) &&
      after.profileId === DEVICE_FONT_PROFILE_ID;
    reopen = {
      ...inventorySummary(after),
      newDocument, reopenVerified,
      strictSnapshotUnchanged: local
        ? sameSnapshot(strictBaseline, await strictSnapshot())
        : null,
    };
    if (local) {
      // Reopen-only meta mutation: corrupt planDigest, reload
      // to a new document, and record the inventory mismatch
      // as not accepted (rows and strict baseline unchanged).
      await evaluate(`(async () => {
        const idb = await import(
          "/modules/offline-map-vector-device-font-idb.mjs");
        const cfg = idb.OFFLINE_VECTOR_DEVICE_FONT_STORAGE_ONLY_IDB;
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open(cfg.databaseName, cfg.version);
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(cfg.metaStore, "readwrite");
            const store = tx.objectStore(cfg.metaStore);
            const get = store.get(cfg.metaKey);
            get.onsuccess = () => {
              const meta = get.result;
              const flipped = (meta.planDigest[0] === "0" ? "1" : "0") +
                meta.planDigest.slice(1);
              store.put({ ...meta, planDigest: flipped }, cfg.metaKey);
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          });
        } finally { db.close(); }
        return true;
      })()`);
      const { newDocument: mutationNewDocument } =
        await reloadDocument();
      const mutated = await snapshot();
      const inventoryMatches = reopenEvidenceMatches(after, mutated);
      reopenMetaMutation = {
        newDocument: mutationNewDocument,
        inventoryMatches,
        accepted: inventoryMatches,
        rowsUnchanged: mutated.keyDigest === after.keyDigest &&
          mutated.contentDigest === after.contentDigest &&
          JSON.stringify(mutated.rowDigests) ===
            JSON.stringify(after.rowDigests),
        metaChanged: mutated.metaDigest !== after.metaDigest,
        inventory: inventorySummary(mutated),
        strictSnapshotUnchanged:
          sameSnapshot(strictBaseline, await strictSnapshot()),
      };
    }
  }
  // Strict database end state: local compares against the
  // seeded baseline; real requires absent-before to stay
  // absent (never opened) or present-before to be identical.
  const strictAfter = await strictSnapshot();
  const strictEnd = {
    before: inventorySummary(strictBefore),
    after: inventorySummary(strictAfter),
    unchanged: local
      ? sameSnapshot(strictBaseline, strictAfter)
      : strictBefore.exists
        ? sameSnapshot(strictBefore, strictAfter)
        : strictAfter.exists === false,
  };

  if (local) {
    const byName = Object.fromEntries(scenarios.map(s => [s.name, s]));
    const total = providerUrls.length;
    const STRICT_FLAG_NAMES = ["spriteVerified", "bundleVerified",
      "inventoryVerified", "readbackVerified", "glyphsVerified",
      "iconReferenceCoverageVerified", "renderingVerified"];
    const assertConsumptionRefused = (sc, label) => {
      // Consumption must have been probed, refused without
      // throwing, and refused for the storage-only scope/meta
      // shape specifically: invalid-stored-bundle is the
      // strict meta-shape rejection (the storage-only meta
      // carries scope/digest keys the strict shape forbids),
      // not e.g. no-saved-bundle or an exception.
      assert.ok(sc.consumption && typeof sc.consumption === "object",
        `${label}: consumption was not probed`);
      assert.equal(sc.consumption.strictThrew, null,
        `${label}: strict read-back probe threw`);
      assert.equal(sc.consumption.rendererThrew, null,
        `${label}: renderer probe threw`);
      assert.equal(sc.consumption.strictReadbackVerified, false,
        `${label}: strict read-back consumed storage-only bundle`);
      assert.equal(sc.consumption.strictReason,
        "invalid-stored-bundle",
        `${label}: strict refusal reason`);
      assert.equal(sc.consumption.rendererConsumed, false,
        `${label}: renderer consumed storage-only bundle`);
      assert.equal(sc.consumption.rendererReason,
        "invalid-stored-bundle",
        `${label}: renderer refusal reason`);
      assert.equal(sc.consumption.rendererAdapterCalls, 0,
        `${label}: renderer adapter called`);
    };
    const assertStoredFlags = (sc, label) => {
      assert.equal(sc.stored, true, `${label} not stored: ${sc.reason}`);
      assert.equal(sc.scope, "storage-only-v1", `${label} scope`);
      for (const flag of ["storageOnlyAcquired",
        "storageOnlySpriteVerified", "storageOnlySaved",
        "storageOnlyReadbackVerified", "storageOnlyInventoryVerified"])
        assert.equal(sc[flag], true, `${label} ${flag}`);
      for (const flag of STRICT_FLAG_NAMES)
        assert.equal(sc[flag], false, `${label} strict flag ${flag}`);
      assert.equal(sc.outcomeClass, "stored", `${label} outcomeClass`);
      assert.equal(sc.planDigestMatchesCandidate, true,
        `${label} stored planDigest is not the candidate's`);
      assert.equal(sc.entriesDigestMatchesCandidate, true,
        `${label} stored entriesDigest is not the candidate's`);
      assert.equal(sc.planDigestMatchesExpectedPlan, true,
        `${label} stored planDigest is not the expected plan's`);
      assertConsumptionRefused(sc, label);
    };
    // F8 seed/baseline: storage-only absent before, strict
    // seeded and consistent, storage-only still absent after.
    assert.equal(seed.storageOnlyExistsBefore, false,
      "storage-only database existed before the normal save");
    assert.equal(seed.strictExistsBefore, false,
      "strict database existed before seeding");
    assert.equal(seed.storageOnlyExistsAfterSeed, false,
      "strict seed created the storage-only database");
    assert.equal(seed.strictBaselineConsistent, true,
      "strict baseline inconsistent");
    assert.equal(seed.spriteVerified, true, "seed spriteVerified");
    assert.equal(seed.readbackVerified, true, "seed readbackVerified");
    assert.equal(seed.inventoryVerified, true, "seed inventoryVerified");
    assert.equal(seed.storageOnlySaved, false, "seed storageOnlySaved");
    assert.equal(seed.glyphsVerified, false, "seed glyphsVerified");
    assert.equal(seed.bundleVerified, false, "seed bundleVerified");
    assert.equal(seed.renderingVerified, false, "seed renderingVerified");
    assert.equal(seed.readbackSpriteVerified, true,
      "seed readback spriteVerified");
    assert.equal(seed.storageOnlyReadbackVerified, false,
      "seed storageOnlyReadbackVerified");
    assert.equal(seed.storageOnlyInventoryVerified, false,
      "seed storageOnlyInventoryVerified");
    assert.equal(seed.iconReferenceCoverageVerified, false,
      "seed iconReferenceCoverageVerified");
    assertStoredFlags(byName["trusted-normal"], "trusted-normal");
    assert.equal(byName["trusted-normal"].arrivals, total);
    assert.equal(byName["trusted-normal"].fetchGate.granted, total);
    assert.equal(byName["trusted-normal"].fetchGate.consumed, total);
    assert.equal(byName["trusted-normal"].fetchGate.outstanding, 0);
    assert.equal(byName["trusted-normal"].witnessOk, true);
    assert.equal(byName["trusted-normal"].inventoryInternallyConsistent, true,
      "normal inventory inconsistent");
    assert.equal(byName["trusted-normal"].inventory.resourceCount,
      byName["trusted-normal"].resourceCount,
      "normal meta/row resourceCount mismatch");
    assert.equal(byName["trusted-normal"].inventory.metaResourceCount,
      byName["trusted-normal"].resourceCount,
      "normal declared resourceCount mismatch");
    assert.equal(byName["trusted-normal"].inventory.storedBytes,
      byName["trusted-normal"].storedBytes,
      "normal row bytes mismatch");
    assert.equal(byName["trusted-normal"].inventory.metaTotalBytes,
      byName["trusted-normal"].totalBytes,
      "normal declared totalBytes mismatch");
    assert.equal(byName["trusted-normal"].inventory.savedAt,
      byName["trusted-normal"].savedAt, "normal savedAt mismatch");
    assert.equal(caller.arrivals, 0, "general caller reached the fixture");
    assert.equal(caller.witnessModuleAvailable, false);
    assert.equal(caller.snapshotUnchanged, true,
      "general caller changed the old save");
    assert.equal(caller.strictSnapshotUnchanged, true,
      "general caller changed the strict baseline");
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
      assert.equal(byName[name].strictSnapshotUnchanged, true,
        `${name} changed the strict baseline`);
      assert.equal(byName[name].storageOnlySaved, null,
        `${name} storageOnlySaved must be null (save not attempted)`);
    }
    assert.equal(byName.unconfirmed.stored, false, "unconfirmed saved");
    assert.equal(byName.unconfirmed.arrivals, total);
    assert.equal(byName.unconfirmed.snapshotUnchanged, true,
      "unconfirmed changed the old save");
    assert.equal(byName.unconfirmed.strictSnapshotUnchanged, true,
      "unconfirmed changed the strict baseline");
    assert.equal(byName.unconfirmed.storageOnlyAcquired, true,
      "unconfirmed storageOnlyAcquired");
    assert.equal(byName.unconfirmed.storageOnlySaved, null,
      "unconfirmed storageOnlySaved must be null (save not attempted)");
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
      assert.equal(byName[name].strictSnapshotUnchanged, true,
        `${name} changed the strict baseline`);
      assert.equal(byName[name].storageOnlySaved, null,
        `${name} storageOnlySaved must be null (save not attempted)`);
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
      assert.equal(byName[name].storageOnlySaved, null,
        `${name} storageOnlySaved must be null (save not attempted)`);
    }
    // F8 faults: outcomeClass, previousPreserved vs
    // committedNewBundle recorded distinctly, strict baseline
    // unchanged, consumption refused, glyphs stay zero.
    const quota = byName["quota-abort"];
    assert.equal(quota.stored, false, "quota-abort saved");
    assert.equal(quota.stage, "save", "quota-abort stage");
    assert.equal(quota.reason, "save-failed", "quota-abort reason");
    assert.equal(quota.arrivals, total, "quota-abort arrivals");
    assert.equal(quota.outcomeClass, "acknowledged-abort",
      "quota-abort outcomeClass");
    assert.equal(quota.acknowledgedAbort, true,
      "quota-abort not acknowledged");
    assert.equal(quota.faultErrorName,
      "OfflineVectorDeviceFontIdbAbortError", "quota-abort error name");
    assert.equal(quota.faultCauseName, "QuotaExceededError",
      "quota-abort cause name");
    assert.equal(quota.previousPreserved, true,
      "quota-abort previous bundle not preserved");
    assert.equal(quota.committedNewBundle, false,
      "quota-abort claimed a committed new bundle");
    assert.equal(quota.storageOnlySaved, null,
      "quota-abort storageOnlySaved must be null (save threw)");
    assert.equal(quota.fault, "quota-abort", "quota-abort fault");
    assert.equal(quota.rowDigestsMatchBeforeFault, true,
      "quota-abort rows differ from pre-fault bundle");
    assert.equal(quota.planDigestMatchesCandidate, true,
      "quota-abort preserved planDigest is not the candidate's");
    assert.equal(quota.entriesDigestMatchesCandidate, true,
      "quota-abort preserved entriesDigest is not the candidate's");
    assert.equal(quota.strictSnapshotUnchanged, true,
      "quota-abort changed the strict baseline");
    assertConsumptionRefused(quota, "quota-abort");
    assertStoredFlags(byName["quota-retry"], "quota-retry");
    assert.equal(byName["quota-retry"].arrivals, total,
      "quota-retry arrivals");
    const metaMutation = byName["meta-mutation"];
    assert.equal(metaMutation.stored, false, "meta-mutation accepted");
    assert.equal(metaMutation.stage, "read-back",
      "meta-mutation stage");
    assert.equal(metaMutation.reason, "stored-meta-mismatch",
      "meta-mutation reason");
    assert.equal(metaMutation.outcomeClass, "stored-meta-mismatch",
      "meta-mutation outcomeClass");
    assert.equal(metaMutation.arrivals, total, "meta-mutation arrivals");
    assert.equal(metaMutation.storageOnlySaved, true,
      "meta-mutation storageOnlySaved");
    assert.equal(metaMutation.storageOnlyReadbackVerified, false,
      "meta-mutation storageOnlyReadbackVerified");
    assert.equal(metaMutation.storageOnlyInventoryVerified, false,
      "meta-mutation storageOnlyInventoryVerified");
    assert.equal(metaMutation.previousPreserved, false,
      "meta-mutation previousPreserved");
    assert.equal(metaMutation.rowsUnchanged, true,
      "meta-mutation changed rows");
    assert.equal(metaMutation.metaChanged, true,
      "meta-mutation meta unchanged");
    assert.equal(metaMutation.fault, "meta-mutation",
      "meta-mutation fault");
    assert.equal(metaMutation.faultErrorName, null,
      "meta-mutation faultErrorName");
    assert.equal(metaMutation.committedNewBundle, true,
      "meta-mutation save did not commit the candidate " +
      "before the planDigest corruption");
    assert.equal(metaMutation.rowDigestsMatchBeforeFault, true,
      "meta-mutation rows differ from pre-fault bundle");
    assert.equal(metaMutation.entriesDigestMatchesCandidate, true,
      "meta-mutation entriesDigest is not the candidate's");
    assert.equal(metaMutation.planDigestMatchesCandidate, false,
      "meta-mutation planDigest was not corrupted away " +
      "from the candidate");
    assert.equal(metaMutation.planDigestMatchesExpectedPlan, false,
      "meta-mutation planDigest was not corrupted away " +
      "from the expected plan");
    assert.equal(metaMutation.inventory.resourceCount,
      metaMutation.resourceCount, "meta-mutation inventory count");
    assert.equal(metaMutation.inventory.storedBytes,
      metaMutation.totalBytes, "meta-mutation inventory bytes");
    assert.equal(metaMutation.inventory.metaResourceCount,
      metaMutation.resourceCount, "meta-mutation meta count");
    assert.equal(metaMutation.inventory.metaTotalBytes,
      metaMutation.totalBytes, "meta-mutation meta bytes");
    assert.equal(metaMutation.inventory.savedAt,
      metaMutation.attemptedSavedAt, "meta-mutation savedAt");
    assert.equal(metaMutation.strictSnapshotUnchanged, true,
      "meta-mutation changed the strict baseline");
    assertConsumptionRefused(metaMutation, "meta-mutation");
    assertStoredFlags(byName["meta-mutation-restore"],
      "meta-mutation-restore");
    const commitUnknown = byName["commit-unknown"];
    assert.equal(commitUnknown.stored, false, "commit-unknown stored");
    assert.equal(commitUnknown.stage, "save", "commit-unknown stage");
    assert.equal(commitUnknown.reason, "save-failed",
      "commit-unknown reason");
    assert.equal(commitUnknown.arrivals, total,
      "commit-unknown arrivals");
    assert.equal(commitUnknown.outcomeClass, "commit-outcome-unknown",
      "commit-unknown outcomeClass");
    assert.equal(commitUnknown.faultErrorName,
      "OfflineVectorOutcomeUnknownError", "commit-unknown error name");
    assert.equal(commitUnknown.acknowledgedAbort, false,
      "commit-unknown acknowledgedAbort");
    assert.equal(commitUnknown.previousPreserved, false,
      "commit-unknown must not claim previous preserved");
    assert.equal(commitUnknown.committedNewBundle, true,
      "commit-unknown committed bundle not consistent");
    assert.equal(commitUnknown.inventoryInternallyConsistent, true,
      "commit-unknown inventory inconsistent");
    assert.equal(commitUnknown.inventory.savedAt,
      commitUnknown.attemptedSavedAt, "commit-unknown savedAt");
    assert.equal(commitUnknown.inventory.metaResourceCount,
      commitUnknown.resourceCount, "commit-unknown resourceCount");
    assert.equal(commitUnknown.inventory.metaTotalBytes,
      commitUnknown.totalBytes, "commit-unknown totalBytes");
    assert.equal(commitUnknown.fault, "commit-unknown",
      "commit-unknown fault");
    assert.equal(commitUnknown.faultCauseName,
      "InjectedCommitUnknownError", "commit-unknown cause name");
    assert.equal(commitUnknown.rowDigestsMatchBeforeFault, true,
      "commit-unknown rows differ from pre-fault bundle");
    assert.equal(commitUnknown.planDigestMatchesCandidate, true,
      "commit-unknown planDigest is not the candidate's");
    assert.equal(commitUnknown.entriesDigestMatchesCandidate, true,
      "commit-unknown entriesDigest is not the candidate's");
    assert.equal(commitUnknown.planDigestMatchesExpectedPlan, true,
      "commit-unknown planDigest is not the expected plan's");
    assert.equal(commitUnknown.inventory.resourceCount,
      commitUnknown.resourceCount, "commit-unknown row count");
    assert.equal(commitUnknown.inventory.storedBytes,
      commitUnknown.totalBytes, "commit-unknown row bytes");
    assert.equal(commitUnknown.strictSnapshotUnchanged, true,
      "commit-unknown changed the strict baseline");
    assertConsumptionRefused(commitUnknown, "commit-unknown");
    const readbackUnknown = byName["readback-unknown"];
    assert.equal(readbackUnknown.stored, false,
      "readback-unknown stored");
    assert.equal(readbackUnknown.stage, "read-back",
      "readback-unknown stage");
    assert.equal(readbackUnknown.reason, "read-back-failed",
      "readback-unknown reason");
    assert.equal(readbackUnknown.arrivals, total,
      "readback-unknown arrivals");
    assert.equal(readbackUnknown.outcomeClass,
      "readback-outcome-unknown", "readback-unknown outcomeClass");
    assert.equal(readbackUnknown.storageOnlySaved, true,
      "readback-unknown storageOnlySaved");
    assert.equal(readbackUnknown.storageOnlyReadbackVerified, null,
      "readback-unknown storageOnlyReadbackVerified must be " +
      "null (read-back threw, outcome unknown)");
    assert.equal(readbackUnknown.storageOnlyInventoryVerified, null,
      "readback-unknown storageOnlyInventoryVerified must be null");
    assert.equal(readbackUnknown.inventoryVerified, null,
      "readback-unknown inventoryVerified must be null");
    assert.equal(readbackUnknown.previousPreserved, false,
      "readback-unknown must not claim previous preserved");
    assert.equal(readbackUnknown.committedNewBundle, true,
      "readback-unknown committed bundle not consistent");
    assert.equal(readbackUnknown.inventoryInternallyConsistent, true,
      "readback-unknown inventory inconsistent");
    assert.equal(readbackUnknown.inventory.savedAt,
      readbackUnknown.savedAt, "readback-unknown savedAt");
    assert.equal(readbackUnknown.fault, "readback-unknown",
      "readback-unknown fault");
    assert.equal(readbackUnknown.faultErrorName,
      "InjectedReadbackUnknownError",
      "readback-unknown error name is not the injected fault");
    assert.equal(readbackUnknown.faultCauseName, null,
      "readback-unknown cause name");
    assert.equal(readbackUnknown.rowDigestsMatchBeforeFault, true,
      "readback-unknown rows differ from pre-fault bundle");
    assert.equal(readbackUnknown.planDigestMatchesCandidate, true,
      "readback-unknown planDigest is not the candidate's");
    assert.equal(readbackUnknown.entriesDigestMatchesCandidate, true,
      "readback-unknown entriesDigest is not the candidate's");
    assert.equal(readbackUnknown.planDigestMatchesExpectedPlan, true,
      "readback-unknown planDigest is not the expected plan's");
    assert.equal(readbackUnknown.inventory.resourceCount,
      readbackUnknown.resourceCount,
      "readback-unknown inventory count vs candidate");
    assert.equal(readbackUnknown.inventory.storedBytes,
      readbackUnknown.totalBytes,
      "readback-unknown inventory bytes vs candidate");
    assert.equal(readbackUnknown.inventory.metaResourceCount,
      readbackUnknown.resourceCount, "readback-unknown meta count");
    assert.equal(readbackUnknown.inventory.metaTotalBytes,
      readbackUnknown.totalBytes, "readback-unknown meta bytes");
    assert.equal(readbackUnknown.strictSnapshotUnchanged, true,
      "readback-unknown changed the strict baseline");
    assertConsumptionRefused(readbackUnknown, "readback-unknown");
    for (const name of ["meta-mutation-fence",
      "commit-unknown-fence", "readback-unknown-fence"]) {
      assert.equal(byName[name].stored, false, `${name} stored`);
      assert.equal(byName[name].arrivals, 0,
        `${name} reached the fixture (not fenced)`);
      assert.equal(byName[name].reason, "indexeddb-unavailable",
        `${name} reason`);
      assert.equal(byName[name].snapshotUnchanged, true,
        `${name} changed the storage-only database`);
      assert.equal(byName[name].strictSnapshotUnchanged, true,
        `${name} changed the strict baseline`);
    }
    assertStoredFlags(byName["final-restore"], "final-restore");
    // Exact per-scenario expectations: strict/storage-only
    // flags distinguish explicit false (stage returned it)
    // from null (stage never returned / flag not defined by
    // any stage reached); consumption is either probed and
    // refused or explicitly null (not probed) -- an unprobed
    // scenario never passes as zero adapter calls. The table
    // must cover exactly the scenarios that ran.
    const ACQUIRE_ONLY_STRICT = { spriteVerified: false,
      bundleVerified: false, inventoryVerified: null,
      readbackVerified: null, glyphsVerified: null,
      iconReferenceCoverageVerified: false,
      renderingVerified: false };
    const ALL_STRICT_FALSE = Object.fromEntries(
      STRICT_FLAG_NAMES.map(flag => [flag, false]));
    const ALL_STRICT_NULL = Object.fromEntries(
      STRICT_FLAG_NAMES.map(flag => [flag, null]));
    const STORED_STORAGE_ONLY = { storageOnlyAcquired: true,
      storageOnlySpriteVerified: true, storageOnlySaved: true,
      storageOnlyReadbackVerified: true,
      storageOnlyInventoryVerified: true };
    const ACQUIRED_ONLY_STORAGE_ONLY = { storageOnlyAcquired: true,
      storageOnlySpriteVerified: true, storageOnlySaved: null,
      storageOnlyReadbackVerified: null,
      storageOnlyInventoryVerified: null };
    const NOT_ACQUIRED_STORAGE_ONLY = { storageOnlyAcquired: false,
      storageOnlySpriteVerified: false, storageOnlySaved: null,
      storageOnlyReadbackVerified: null,
      storageOnlyInventoryVerified: null };
    const NOT_REACHED_STORAGE_ONLY = { storageOnlyAcquired: null,
      storageOnlySpriteVerified: null, storageOnlySaved: null,
      storageOnlyReadbackVerified: null,
      storageOnlyInventoryVerified: null };
    const storedExpectation = rowDigestsMatchBeforeFault => ({
      fault: null, consumption: "refused",
      strict: ALL_STRICT_FALSE, storageOnly: STORED_STORAGE_ONLY,
      rowDigestsMatchBeforeFault });
    const negativeExpectation = { fault: null, consumption: null,
      strict: ACQUIRE_ONLY_STRICT,
      storageOnly: NOT_ACQUIRED_STORAGE_ONLY };
    const fenceExpectation = { fault: null, consumption: null,
      strict: ALL_STRICT_NULL, storageOnly: NOT_REACHED_STORAGE_ONLY };
    const expectedScenarios = {
      "trusted-normal": storedExpectation(null),
      "raw-acao-missing": negativeExpectation,
      "raw-acao-mismatch": negativeExpectation,
      "referer-mismatch": negativeExpectation,
      "unconfirmed": { fault: null, consumption: null,
        strict: ACQUIRE_ONLY_STRICT,
        storageOnly: ACQUIRED_ONLY_STORAGE_ONLY },
      "sprite-duplicate-2x": negativeExpectation,
      "sprite-invalid-1x": negativeExpectation,
      "unknown-icon": negativeExpectation,
      "missing-static": negativeExpectation,
      "quota-abort": { fault: "quota-abort", consumption: "refused",
        strict: ACQUIRE_ONLY_STRICT,
        storageOnly: ACQUIRED_ONLY_STORAGE_ONLY,
        rowDigestsMatchBeforeFault: true },
      "quota-retry": storedExpectation(true),
      "meta-mutation": { fault: "meta-mutation",
        consumption: "refused", strict: ALL_STRICT_FALSE,
        storageOnly: { storageOnlyAcquired: true,
          storageOnlySpriteVerified: true, storageOnlySaved: true,
          storageOnlyReadbackVerified: false,
          storageOnlyInventoryVerified: false },
        rowDigestsMatchBeforeFault: true },
      "meta-mutation-fence": fenceExpectation,
      "meta-mutation-restore": storedExpectation(true),
      "commit-unknown": { fault: "commit-unknown",
        consumption: "refused", strict: ACQUIRE_ONLY_STRICT,
        storageOnly: ACQUIRED_ONLY_STORAGE_ONLY,
        rowDigestsMatchBeforeFault: true },
      "commit-unknown-fence": fenceExpectation,
      "readback-unknown": { fault: "readback-unknown",
        consumption: "refused", strict: ACQUIRE_ONLY_STRICT,
        storageOnly: { storageOnlyAcquired: true,
          storageOnlySpriteVerified: true, storageOnlySaved: true,
          storageOnlyReadbackVerified: null,
          storageOnlyInventoryVerified: null },
        rowDigestsMatchBeforeFault: true },
      "readback-unknown-fence": fenceExpectation,
      "final-restore": storedExpectation(true),
    };
    assert.deepEqual(scenarios.map(sc => sc.name).sort(),
      Object.keys(expectedScenarios).sort(),
      "scenario expectation table does not cover exactly " +
      "the scenarios that ran");
    for (const sc of scenarios) {
      const expected = expectedScenarios[sc.name];
      assert.equal(sc.strictSnapshotUnchanged, true,
        `${sc.name} changed the strict baseline`);
      assert.equal(sc.fault, expected.fault, `${sc.name} fault`);
      assert.equal(sc.acknowledgedAbort, sc.name === "quota-abort",
        `${sc.name} acknowledgedAbort`);
      for (const flag of STRICT_FLAG_NAMES)
        assert.equal(sc[flag], expected.strict[flag],
          `${sc.name} strict flag ${flag}`);
      for (const flag of Object.keys(expected.storageOnly))
        assert.equal(sc[flag], expected.storageOnly[flag],
          `${sc.name} ${flag}`);
      if (expected.consumption === "refused")
        assertConsumptionRefused(sc, sc.name);
      else
        assert.equal(sc.consumption, null,
          `${sc.name} consumption must be null (not probed)`);
      assert.equal("planDigestMatchesCandidate" in sc,
        expected.consumption === "refused",
        `${sc.name} candidate-digest proof presence`);
      assert.equal("rowDigestsMatchBeforeFault" in sc,
        "rowDigestsMatchBeforeFault" in expected,
        `${sc.name} row-digest proof presence`);
      if ("rowDigestsMatchBeforeFault" in expected)
        assert.equal(sc.rowDigestsMatchBeforeFault,
          expected.rowDigestsMatchBeforeFault,
          `${sc.name} rowDigestsMatchBeforeFault`);
    }
    assert.equal(reopenVerified, true, "reopen inventory mismatch");
    assert.equal(reopen.scope, "storage-only-v1");
    assert.equal(reopen.iconReferenceCoverageVerified, false);
    assert.equal(reopen.renderingVerified, false);
    assert.equal(reopen.metaResourceCount, reopen.resourceCount,
      "reopen meta/row resourceCount mismatch");
    assert.equal(reopen.metaTotalBytes, reopen.storedBytes,
      "reopen meta/row totalBytes mismatch");
    assert.deepEqual(reopen.metaKeys, ["current"], "reopen metaKeys");
    assert.equal(reopen.kinds.glyph ?? 0, 0, "glyph resources stored");
    assert.equal(reopen.savedAt, out.evidence.savedAt,
      "reopen savedAt vs final evidence");
    assert.equal(reopen.resourceCount, out.evidence.resourceCount,
      "reopen resourceCount vs final evidence");
    assert.equal(reopen.storedBytes, out.evidence.storedBytes,
      "reopen storedBytes vs final evidence");
    assert.equal(reopen.strictSnapshotUnchanged, true,
      "reopen changed the strict baseline");
    assert.equal(reopenMetaMutation?.newDocument, true,
      "reopen meta mutation new document not confirmed");
    assert.equal(reopenMetaMutation?.inventoryMatches, false,
      "reopen meta mutation inventory matched");
    assert.equal(reopenMetaMutation?.accepted, false,
      "reopen meta mutation accepted");
    assert.equal(reopenMetaMutation?.rowsUnchanged, true,
      "reopen meta mutation changed rows");
    assert.equal(reopenMetaMutation?.metaChanged, true,
      "reopen meta mutation meta unchanged");
    assert.equal(reopenMetaMutation?.strictSnapshotUnchanged, true,
      "reopen meta mutation changed the strict baseline");
    assert.equal(strictEnd.unchanged, true,
      "strict baseline changed by the end");
    // Isolation probe evidence from the final counters (the probe
    // stayed armed for the whole run, so a late retry/arrival would
    // be visible here). Aggregate only: no URL, token, or port.
    assert.equal(interrupted, null, `interrupted by ${interrupted}`);
    const probeObservation = armedProbe?.observations[0] ?? null;
    const isolationProbe = {
      attempted: armedProbe !== null,
      distinctOrigin: Boolean(probeOrigin) &&
        probeOrigin !== pageOrigin && probeOrigin !== resourceOrigin,
      method: probeObservation?.method ?? null,
      resourceType: probeObservation?.resourceType ?? null,
      frameMatches: probeObservation?.frameMatches ?? false,
      pageOutcome: isolationProbePage?.outcome ?? null,
      observedRequests: armedProbe?.observations.length ?? 0,
      blockedRequests: armedProbe?.observations
        .filter(o => o.blocked === true).length ?? 0,
      failRequestAcknowledged: probeObservation?.ack === true,
      serverArrivals: probeHits.length,
      serverConnections: probeConnections,
      serviceWorkerController:
        isolationProbePage?.serviceWorkerController ?? true,
      observationComplete: Boolean(probeObservation) &&
        probeObservation.ack !== null,
    };
    assert.ok(["Fetch", "XHR"].includes(isolationProbe.resourceType),
      `isolation probe resourceType: ${isolationProbe.resourceType}`);
    assert.deepEqual(isolationProbe, {
      attempted: true, distinctOrigin: true, method: "GET",
      resourceType: isolationProbe.resourceType, frameMatches: true,
      pageOutcome: "rejected", observedRequests: 1,
      blockedRequests: 1, failRequestAcknowledged: true,
      serverArrivals: 0, serverConnections: 0,
      serviceWorkerController: false, observationComplete: true,
    }, "isolation probe evidence incomplete at end of run");
    console.log(JSON.stringify({
      localFixture: true, startedAt, finishedAt: new Date().toISOString(),
      providerCommunication: 0,
      seed, scenarios, caller, isolationProbe, reopen,
      reopenMetaMutation, strictEnd,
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
        out.storageOnlyInventoryVerified ?? null,
      evidence: out.evidence,
      witness: {
        ok: evidence.ok, reason: evidence.reason ?? null,
        observedResponses: evidence.observedResponses,
        expectedCount: evidence.expectedCount,
        generation: evidence.generation,
      },
      reopen,
      outcomeClass: out.outcomeClass ?? null,
      storageOnlyBefore: inventorySummary(storageOnlyBefore),
      strictDatabase: strictEnd,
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
    for (const flag of ["storageOnlyAcquired",
      "storageOnlySpriteVerified", "storageOnlySaved",
      "storageOnlyReadbackVerified", "storageOnlyInventoryVerified"])
      assert.equal(out.evidence[flag], true, `evidence ${flag}`);
    for (const flag of ["spriteVerified", "bundleVerified",
      "inventoryVerified", "readbackVerified", "glyphsVerified",
      "iconReferenceCoverageVerified", "renderingVerified"])
      assert.equal(out.evidence[flag], false, `evidence strict ${flag}`);
    assert.equal(out.evidence.scope, "storage-only-v1",
      "evidence scope mismatch");
    assert.equal(reopen.metaResourceCount, reopen.resourceCount,
      "reopen meta/row resourceCount mismatch");
    assert.equal(reopen.metaTotalBytes, reopen.storedBytes,
      "reopen meta/row totalBytes mismatch");
    assert.deepEqual(reopen.metaKeys, ["current"], "reopen metaKeys");
    assert.equal(strictEnd.unchanged, true,
      strictBefore.exists
        ? "strict database changed during real acceptance"
        : "strict database was created during real acceptance");
    assert.equal(reopenVerified, true,
      "reopen key/content digest mismatch");
    assert.equal(normal.fetchGate.failure, null,
      `fetch gate failure: ${normal.fetchGate.failure}`);
    assert.equal(blockedExternal.length, 0, "blocked request during run");
  }
} catch (error) {
  try { await cleanup(); } catch (cleanupError) {
    throw new AggregateError([error, cleanupError],
      "runner failed and cleanup also failed");
  }
  throw error;
}
await cleanup();
