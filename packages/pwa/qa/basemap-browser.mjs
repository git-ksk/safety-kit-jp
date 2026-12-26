#!/usr/bin/env node
/**
 * Dev-basemap isolated-browser representative path.
 *
 * Serves the full (development) PWA build on loopback, launches Chrome
 * with a throwaway profile, and replaces tile fetch in the page with a
 * local 256x256 PNG mock, so no request ever leaves the machine. It
 * checks that nothing is fetched before the explicit button, Leaflet
 * really renders the fetched tiles and on-device pins, a failed tile
 * stays an explicit hole, closing clears the map, the map can be
 * opened and closed by keyboard alone, and an all-tiles failure is
 * reported as a failure (never as a shown map) with the list/diagram
 * fallback named. Optional QA:
 * not part of `npm test`, adds no dependency, and does not replace
 * iOS Simulator / iPhone acceptance or public-release approval.
 *
 * Usage:
 *   node packages/pwa/scripts/build.mjs
 *   node packages/pwa/qa/basemap-browser.mjs [--chrome <path>] [--dist <dir>]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const qaDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(qaDir, "..");
const args = process.argv.slice(2);
let chromePath = process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let distDir = join(packageDir, "dist");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--chrome" && args[i + 1]) chromePath = args[++i];
  else if (args[i] === "--dist" && args[i + 1]) distDir = resolve(args[++i]);
  else throw new Error(`unknown or incomplete argument: ${args[i]}`);
}
assert.ok(existsSync(join(distDir, "basemap-ui.js")),
  "full dev build missing; run: node packages/pwa/scripts/build.mjs");
assert.ok(existsSync(chromePath), `Chrome executable not found: ${chromePath}`);

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};
const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
    const file = resolve(distDir, relative);
    if (file !== distDir && !file.startsWith(distDir + sep)) throw new Error("outside dist");
    const body = readFileSync(file);
    res.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Length": body.length,
      "Content-Type": MIME[extname(file)] || "application/octet-stream",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404, { "Cache-Control": "no-store", "Content-Type": "text/plain" });
    res.end("not found");
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
const profileDir = mkdtempSync(join(qaDir, ".basemap-browser-"));
let chrome;
let ws;
let interrupted = false;
const signalHandlers = new Map();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  const stop = () => {
    interrupted = true;
    try { ws?.close(); } catch { /* already closed */ }
    if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
      try { process.kill(-chrome.pid, "SIGTERM"); } catch { /* already stopped */ }
    }
  };
  signalHandlers.set(signal, stop);
  process.once(signal, stop);
}
const checkInterrupted = () => {
  if (interrupted) throw new Error("basemap browser QA interrupted");
};
const networkUrls = [];
try {
  chrome = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
    "--disable-background-networking",
    "--no-proxy-server",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  const browserWsUrl = await new Promise((resolveUrl, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome DevTools endpoint timeout: ${stderr}`)), 15000);
    chrome.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (match) { clearTimeout(timer); resolveUrl(match[1]); }
    });
    chrome.once("error", (error) => { clearTimeout(timer); reject(error); });
    chrome.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited before DevTools was ready (${code}): ${stderr}`));
    });
  });
  ws = new WebSocket(browserWsUrl);
  await new Promise((resolveOpen, reject) => {
    const timer = setTimeout(() => reject(new Error("DevTools open timeout")), 10000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolveOpen(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("DevTools open failed")); }, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const rejectPending = () => {
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer);
      reject(new Error("DevTools disconnected"));
    }
    pending.clear();
  };
  ws.addEventListener("close", rejectPending);
  ws.addEventListener("error", rejectPending);
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Network.requestWillBeSent") {
      networkUrls.push(message.params.request.url);
    }
    if (!message.id || !pending.has(message.id)) return;
    const { resolve: done, reject, timer } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
    else done(message.result);
  });
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    checkInterrupted();
    if (ws.readyState !== WebSocket.OPEN) throw new Error("DevTools is not open");
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`DevTools command timed out: ${method}`));
    }, 12000);
    pending.set(id, { resolve: done, reject, timer });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Network.enable");
  // Local tile mock, installed before any page script runs: tile URLs
  // never reach the network, starts/concurrency are counted, and one
  // chosen tile can be made to fail for the missing-hole check.
  await page("Page.addScriptToEvaluateOnNewDocument", { source: `
    (() => {
      const realFetch = window.fetch.bind(window);
      const state = { starts: 0, concurrent: 0, maxConcurrent: 0, urls: [], failNext: 0 };
      window.__qaTiles = state;
      let png = null;
      const makePng = () => {
        if (!png) {
          const canvas = document.createElement("canvas");
          canvas.width = 256; canvas.height = 256;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#cfe3cf"; ctx.fillRect(0, 0, 256, 256);
          ctx.strokeStyle = "#7a9a7a"; ctx.strokeRect(0, 0, 256, 256);
          png = new Promise((done) => canvas.toBlob(done, "image/png"));
        }
        return png;
      };
      window.fetch = async (input, init) => {
        const url = String(input?.url ?? input);
        if (!url.includes("cyberjapandata.gsi.go.jp")) return realFetch(input, init);
        state.starts += 1;
        state.urls.push(url);
        state.concurrent += 1;
        state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
        try {
          await new Promise((done) => setTimeout(done, 30));
          if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
          if (state.failNext > 0) {
            state.failNext -= 1;
            return new Response("missing", { status: 404,
              headers: { "content-type": "text/plain" } });
          }
          return new Response(await makePng(), { status: 200,
            headers: { "content-type": "image/png" } });
        } finally {
          state.concurrent -= 1;
        }
      };
    })();
  ` });
  const evaluate = async (expression) => {
    const result = await page("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text || "evaluation failed");
    }
    return result.result.value;
  };
  const waitFor = async (label, expression, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      checkInterrupted();
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (error) { last = error.message; }
      await new Promise((done) => setTimeout(done, 200));
    }
    let dump = "";
    try {
      dump = JSON.stringify(await evaluate(`({
        starts: window.__qaTiles?.starts,
        status: document.getElementById("basemap-status")?.textContent,
        pinsStatus: document.getElementById("basemap-pins-status")?.textContent,
        viewHidden: document.getElementById("basemap-view")?.hidden,
        leaflet: !!document.querySelector(".leaflet-container"),
        overlays: document.querySelectorAll("img.leaflet-image-layer").length,
        pins: document.querySelectorAll(".basemap-pin-leaflet").length,
        gridPins: document.querySelectorAll(".basemap-pin").length,
        hasL: typeof window.L,
        onLine: navigator.onLine,
      })`));
    } catch (error) { dump = error.message; }
    throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)} dump=${dump}`);
  };
  const snapshot = () => evaluate(`(() => {
    const view = document.getElementById("basemap-view");
    return {
      starts: window.__qaTiles.starts,
      maxConcurrent: window.__qaTiles.maxConcurrent,
      urls: [...window.__qaTiles.urls],
      leaflet: view.classList.contains("leaflet-container"),
      overlays: view.querySelectorAll("img.leaflet-image-layer").length,
      overlayLoaded: [...view.querySelectorAll("img.leaflet-image-layer")]
        .filter((img) => img.complete && img.naturalWidth > 0).length,
      pins: [...view.querySelectorAll(".basemap-pin-leaflet")].map((el) => el.textContent),
      missing: [...view.querySelectorAll(".basemap-missing-label")]
        .map((el) => el.textContent),
      viewHidden: view.hidden,
      status: document.getElementById("basemap-status").textContent,
      pinsStatus: document.getElementById("basemap-pins-status").textContent,
      attribution: document.querySelector("#basemap-panel a")?.href || "",
    };
  })()`);

  await page("Page.navigate", { url: `${origin}/` });
  await waitFor("basemap module ready",
    `document.readyState === "complete" && !document.getElementById("basemap-show").disabled`);
  let state = await snapshot();
  assert.equal(state.starts, 0, "no tile fetch before the explicit button");
  console.log("1. no tile fetch before the explicit display button");

  // Public coordinates (Tokyo Station area) plus two on-device pins.
  await evaluate(`(() => {
    document.getElementById("lat").value = "35.6812";
    document.getElementById("lon").value = "139.7671";
    window.dispatchEvent(new CustomEvent("basemap-results-changed", { detail: { groups: [
      { name: "QA施設A", members: [{ name: "QA施設A", lat: 35.6812, lon: 139.7671 }] },
      { name: "QA施設B", members: [{ name: "QA施設B", lat: 35.6822, lon: 139.7681 }] },
    ] } }));
    document.getElementById("basemap-show").click();
  })()`);
  await waitFor("Leaflet tiles and pins rendered", `(() => {
    const view = document.getElementById("basemap-view");
    return view.classList.contains("leaflet-container") &&
      view.querySelectorAll("img.leaflet-image-layer").length > 0 &&
      view.querySelectorAll(".basemap-pin-leaflet").length === 2 &&
      document.getElementById("basemap-status").textContent.includes("表示しています");
  })()`);
  state = await snapshot();
  assert.ok(state.starts > 0 && state.starts <= 12, `tile starts within cap: ${state.starts}`);
  assert.equal(state.overlays, state.starts, "every fetched tile is a Leaflet overlay");
  assert.equal(state.overlayLoaded, state.overlays, "overlay images actually decoded");
  assert.ok(state.maxConcurrent <= 2, `concurrency cap: ${state.maxConcurrent}`);
  assert.deepEqual(state.pins, ["1", "2"]);
  assert.match(state.attribution, /maps\.gsi\.go\.jp\/development\/ichiran\.html/);
  console.log(`2. Leaflet rendered ${state.overlays} mock tiles and 2 pins ` +
    `(starts=${state.starts}, maxConcurrent=${state.maxConcurrent})`);

  // Pan after the 2s view interval with one tile failing: the hole
  // must stay explicit and no extra starts beyond one bounded view.
  const startsBeforePan = state.starts;
  await new Promise((done) => setTimeout(done, 2100));
  await evaluate(`(() => {
    window.__qaTiles.failNext = 1;
    document.querySelector('[data-basemap-action="pan-east"]').click();
  })()`);
  await waitFor("missing tile hole after pan", `(() => {
    const view = document.getElementById("basemap-view");
    return view.querySelectorAll(".basemap-missing-label").length === 1 &&
      document.getElementById("basemap-status").textContent.includes("一部を取得できませんでした");
  })()`);
  state = await snapshot();
  assert.ok(state.starts - startsBeforePan <= 12,
    `pan starts within cap: ${state.starts - startsBeforePan}`);
  assert.equal(state.overlays, (state.starts - startsBeforePan) - 1,
    "failed tile is a hole, not a fabricated overlay");
  console.log("3. pan with one failed tile: explicit hole, bounded starts");

  await evaluate(`document.getElementById("basemap-close").click()`);
  state = await snapshot();
  assert.equal(state.viewHidden, true);
  assert.equal(state.leaflet, false, "closing tears the Leaflet map down");
  assert.equal(state.pins.length, 0);
  console.log("4. close clears the map");

  // Keyboard alone: real Tab presses must reach the native show/close
  // buttons (with the pre-send disclosure described), and Enter must
  // open and close the map. The results list stays in the document as
  // the text alternative throughout.
  const pressKey = async (key, code, windowsVirtualKeyCode) => {
    const text = key === "Enter" ? "\r" : undefined;
    for (const type of ["keyDown", "keyUp"]) {
      await page("Input.dispatchKeyEvent",
        { type, key, code, windowsVirtualKeyCode, ...(text ? { text, unmodifiedText: text } : {}) });
    }
  };
  const tabUntil = async (id) => {
    for (let i = 0; i < 200; i += 1) {
      const active = await evaluate(`document.activeElement?.id || ""`);
      if (active === id) return;
      await pressKey("Tab", "Tab", 9);
    }
    throw new Error(`Tab never reached #${id}`);
  };
  const described = await evaluate(`({
    describedBy: document.getElementById("basemap-show").getAttribute("aria-describedby"),
    statusRole: document.getElementById("basemap-status").getAttribute("role"),
    listPresent: !!document.getElementById("results"),
  })`);
  assert.equal(described.describedBy, "basemap-disclosure");
  assert.equal(described.statusRole, "status");
  assert.equal(described.listPresent, true, "results list remains as text alternative");
  // Closing focuses the show button; blur first so Tab really walks
  // the page instead of finding it already focused.
  await evaluate(`document.activeElement?.blur()`);
  await tabUntil("basemap-show");
  assert.equal(await evaluate(`document.activeElement?.id`), "basemap-show");
  await new Promise((done) => setTimeout(done, 2100));
  const startsBeforeKeyboard = (await snapshot()).starts;
  await pressKey("Enter", "Enter", 13);
  // The tile that failed during the pan keeps its failure history, so
  // reopening may legitimately report a partial map instead of a full
  // one; either status proves Enter opened it.
  await waitFor("keyboard-opened Leaflet map", `(() => {
    const view = document.getElementById("basemap-view");
    const status = document.getElementById("basemap-status").textContent;
    return !view.hidden && view.classList.contains("leaflet-container") &&
      view.querySelectorAll("img.leaflet-image-layer").length > 0 &&
      (status.includes("表示しています") ||
        status.includes("一部を取得できませんでした"));
  })()`);
  state = await snapshot();
  assert.ok(state.starts > startsBeforeKeyboard, "Enter on show fetched tiles");
  await tabUntil("basemap-close");
  await pressKey("Enter", "Enter", 13);
  state = await snapshot();
  assert.equal(state.viewHidden, true, "Enter on close hides the map");
  assert.equal(state.leaflet, false);
  console.log("5. keyboard-only Tab/Enter opens and closes; list alternative present");

  // Every tile fails (communication cut): the status must report the
  // failure and name the list/diagram fallback, never claim the map
  // is shown, and no overlay may be fabricated for missing tiles.
  await new Promise((done) => setTimeout(done, 2100));
  const startsBeforeFailure = state.starts;
  await evaluate(`(() => {
    window.__qaTiles.failNext = 99;
    document.getElementById("basemap-show").click();
  })()`);
  await waitFor("all-tiles failure status", `
    document.getElementById("basemap-status").textContent
      .includes("背景地図を取得できませんでした")`);
  state = await snapshot();
  assert.equal(state.overlays, 0, "no fabricated overlay when every tile fails");
  // A tile with retained failure history is shown missing without a
  // new start, so holes may exceed this view's starts by that count.
  assert.ok(state.missing.length >= state.starts - startsBeforeFailure &&
    state.missing.length > 0,
    "every failed tile stays an explicit hole");
  assert.ok(state.status.includes("一覧と模式図はそのまま使えます"),
    "failure status names the list/diagram fallback");
  assert.ok(!state.status.includes("表示しています"),
    "failure is never reported as a shown map");
  await evaluate(`(() => {
    window.__qaTiles.failNext = 0;
    document.getElementById("basemap-close").click();
  })()`);
  console.log("6. all-tiles failure: explicit holes, fallback named, no success claim");

  const external = networkUrls.filter((url) =>
    !url.startsWith(origin) && !url.startsWith("blob:") && !url.startsWith("data:"));
  assert.deepEqual(external, [], "no network request left loopback");
  console.log("7. zero non-loopback network requests");
  console.log("Dev basemap isolated-browser representative path passed.");
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  const chromeRunning = () => chrome?.pid && chrome.exitCode === null && chrome.signalCode === null;
  const waitForChromeExit = () => new Promise((done) => {
    const complete = () => { clearTimeout(timer); chrome.off("exit", complete); done(); };
    const timer = setTimeout(complete, 5000);
    chrome.once("exit", complete);
    if (!chromeRunning()) complete();
  });
  if (chromeRunning()) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
    await waitForChromeExit();
  }
  if (chromeRunning()) {
    try { process.kill(-chrome.pid, "SIGKILL"); } catch { chrome.kill("SIGKILL"); }
    await waitForChromeExit();
  }
  server.closeAllConnections?.();
  await new Promise((done) => server.close(done));
  for (const [signal, stop] of signalHandlers) process.off(signal, stop);
  if (chromeRunning()) throw new Error("Chrome did not stop; preserving its owned profile for inspection");
  rmSync(profileDir, { recursive: true, force: true });
}
