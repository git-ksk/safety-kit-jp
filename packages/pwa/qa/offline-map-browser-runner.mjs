#!/usr/bin/env node
/**
 * Non-distributed browser observation runner (Issue #441, prerequisite
 * for #440). Serves a synthetic fixture over loopback HTTPS, launches
 * Chrome with a throwaway profile, and observes platform fetch +
 * native IndexedDB from outside the page realm via CDP Network
 * extra-info events (actually-sent Referer, raw
 * Access-Control-Allow-Origin). Observations are bound to one run /
 * plan / generation by the observation ledger.
 *
 * This is optional QA: not part of `npm test`, adds no dependency,
 * contacts no provider, and does not enable publication or real
 * acceptance. Real-provider acceptance remains Issue #440.
 *
 * Usage: node packages/pwa/qa/offline-map-browser-runner.mjs [--chrome <path>]
 * Requires openssl (throwaway loopback certificate) and Chrome.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCdpNetworkEvent,
  cdpRequestObservation,
  createBrowserObservationLedger,
} from "../experiments/offline-map/offline-map-vector-browser-runner.mjs";

const args = process.argv.slice(2);
let chromePath = process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--chrome" && args[i + 1]) chromePath = args[++i];
  else throw new Error(`unknown or incomplete argument: ${args[i]}`);
}
assert.ok(existsSync(chromePath), `Chrome executable not found: ${chromePath}`);

const work = mkdtempSync(join(tmpdir(), "skj-offline-runner-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
  "-keyout", join(work, "key.pem"), "-out", join(work, "cert.pem"),
  "-days", "1", "-subj", "/CN=127.0.0.1",
  "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });

// Synthetic fixture resources only; no provider data.
const fixture = new Map([
  ["/fixture/style.json", Buffer.from(JSON.stringify({ version: 8, sources: {}, layers: [] }))],
  ["/fixture/tile.pbf", Buffer.from([0x1a, 0x03, 0x66, 0x6f, 0x6f])],
]);
let omitAcao = false;
const server = createServer({
  key: readFileSync(join(work, "key.pem")),
  cert: readFileSync(join(work, "cert.pem")),
}, (req, res) => {
  const url = new URL(req.url, "https://127.0.0.1");
  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end("<!doctype html><title>offline-map runner fixture</title>");
    return;
  }
  const body = fixture.get(url.pathname);
  if (!body) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...(omitAcao ? {} : { "Access-Control-Allow-Origin": "*" }),
  });
  res.end(body);
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const origin = `https://127.0.0.1:${server.address().port}`;
const expectedUrls = [...fixture.keys()].map(p => origin + p);

const profileDir = mkdtempSync(join(work, "profile-"));
let chrome, ws;
try {
  chrome = spawn(chromePath, [
    "--headless=new", "--disable-gpu", "--disable-background-networking",
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--ignore-certificate-errors", // throwaway loopback fixture cert only
    "--no-first-run", "--no-default-browser-check",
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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Network.enable");
  const evaluate = async expression => {
    const result = await page("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description || "evaluation failed");
    return result.result.value;
  };

  async function runScenario(label, { omit = false } = {}) {
    omitAcao = omit;
    const ledger = createBrowserObservationLedger({
      runId: `fixture-${label}`, planKey: "fixture-plan",
      generation: "fixture-generation", origin, expectedUrls,
    });
    const requestEvents = new Map();
    const onMessage = message => {
      if (message.sessionId !== sessionId) return;
      if (message.method === "Network.requestWillBeSent")
        requestEvents.set(message.params.requestId, message);
      else if (message.method === "Network.requestWillBeSentExtraInfo") {
        const obs = cdpRequestObservation(
          requestEvents.get(message.params.requestId), message);
        if (obs && expectedUrls.includes(obs.url)) ledger.observeRequest(obs);
      } else if (message.method === "Network.responseReceivedExtraInfo") {
        if (requestEvents.has(message.params.requestId))
          applyCdpNetworkEvent(ledger, message);
      }
    };
    listeners.push(onMessage);
    try {
      await page("Page.navigate", { url: origin + "/" });
      await new Promise(done => setTimeout(done, 300));
      const pageResult = await evaluate(`(async () => {
        const urls = ${JSON.stringify(expectedUrls)};
        const bodies = [];
        for (const url of urls) {
          const res = await fetch(url, { mode: "cors", credentials: "omit",
            referrerPolicy: "origin", redirect: "error" });
          if (!res.ok || res.type !== "cors") throw new Error("fetch not cors-ok");
          bodies.push([...new Uint8Array(await res.arrayBuffer())]);
        }
        // Native IndexedDB: single transaction save, independent read-back.
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open("skj-runner-fixture", 1);
          open.onupgradeneeded = () => open.result.createObjectStore("resources");
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction("resources", "readwrite");
          bodies.forEach((b, i) => tx.objectStore("resources").put(b, i));
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
        db.close();
        const db2 = await new Promise((resolve, reject) => {
          const open = indexedDB.open("skj-runner-fixture", 1);
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        const read = await new Promise((resolve, reject) => {
          const tx = db2.transaction("resources", "readonly");
          const get = tx.objectStore("resources").getAll();
          get.onsuccess = () => resolve(get.result);
          get.onerror = () => reject(get.error);
        });
        db2.close();
        return { bodies, read };
      })()`);
      assert.deepEqual(pageResult.read, pageResult.bodies, "IDB read-back mismatch");
      return ledger.finalize();
    } finally {
      listeners.splice(listeners.indexOf(onMessage), 1);
      omitAcao = false;
    }
  }

  const ok = await runScenario("normal");
  assert.equal(ok.ok, true, `normal scenario failed: ${JSON.stringify(ok)}`);
  console.log(`normal: ${ok.observedResponses}/${ok.expectedCount} raw CORS wildcard + origin Referer observed, native IDB save/read-back matched`);

  let negativeFailed = false;
  try {
    const bad = await runScenario("omit-acao", { omit: true });
    negativeFailed = bad.ok === false;
  } catch { negativeFailed = true; } // browser CORS itself rejects
  assert.equal(negativeFailed, true, "missing raw ACAO must not pass");
  console.log("negative control: missing Access-Control-Allow-Origin did not pass");
  console.log("offline-map browser runner fixture passed (no provider contacted).");
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  if (chrome?.pid && chrome.exitCode === null) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
    await new Promise(done => { chrome.once("exit", done); setTimeout(done, 5000); });
  }
  server.closeAllConnections?.();
  await new Promise(done => server.close(done));
  rmSync(work, { recursive: true, force: true });
}
