#!/usr/bin/env node
/**
 * Non-distributed browser observation runner (Issue #441, prerequisite
 * for #440). The fixture page and the synthetic resources live on two
 * different loopback HTTPS origins, so platform fetch is a genuine
 * cross-origin CORS fetch. Every response is gated, before any
 * subsequent fetch starts or anything is saved, on the raw
 * Access-Control-Allow-Origin and actually-sent Referer observed
 * outside the page realm via CDP Network extra-info events, bound to
 * one run / plan / generation by the observation ledger.
 *
 * Acquisition, resource verification, native IndexedDB save and the
 * independent read-back run through the existing non-distributed
 * device-font acceptance path in the page; only the transport is
 * rewritten from provider URLs to the loopback fixture origin, so no
 * provider is contacted. This is synthetic QA, not part of `npm test`,
 * adds no dependency, and does not enable publication or
 * real acceptance. Real-provider acceptance remains Issue #440.
 *
 * TLS: Chrome trusts only the throwaway fixture certificate, pinned
 * by SPKI fingerprint; certificate verification is not disabled.
 * Non-loopback traffic is refused by host-resolver rules and by CDP
 * Fetch interception allowing only the two fixture origins.
 *
 * Usage: node packages/pwa/qa/offline-map-browser-runner.mjs [--chrome <path>]
 * Requires openssl (throwaway loopback certificate) and Chrome.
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
} from "../experiments/offline-map/offline-map-vector-browser-runner.mjs";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { OFM_FIXTURE, SPRITE_SUFFIXES, providerResourceUrl }
  from "../experiments/offline-map/offline-map-vector-provider.mjs";

const args = process.argv.slice(2);
let chromePath = process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--chrome" && args[i + 1]) chromePath = args[++i];
  else throw new Error(`unknown or incomplete argument: ${args[i]}`);
}
assert.ok(existsSync(chromePath), `Chrome executable not found: ${chromePath}`);
// Node 20 exposes the CDP WebSocket client only behind a flag.
if (typeof WebSocket === "undefined" && !process.env.SKJ_RUNNER_WS_REEXEC) {
  const child = spawn(process.execPath,
    ["--experimental-websocket", fileURLToPath(import.meta.url), ...args],
    { stdio: "inherit", env: { ...process.env, SKJ_RUNNER_WS_REEXEC: "1" } });
  process.exit(await new Promise(done => child.once("exit", code => done(code ?? 1))));
}
assert.equal(typeof WebSocket, "function", "WebSocket client unavailable");

// --- Synthetic fixture bundle (device-font profile, one tile) ---
const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const planInput = { lat: 35.4437, lon: 139.638, radiusMeters: 1, minZoom: 12, maxZoom: 12 };
const plan = planOfflineMapTiles(planInput);
const planKey = JSON.stringify(plan);
assert.ok(planKey.length <= 512, "planKey exceeds ledger bound");
const generation = "20261227_080001_pt";
const style = {
  version: 8,
  sources: { openmaptiles: { type: "vector", url: `${host}/planet`, maxzoom: 14 } },
  sprite: `${host}/sprites/ofm_f384/ofm`,
  glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
  layers: [
    { id: "background", type: "background" },
    { id: "place", type: "symbol", source: "openmaptiles",
      layout: { "text-field": "{name:ja}", "text-font": ["Noto Sans Regular"],
        "icon-image": "park" } },
  ],
};
const tilejson = {
  tiles: [`${host}/planet/${generation}/{z}/{x}/{y}.pbf`],
  attribution: "© OpenMapTiles Data from OpenStreetMap",
  minzoom: 0, maxzoom: 14,
};
const spriteIndex = ratio => encoder.encode(JSON.stringify({
  park: { width: 24 * ratio, height: 24 * ratio, x: 0, y: 0, pixelRatio: ratio },
}));
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
// Keyed by provider pathname; served only on the loopback fixture origin.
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
const providerUrls = [OFM_FIXTURE.styleUrl, OFM_FIXTURE.sourceUrl,
  OFM_FIXTURE.styleUrl,
  ...SPRITE_SUFFIXES.map(s => providerResourceUrl("sprite", "ofm" + s)),
  ...plan.tiles.map(t => providerResourceUrl("tile", `${t.z}/${t.x}/${t.y}`))];
assert.equal(providerUrls.length, 8);
for (const u of providerUrls)
  assert.ok(fixture.has(new URL(u).pathname), `fixture missing ${u}`);

// --- Throwaway loopback certificate, pinned by SPKI fingerprint ---
const work = mkdtempSync(join(tmpdir(), "skj-offline-runner-"));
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

// --- Page origin: document + existing experiment modules ---
const modulesDir = fileURLToPath(new URL("../experiments/offline-map/", import.meta.url));
const moduleNames = new Set(readdirSync(modulesDir).filter(n => n.endsWith(".mjs")));
let pageOrigin = null;
const pageServer = createServer(tls, (req, res) => {
  const url = new URL(req.url, "https://127.0.0.1");
  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end("<!doctype html><title>offline-map runner fixture</title>");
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
pageOrigin = `https://127.0.0.1:${pageServer.address().port}`;

// --- Resource origin: synthetic fixture only ---
let acaoMode = "wildcard"; // wildcard | exact-sprite-json
const hits = [];
const resourceServer = createServer(tls, (req, res) => {
  const url = new URL(req.url, "https://127.0.0.1");
  hits.push(url.pathname);
  const body = fixture.get(url.pathname);
  if (!body) { res.writeHead(404); res.end(); return; }
  const exact = acaoMode === "exact-sprite-json" &&
    url.pathname === "/sprites/ofm_f384/ofm.json";
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": exact ? pageOrigin : "*",
  });
  res.end(body);
});
await new Promise(done => resourceServer.listen(0, "127.0.0.1", done));
const resourceOrigin = `https://127.0.0.1:${resourceServer.address().port}`;
assert.notEqual(pageOrigin, resourceOrigin);
const expectedUrls = [...new Set(providerUrls.map(u => resourceOrigin + new URL(u).pathname))];
const expectedCounts = { [resourceOrigin + "/styles/liberty"]: 2 };

// --- Chrome + CDP ---
const profileDir = mkdtempSync(join(work, "profile-"));
let chrome, ws;
const blockedExternal = [];
try {
  chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--disable-background-networking",
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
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
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, 30000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Network.enable");
  // Refuse every request outside the two fixture origins, including
  // direct non-loopback IP connections that host rules cannot stop.
  await page("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  listeners.push(message => {
    if (message.sessionId !== sessionId ||
        message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    const allowed = request.url === "about:blank" ||
      request.url.startsWith(pageOrigin + "/") ||
      request.url.startsWith(resourceOrigin + "/");
    if (allowed) page("Fetch.continueRequest", { requestId }).catch(() => {});
    else {
      blockedExternal.push(request.url);
      page("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
        .catch(() => {});
    }
  });
  await page("Runtime.addBinding", { name: "__skjVerdict" });
  const evaluate = async expression => {
    const result = await page("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description || "evaluation failed");
    return result.result.value;
  };
  await page("Page.navigate", { url: pageOrigin + "/" });
  await new Promise(done => setTimeout(done, 300));
  const { frameTree } = await page("Page.getFrameTree");
  const frameId = frameTree.frame.id;

  // Load the existing non-distributed modules once, before any run,
  // so module GETs never mix into a run's observation ledger.
  await evaluate(`(async () => {
    const [planMod, acceptance, profile, idb] = await Promise.all([
      import("/modules/offline-map-plan.mjs"),
      import("/modules/offline-map-vector-acceptance.mjs"),
      import("/modules/offline-map-vector-device-font-profile.mjs"),
      import("/modules/offline-map-vector-device-font-idb.mjs"),
    ]);
    window.__skj = { planMod, acceptance, profile, idb };
    window.__skjVerdictWaiters = new Map();
    window.__skjResolveVerdict = (seq, verdict) => {
      const resolve = window.__skjVerdictWaiters.get(seq);
      if (resolve) { window.__skjVerdictWaiters.delete(seq); resolve(verdict); }
    };
    window.__skjRun = async ({ runId, resourceOrigin, planInput, savedAt, nowMs }) => {
      const { planMod, acceptance, profile } = window.__skj;
      const plan = planMod.planOfflineMapTiles(planInput);
      let seq = 0;
      let stopped = false;
      let receivedBytes = 0;
      const byteCap = 1_000_000; // matches estimatedBytes below
      const starts = [];
      const verdicts = [];
      let queue = Promise.resolve();
      // Serialized wrapper transport: the next platform fetch never
      // starts until the previous response has passed the external
      // raw-header gate. (The acquisition gate's own concurrency
      // accounting is unaffected; real network concurrency is 1.)
      const fetchImpl = (providerUrl, init) => {
        const task = queue.then(async () => {
          if (stopped || init?.signal?.aborted) {
            stopped = true;
            throw new Error("observation-gate-stopped");
          }
          const url = resourceOrigin + new URL(providerUrl).pathname;
          starts.push(url);
          let platform = null;
          let fetchError = null;
          try {
            const res = await fetch(url, { mode: "cors", credentials: "omit",
              referrerPolicy: "origin", redirect: "error", cache: "no-store",
              signal: init?.signal });
            // Stream under the run byte cap and the parent signal;
            // exceeding either stops the queue permanently.
            const chunks = [];
            let total = 0;
            const reader = res.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.length;
              if (receivedBytes + total > byteCap) {
                stopped = true;
                await reader.cancel().catch(() => {});
                throw new Error("observation-gate-byte-cap");
              }
              chunks.push(value);
            }
            receivedBytes += total;
            const bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
            platform = { url, status: res.status, responseType: res.type,
              readable: true, bytes };
          } catch (error) { fetchError = String(error?.name ?? "fetch-error"); }
          const mySeq = ++seq;
          const verdict = await new Promise(resolve => {
            window.__skjVerdictWaiters.set(mySeq, resolve);
            init?.signal?.addEventListener("abort", () => {
              stopped = true;
              window.__skjResolveVerdict(mySeq, { ok: false, reason: "aborted" });
            }, { once: true });
            window.__skjVerdict(JSON.stringify({ runId, seq: mySeq, url,
              status: platform?.status ?? null,
              responseType: platform?.responseType ?? null,
              readable: platform !== null, fetchError }));
            setTimeout(() => window.__skjResolveVerdict(mySeq,
              { ok: false, reason: "verdict-timeout" }), 10000);
          });
          verdicts.push({ url, readable: platform !== null,
            responseType: platform?.responseType ?? null,
            status: platform?.status ?? null, ...verdict });
          if (!verdict.ok || !platform) {
            stopped = true;
            throw new Error("observation-gate-rejected:" + verdict.reason);
          }
          return { ok: platform.status >= 200 && platform.status < 300,
            status: platform.status, url: providerUrl, redirected: false,
            body: new ReadableStream({ start(c) {
              c.enqueue(platform.bytes); c.close(); } }) };
        });
        queue = task.catch(() => {});
        return task;
      };
      const result = await acceptance.acquireAndStoreOfflineVectorBundle({
        plan, estimatedBytes: 1_000_000,
        destination: { provider: "OpenFreeMap", sends: "tile-coordinates" },
        confirmation: { radiusMeters: plan.radiusMeters,
          tileCount: plan.tileCount, estimatedBytes: 1_000_000,
          provider: "OpenFreeMap", planKey: JSON.stringify(plan) },
        fetchImpl, syntheticOnly: true,
        profileId: profile.DEVICE_FONT_PROFILE_ID,
        indexedDB: globalThis.indexedDB,
        savedAt, nowMs,
      });
      return { result: JSON.parse(JSON.stringify(result)), starts, verdicts };
    };
    window.__skjSnapshot = async () => {
      const { OFFLINE_VECTOR_DEVICE_FONT_IDB: cfg } = window.__skj.idb;
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open(cfg.databaseName, cfg.version);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        const readAll = store => new Promise((resolve, reject) => {
          const get = db.transaction(store, "readonly").objectStore(store).getAll();
          const keys = db.transaction(store, "readonly").objectStore(store).getAllKeys();
          let values, ks;
          get.onsuccess = () => { values = get.result; if (ks) resolve({ values, keys: ks }); };
          keys.onsuccess = () => { ks = keys.result; if (values) resolve({ values, keys: ks }); };
          get.onerror = keys.onerror = () => reject(get.error ?? keys.error);
        });
        const meta = await readAll(cfg.metaStore);
        const resources = await readAll(cfg.resourceStore);
        const rows = [];
        for (let i = 0; i < resources.values.length; i++) {
          const row = resources.values[i];
          const bytes = row.bytes instanceof Uint8Array ? row.bytes
            : new Uint8Array(row.bytes);
          const digest = await crypto.subtle.digest("SHA-256", bytes);
          rows.push({ key: String(resources.keys[i]), kind: row.kind, id: row.id,
            byteCount: bytes.length,
            sha256: [...new Uint8Array(digest)]
              .map(b => b.toString(16).padStart(2, "0")).join("") });
        }
        rows.sort((a, b) => a.key.localeCompare(b.key));
        return { meta: meta.values, rows };
      } finally { db.close(); }
    };
    return true;
  })()`);

  async function runScenario(label, { mode, savedAt, nowMs }) {
    acaoMode = mode;
    const hitsBefore = hits.length;
    const ledger = createBrowserObservationLedger({
      runId: `fixture-${label}`, planKey, generation,
      origin: pageOrigin, expectedUrls, expectedCounts,
    });
    const correlator = createCdpObservationCorrelator({
      ledger, sessionId, frameId, pageOrigin, expectedUrls, expectedCounts,
    });
    const onMessage = message => {
      if (message.sessionId !== sessionId) return;
      if (message.method?.startsWith("Network.")) {
        const url = message.params?.request?.url ?? message.params?.response?.url;
        // Only fixture-resource traffic and known document traffic
        // enter the correlator; module GETs happened before the run.
        if (!url || url.startsWith(resourceOrigin + "/") ||
            url === pageOrigin + "/" || url === pageOrigin + "/favicon.ico" ||
            url === "about:blank" ||
            message.method.endsWith("ExtraInfo") ||
            message.method === "Network.loadingFailed")
          correlator.ingest(message);
      } else if (message.method === "Runtime.bindingCalled" &&
                 message.params.name === "__skjVerdict") {
        const payload = JSON.parse(message.params.payload);
        if (payload.runId !== `fixture-${label}`) return;
        (async () => {
          const deadline = Date.now() + 5000;
          while (!correlator.cdpComplete(payload.url) && Date.now() < deadline)
            await new Promise(done => setTimeout(done, 20));
          let verdict;
          if (!correlator.cdpComplete(payload.url)) {
            verdict = { ok: false, reason: "cdp-observation-incomplete" };
          } else if (!payload.readable) {
            verdict = { ok: false,
              reason: correlator.rawAcao(payload.url) !== "*"
                ? "raw-cors-unverified" : "platform-fetch-failed" };
          } else {
            let ok = correlator.observePlatform({ url: payload.url,
              status: payload.status, responseType: payload.responseType });
            if (ok && payload.seq === providerUrls.length) {
              // Pre-save confirmation: settle, then require every
              // observation complete with no irreversible failure
              // before the acquisition gate may proceed to save.
              await new Promise(done => setTimeout(done, 200));
              ok = !correlator.failure &&
                expectedUrls.every(u => !correlator.cdpComplete(u));
              if (!ok) verdict = { ok: false,
                reason: correlator.failure ?? "observation-incomplete-before-save" };
            }
            verdict ??= { ok, reason: ok ? null
              : (correlator.rawAcao(payload.url) !== "*"
                  ? "raw-cors-unverified" : correlator.failure ?? "gate-rejected") };
          }
          await evaluate(`window.__skjResolveVerdict(${payload.seq}, ${
            JSON.stringify(verdict)})`).catch(() => {});
        })();
      }
    };
    listeners.push(onMessage);
    try {
      const out = await evaluate(`window.__skjRun(${JSON.stringify({
        runId: `fixture-${label}`, resourceOrigin, planInput, savedAt, nowMs })})`);
      await new Promise(done => setTimeout(done, 200)); // late events surface
      return { ...out, evidence: correlator.finalize(),
        scenarioHits: hits.slice(hitsBefore) };
    } finally {
      listeners.splice(listeners.indexOf(onMessage), 1);
      acaoMode = "wildcard";
    }
  }

  // Normal: cross-origin platform fetch, raw wildcard + origin
  // Referer per response, existing save + independent read-back.
  const normal = await runScenario("normal", { mode: "wildcard",
    savedAt: "2026-12-30T02:00:00.000Z", nowMs: Date.parse("2026-12-30T03:00:00Z") });
  assert.equal(normal.result.stored, true,
    `normal not stored: ${JSON.stringify(normal.result)}`);
  assert.equal(normal.result.stage, "read-back");
  assert.equal(normal.result.inventoryVerified, true);
  assert.equal(normal.result.evidence.profileId, "device-font-6.23.1-v1");
  assert.equal(normal.result.evidence.resourceCount, 6);
  assert.equal(normal.result.evidence.tileCount, 1);
  assert.equal(normal.result.evidence.preliminaryRequests, 2);
  assert.equal(normal.result.evidence.resourceRequests, 6);
  assert.equal(normal.result.evidence.realRoute, false);
  assert.equal(normal.evidence.ok, true, JSON.stringify(normal.evidence));
  assert.equal(normal.evidence.observedResponses, 8);
  assert.equal(normal.evidence.expectedCount, 8);
  assert.equal(normal.evidence.planKey, planKey);
  assert.equal(normal.evidence.generation, generation);
  assert.equal(normal.starts.length, 8);
  assert.equal(normal.scenarioHits.length, 8);
  assert.ok(normal.verdicts.every(v => v.ok && v.responseType === "cors"),
    JSON.stringify(normal.verdicts));
  const snapshot = await evaluate("window.__skjSnapshot()");
  assert.equal(snapshot.meta.length, 1);
  assert.equal(snapshot.meta[0].savedAt, "2026-12-30T02:00:00.000Z");
  assert.equal(snapshot.meta[0].profileId, "device-font-6.23.1-v1");
  assert.equal(snapshot.rows.length, 6);
  const expectedRows = new Map([...fixture].filter(([p]) => p !== "/planet")
    .map(([p, b]) => [createHash("sha256").update(b).digest("hex"), b.length]));
  for (const row of snapshot.rows)
    assert.equal(expectedRows.get(row.sha256), row.byteCount,
      `stored row mismatch: ${JSON.stringify(row)}`);
  console.log("normal: 8/8 cross-origin responses raw-CORS/Referer gated, " +
    "existing device-font save + independent native IDB read-back matched");

  // Negative: sprite JSON is readable (exact-origin ACAO passes
  // browser CORS) but raw ACAO is not "*", so the gate must stop
  // subsequent fetches and any new save; the old save stays intact.
  const negative = await runScenario("exact-acao", { mode: "exact-sprite-json",
    savedAt: "2026-12-30T02:30:00.000Z", nowMs: Date.parse("2026-12-30T03:00:00Z") });
  const lastVerdict = negative.verdicts[negative.verdicts.length - 1];
  assert.deepEqual(
    { readable: lastVerdict.readable, responseType: lastVerdict.responseType,
      status: lastVerdict.status, ok: lastVerdict.ok, reason: lastVerdict.reason },
    { readable: true, responseType: "cors", status: 200, ok: false,
      reason: "raw-cors-unverified" });
  assert.equal(negative.result.stored, false);
  assert.equal(negative.result.stage, "fetch");
  assert.equal(negative.result.reason, "fetch-failed");
  assert.equal(negative.evidence.ok, false);
  assert.equal(negative.evidence.reason, "raw-cors-unverified");
  assert.equal(negative.evidence.observedRequests, 4);
  assert.equal(negative.starts.length, 4, "subsequent fetch started after gate rejection");
  assert.equal(negative.scenarioHits.length, 4);
  assert.ok(!negative.scenarioHits.some(p => p.includes(".pbf")),
    "tile fetch started after gate rejection");
  const snapshotAfter = await evaluate("window.__skjSnapshot()");
  assert.deepEqual(snapshotAfter, snapshot, "old save changed by rejected run");
  console.log("negative control: readable exact-origin ACAO rejected as " +
    "raw-cors-unverified; subsequent fetches 0, new save 0, old save unchanged");

  // Non-loopback refusal: direct IP and named host are both blocked
  // before any connection; fixture servers see nothing.
  const hitsBeforeExternal = hits.length;
  const external = await evaluate(`(async () => {
    const attempts = [];
    for (const url of ["https://93.184.216.34/", "https://example.com/"]) {
      try { await fetch(url, { mode: "cors", credentials: "omit" }); attempts.push("readable"); }
      catch { attempts.push("blocked"); }
    }
    return attempts;
  })()`);
  assert.deepEqual(external, ["blocked", "blocked"]);
  assert.equal(hits.length, hitsBeforeExternal);
  assert.ok(blockedExternal.length >= 2, JSON.stringify(blockedExternal));
  console.log("external control: non-loopback IP and host requests blocked, external hits 0");
  console.log("offline-map browser runner fixture passed (no provider contacted).");
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  if (chrome?.pid && chrome.exitCode === null) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
    await new Promise(done => { chrome.once("exit", done); setTimeout(done, 5000); });
  }
  for (const server of [pageServer, resourceServer]) {
    server.closeAllConnections?.();
    await new Promise(done => server.close(done));
  }
  rmSync(work, { recursive: true, force: true });
}
