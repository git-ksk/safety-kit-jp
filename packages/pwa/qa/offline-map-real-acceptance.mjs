#!/usr/bin/env node
/**
 * Non-distributed REAL acceptance runner (Issue #440). One explicit,
 * operator-started run only: it serves the acceptance page from a
 * loopback HTTPS origin, lets the page fetch the fixed provider
 * resources from tiles.openfreemap.org through platform fetch, gates
 * every fetch start/response on the external CDP observation (raw
 * Access-Control-Allow-Origin and actually-sent Referer), and lets
 * the existing device-font route save to native IndexedDB with an
 * independent read-back. It never retries, never publishes, and is
 * not part of `npm test` or CI.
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
  else if (a.startsWith("--confirm-")) opts.confirm.add(a);
  else if (["--chrome", "--lat", "--lon", "--radius-meters", "--min-zoom",
    "--max-zoom", "--estimated-bytes", "--reviewed-at", "--proxy-server"]
    .includes(a) && args[i + 1])
    opts[a.slice(2)] = args[++i];
  else throw new Error(`unknown or incomplete argument: ${a}`);
}
assert.equal(opts.realAcceptance, true,
  "refusing: --real-acceptance is required (no implicit real run)");
for (const flag of ["--confirm-terms", "--confirm-licenses",
  "--confirm-cors-wildcard", "--confirm-web-referer"])
  assert.ok(opts.confirm.has(flag), `refusing: ${flag} is required`);
const reviewedAt = opts["reviewed-at"];
const reviewedMs = Date.parse(reviewedAt ?? "");
assert.ok(Number.isFinite(reviewedMs) &&
  new Date(reviewedMs).toISOString() === reviewedAt &&
  reviewedMs <= Date.now() && Date.now() - reviewedMs <= 86_400_000,
  "refusing: --reviewed-at must be an ISO timestamp within 24h");
const chromePath = opts.chrome || process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
assert.ok(existsSync(chromePath), `Chrome executable not found: ${chromePath}`);
const planInput = {
  lat: Number(opts.lat), lon: Number(opts.lon),
  radiusMeters: Number(opts["radius-meters"]),
  minZoom: Number(opts["min-zoom"]), maxZoom: Number(opts["max-zoom"]),
};
const estimatedBytes = Number(opts["estimated-bytes"]);
assert.ok(Number.isSafeInteger(estimatedBytes) && estimatedBytes > 0 &&
  estimatedBytes <= 50_000_000, "refusing: invalid --estimated-bytes");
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
const expectedUrls = [...new Set(providerUrls)];
const expectedCounts = { [OFM_FIXTURE.styleUrl]: 2 };
assert.deepEqual([...expectedRealUrls(plan)].sort(), [...expectedUrls].sort(),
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
const providerOrigin = `https://${OFM_FIXTURE.host}`;
// Some operator environments reach the internet only through a proxy;
// Chrome must use it explicitly or platform fetch fails before any
// provider response exists. Loopback page traffic always bypasses it.
// Credentials in the proxy URL are refused (process-list exposure).
const proxyServer = opts["proxy-server"] ||
  process.env.HTTPS_PROXY || process.env.https_proxy || null;
if (proxyServer) {
  const parsed = new URL(proxyServer);
  assert.ok(!parsed.username && !parsed.password,
    "refusing: proxy URL must not contain credentials");
}

// F1: one-time exact-URL start permits, consumed at
// Fetch.requestPaused before any provider request is sent.
const fetchGate = createFetchStartGate({
  expectedUrls, expectedCounts, providerOrigin, pageOrigin,
  moduleNames: [...moduleNames],
});
const profileDir = mkdtempSync(join(work, "profile-"));
let chrome, ws;
const blockedExternal = [];
let providerTrafficClosed = false;
const runId = "real-440";
try {
  chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--disable-background-networking",
    ...(proxyServer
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
    const decision = fetchGate.decide(request);
    if (decision.allow)
      page("Fetch.continueRequest", { requestId }).catch(() => {});
    else {
      blockedExternal.push(decision.reason);
      page("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
        .catch(() => {});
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
  const frameId = frameTree.frame.id;

  // Load modules and verify no Service Worker controls the page
  // before observation starts, so module GETs never enter the ledger.
  await evaluate(`(async () => {
    if (navigator.serviceWorker?.controller)
      throw new Error("service worker controls acceptance page");
    const [planMod, acceptance, profile, policy, runnerMod] = await Promise.all([
      import("/modules/offline-map-plan.mjs"),
      import("/modules/offline-map-vector-acceptance.mjs"),
      import("/modules/offline-map-vector-device-font-profile.mjs"),
      import("/modules/offline-map-vector-real-policy.mjs"),
      import("/modules/offline-map-vector-browser-runner.mjs"),
    ]);
    window.__skjModules = { planMod, acceptance, profile, policy };
    window.__skjGate = runnerMod.createRunVerdictGate();
    return true;
  })()`);
  const ledger = createBrowserObservationLedger({
    runId, planKey, generation, origin: pageOrigin, expectedUrls, expectedCounts,
  });
  const correlator = createCdpObservationCorrelator({
    ledger, sessionId, frameId, pageOrigin, expectedUrls, expectedCounts,
  });
  let nextStartSeq = 1;
  const seqUrls = new Map();
  const verdictLog = [];
  const startCounts = new Map();
  const resolveVerdict = (seq, kind, verdict) => {
    verdictLog.push({ seq, kind, ok: verdict.ok, reason: verdict.reason ?? null });
    return evaluate(
    `window.__skjResolveVerdict(${JSON.stringify(runId)}, ${seq}, ` +
    `${JSON.stringify(kind)}, ${JSON.stringify(verdict)})`).catch(() => {});
  };
  listeners.push(message => {
    if (message.sessionId !== sessionId) return;
    if (message.method?.startsWith("Network.")) {
      correlator.ingest(message);
    } else if (message.method === "Runtime.bindingCalled" &&
               message.params.name === "__skjWitness") {
      const payload = JSON.parse(message.params.payload);
      if (payload.phase === "start") {
        const count = (startCounts.get(payload.url) ?? 0) + 1;
        let ok = correlator.mayStart() && !fetchGate.failure &&
          payload.seq === nextStartSeq &&
          expectedUrls.includes(payload.url) &&
          count <= (expectedCounts[payload.url] ?? 1);
        // Grant the one-time pre-send permit for this exact URL;
        // Fetch.requestPaused must consume it before sending.
        if (ok) ok = fetchGate.grant(payload.seq, payload.url);
        if (ok) {
          nextStartSeq += 1;
          seqUrls.set(payload.seq, payload.url);
          startCounts.set(payload.url, count);
        }
        resolveVerdict(payload.seq, "start",
          { ok, reason: ok ? null
            : fetchGate.failure ?? correlator.failure ?? "start-seq-mismatch" });
        return;
      }
      (async () => {
        if (payload.phase === "confirm") {
          const gateSnap = fetchGate.snapshot();
          const confirmed = (!fetchGate.failure &&
              gateSnap.outstanding === 0 &&
              gateSnap.consumed === gateSnap.granted)
            ? correlator.confirmComplete()
            : { ok: false, reason: fetchGate.failure ??
                "fetch-permit-outstanding" };
          if (confirmed.ok) {
            providerTrafficClosed = true;
            fetchGate.close();
          }
          await resolveVerdict(0, "confirm",
            { ok: confirmed.ok, reason: confirmed.ok ? null : confirmed.reason });
          return;
        }
        if (seqUrls.get(payload.seq) !== payload.url) {
          await resolveVerdict(payload.seq, "response",
            { ok: false, reason: "seq-url-mismatch" });
          return;
        }
        const deadline = Date.now() + 5000;
        while (!correlator.cdpComplete(payload.url) && !correlator.failure &&
               Date.now() < deadline)
          await new Promise(done => setTimeout(done, 20));
        let verdict;
        if (correlator.failure) {
          verdict = { ok: false, reason: correlator.failure };
        } else if (!correlator.cdpComplete(payload.url)) {
          verdict = { ok: false, reason: "cdp-observation-incomplete" };
        } else if (!payload.readable) {
          verdict = { ok: false, reason: "platform-fetch-failed" };
        } else {
          const ok = correlator.observePlatform({ url: payload.url,
            status: payload.status, responseType: payload.responseType });
          verdict = { ok, reason: ok ? null
            : correlator.rawAcao(payload.url) !== "*"
              ? "raw-cors-unverified" : correlator.failure ?? "gate-rejected" };
        }
        await resolveVerdict(payload.seq, "response", verdict);
      })();
    }
  });

  const startedAt = new Date().toISOString();
  const out = await evaluate(`(async () => {
    const { planMod, acceptance, profile, policy } = window.__skjModules;
    const gate = window.__skjGate;
    window.__skjResolveVerdict = (runId, seq, kind, verdict) =>
      gate.resolve(runId, seq, kind, verdict);
    const planInput = ${JSON.stringify(planInput)};
    const plan = planMod.planOfflineMapTiles(planInput);
    const estimatedBytes = ${estimatedBytes};
    // F2: runner-owned witness session bound to this run/plan/
    // generation/response set; no bare callback reaches acceptance.
    const witnessMod = await import(
      "/modules/offline-map-vector-real-witness.mjs");
    const realWitnessSession = witnessMod.createRealWitnessSession({
      runId: ${JSON.stringify(runId)},
      planKey: JSON.stringify(plan),
      generation: ${JSON.stringify(generation)},
      expectedUrls: ${JSON.stringify(expectedUrls)},
      expectedCounts: ${JSON.stringify(expectedCounts)},
      verdictChannel: async event => {
        const seq = event.phase === "confirm" ? 0 : event.seq;
        const verdictPromise = gate.wait(${JSON.stringify(runId)}, seq,
          event.phase, { timeoutMs: 10000 });
        window.__skjWitness(JSON.stringify(event));
        return verdictPromise;
      },
    });
    const now = new Date();
    const result = await acceptance.acquireAndStoreOfflineVectorBundle({
      plan, estimatedBytes,
      destination: { provider: "OpenFreeMap", sends: "tile-coordinates" },
      confirmation: { radiusMeters: plan.radiusMeters,
        tileCount: plan.tileCount, estimatedBytes,
        provider: "OpenFreeMap", planKey: JSON.stringify(plan) },
      syntheticOnly: false, realAcceptance: true,
      profileId: profile.DEVICE_FONT_PROFILE_ID,
      indexedDB: globalThis.indexedDB,
      savedAt: now.toISOString(), nowMs: now.getTime(),
      realPreflight: {
        provider: "OpenFreeMap",
        profileId: profile.DEVICE_FONT_PROFILE_ID,
        planKey: JSON.stringify(plan),
        origin: location.origin,
        reviewedAt: ${JSON.stringify(reviewedAt)},
        termsUrl: "https://openfreemap.org/tos/",
        termsConfirmed: true, licensesConfirmed: true,
        corsWildcardConfirmed: true, webRefererConfirmed: true,
        urls: [...policy.expectedRealUrls(plan)],
      },
      realWitnessSession,
    });
    return JSON.parse(JSON.stringify(result));
  })()`, 90000);
  const evidence = correlator.finalize();

  // Persistence across a document reopen in the same profile/origin
  // (F3): capture the verified inventory (key set + every resource
  // byte digest) before reload, wait for a genuinely new document /
  // execution context (not a fixed sleep), then require the reopened
  // inventory to match exactly. Only aggregate values are reported.
  const inventoryExpression = `(async () => {
    const { OFFLINE_VECTOR_DEVICE_FONT_IDB: cfg } =
      await import("/modules/offline-map-vector-device-font-idb.mjs");
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(cfg.databaseName, cfg.version);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const readAll = store => new Promise((resolve, reject) => {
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
        const head = enc.encode(row.key + "\0" + row.kind + "\0" +
          row.id + "\0" + row.bytes.length + "\0");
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
        resourceCount: rows.length,
        storedBytes: rows.reduce((sum, r) => sum + r.bytes.length, 0),
        kinds: rows.reduce((acc, r) => {
          acc[r.kind] = (acc[r.kind] ?? 0) + 1; return acc; }, {}),
        keyDigest,
        contentDigest: hex(await crypto.subtle.digest("SHA-256", joined)),
      };
    } finally { db.close(); }
  })()`;
  let reopen = null;
  let reopenVerified = false;
  if (out.stored) {
    const before = await evaluate(inventoryExpression);
    const beforeOrigin = await evaluate(
      "window.__skjBeforeReload = performance.timeOrigin; " +
      "performance.timeOrigin");
    await page("Page.reload", { ignoreCache: true });
    // Wait for the new document: execution context replaced (the
    // pre-reload marker is gone), timeOrigin advanced, load complete.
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
    const after = await evaluate(inventoryExpression);
    reopenVerified = reopenEvidenceMatches(before, after) &&
      after.profileId === DEVICE_FONT_PROFILE_ID &&
      JSON.stringify(after.metaKeys) === JSON.stringify(before.metaKeys);
    reopen = {
      metaCount: after.metaCount, savedAt: after.savedAt,
      profileId: after.profileId, resourceCount: after.resourceCount,
      storedBytes: after.storedBytes, kinds: after.kinds,
      newDocument, reopenVerified,
    };
  }

  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    stored: out.stored,
    stage: out.stage,
    reason: out.reason,
    inventoryVerified: out.inventoryVerified,
    evidence: out.evidence,
    witness: {
      ok: evidence.ok, reason: evidence.reason ?? null,
      observedResponses: evidence.observedResponses,
      expectedCount: evidence.expectedCount,
      generation: evidence.generation,
    },
    reopen,
    blockedExternalCount: blockedExternal.length,
    fetchGate: fetchGate.snapshot(),
    verdicts: verdictLog,
    correlatorFailure: correlator.failure,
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
  assert.equal(reopenVerified, true,
    "reopen key/content digest mismatch");
  assert.equal(fetchGate.failure, null,
    `fetch gate failure: ${fetchGate.failure}`);
  assert.equal(blockedExternal.length, 0, "blocked request during run");
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  if (chrome?.pid && chrome.exitCode === null) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
    await new Promise(done => { chrome.once("exit", done); setTimeout(done, 5000); });
  }
  pageServer.closeAllConnections?.();
  await new Promise(done => pageServer.close(done));
  rmSync(work, { recursive: true, force: true });
}
