#!/usr/bin/env node
/**
 * Q-07 accessibility real-browser representative path (#447).
 *
 * Serves the shelters-only (published profile) build on loopback and
 * drives it in a real Chrome with a throwaway profile: 320 CSS px
 * layout, keyboard-only Tab/Shift+Tab/Enter/Space/arrow-key operation
 * of the main search path, focus visibility and order, live-region
 * error/result text, generated result DOM, the browser accessibility
 * tree, computed-style contrast, and 200% text resize. The basemap
 * auto-display is switched off by keyboard before searching.
 *
 * Isolation is established before any test step: Fetch blocking is
 * enabled and confirmed on the page session before navigation and on
 * every Service Worker session before that worker is resumed; a
 * synthetic control then proves page- and worker-originated requests
 * to a non-allowed loopback origin are rejected before reaching it.
 * Setup failure stops the run (SKJ_QA_FORCE_ISOLATION_FAIL=1 forces
 * the worker setup to fail, as a negative control). Geolocation is
 * explicitly denied for the target origin via Browser.setPermission;
 * no real position or tile is fetched.
 *
 * This is optional QA: it is not part of `npm test`, adds no
 * dependency, and does not replace a real screen reader (VoiceOver
 * etc.), iOS Simulator, or iPhone real-device acceptance. Unverified
 * items are printed as HOLD lines, never as passes.
 *
 * Usage:
 *   node packages/pwa/scripts/build.mjs --shelters-only
 *   node packages/pwa/qa/accessibility-browser.mjs [--chrome <path>] [--dist <dir>]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const qaDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(qaDir, "..");
const args = process.argv.slice(2);
let chromePath = process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let distDir = join(packageDir, "dist-shelters-only");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--chrome" && args[i + 1]) chromePath = args[++i];
  else if (args[i] === "--dist" && args[i + 1]) distDir = resolve(args[++i]);
  else throw new Error(`unknown or incomplete argument: ${args[i]}`);
}
assert.ok(existsSync(join(distDir, "index.html")),
  "shelters-only build missing; run: node packages/pwa/scripts/build.mjs --shelters-only");
assert.ok(existsSync(chromePath), `Chrome executable not found: ${chromePath}`);
// Refuse a stale dist: the basemap-auto checkbox must use the shared
// checkbox label layout and app.js must carry the focus-restore
// helper (#447), or this runner would test an old build.
assert.ok(
  readFileSync(join(distDir, "index.html"), "utf8")
    .includes('<label class="checkbox" for="basemap-auto">'),
  "dist is stale; rebuild: node packages/pwa/scripts/build.mjs --shelters-only");
assert.ok(
  readFileSync(join(distDir, "app.js"), "utf8")
    .includes("disableButtonWithFocusRestore"),
  "dist app.js is stale; rebuild: node packages/pwa/scripts/build.mjs --shelters-only");

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// QA arms, consumed by the local server / Fetch handler below:
// delay the next /data/ response (slow force-refresh for focus
// scenarios) and fail /data/ requests (mock refresh failure).
let delayNextDataMs = 0;
let failDataRequests = false;
const server = createServer(async (req, res) => {
  try {
    const relative = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname)
      .replace(/^\/+/, "") || "index.html";
    if (delayNextDataMs > 0 && relative.startsWith("data/")) {
      const delay = delayNextDataMs;
      delayNextDataMs = 0;
      await sleep(delay);
    }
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
// Harmless non-allowed origin for the isolation control: a second
// loopback server whose hit count must stay zero.
let controlHits = 0;
const controlServer = createServer((req, res) => {
  controlHits += 1;
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("control");
});
await new Promise((done) => controlServer.listen(0, "127.0.0.1", done));
const controlOrigin = `http://127.0.0.1:${controlServer.address().port}`;
const profileDir = mkdtempSync(join(tmpdir(), "skj-q07-a11y-"));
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
  if (interrupted) throw new Error("accessibility browser QA interrupted");
};
try {
  chrome = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
    "--disable-background-networking",
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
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
  const networkRequests = []; // {url, sessionId}
  const blockedRequests = []; // {url, sessionId}
  const fetchHandlerErrors = [];
  const workerSessions = new Set();
  const workerSetups = new Map(); // sessionId -> Promise<void>
  const workerSetupErrors = [];
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    checkInterrupted();
    if (ws.readyState !== WebSocket.OPEN) throw new Error("DevTools is not open");
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`DevTools command timed out: ${method}`));
    }, 20000);
    pending.set(id, { resolve: done, reject, timer });
    try {
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Network.requestWillBeSent" && /^https?:/u.test(message.params.request.url)) {
      networkRequests.push({ url: message.params.request.url, sessionId: message.sessionId });
    }
    if (message.method === "Fetch.requestPaused") {
      const { requestId, request } = message.params;
      let allowed = request.url.startsWith("data:") || request.url.startsWith("blob:");
      if (!allowed) {
        try { allowed = new URL(request.url).origin === origin; } catch { allowed = false; }
      }
      const pathname = (() => {
        try { return new URL(request.url).pathname; } catch { return ""; }
      })();
      let reply;
      if (!allowed) {
        blockedRequests.push({ url: request.url, sessionId: message.sessionId });
        reply = send("Fetch.failRequest",
          { requestId, errorReason: "BlockedByClient" }, message.sessionId);
      } else if (failDataRequests && pathname.startsWith("/data/")) {
        // Local mock failure for the force-refresh failure path.
        reply = send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 500,
          responseHeaders: [{ name: "Content-Type", value: "text/plain" }],
          body: Buffer.from("qa mock data failure").toString("base64"),
        }, message.sessionId);
      } else {
        reply = send("Fetch.continueRequest", { requestId }, message.sessionId);
      }
      // A failed block could let a request proceed: never swallow it.
      void reply.catch((error) => fetchHandlerErrors.push(error.message));
    }
    if (message.method === "Target.attachedToTarget" &&
        message.params.targetInfo.type === "service_worker") {
      const id = message.params.sessionId;
      workerSessions.add(id);
      // Isolation gate per worker: enable observation AND blocking,
      // and only then resume the worker. Any failure is recorded,
      // the worker is left paused, and the main flow stops at the
      // gate instead of running tests without isolation.
      const setup = (async () => {
        await send("Network.enable", {}, id);
        await send("Runtime.enable", {}, id);
        await send("Fetch.enable", process.env.SKJ_QA_FORCE_ISOLATION_FAIL
          ? { patterns: [{ urlPattern: "*", requestStage: "BogusStage" }] }
          : { patterns: [{ urlPattern: "*" }] }, id);
        await send("Runtime.runIfWaitingForDebugger", {}, id);
      })();
      workerSetups.set(id, setup);
      void setup.catch((error) => workerSetupErrors.push(error.message));
    }
    if (message.method === "Target.detachedFromTarget") {
      workerSessions.delete(message.params.sessionId);
    }
    if (!message.id || !pending.has(message.id)) return;
    const { resolve: done, reject, timer } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
    else done(message.result);
  });
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
    filter: [{ type: "service_worker" }, { exclude: true }] });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Network.enable");
  await page("Accessibility.enable");
  // Page isolation confirmed before navigation; a failure here
  // throws and no test step runs.
  await page("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await page("Emulation.setDeviceMetricsOverride",
    { width: 320, height: 800, deviceScaleFactor: 1, mobile: false });
  // Explicit geolocation denial for the target origin, so the
  // refusal path is deterministic and no real position is fetched.
  await send("Browser.setPermission",
    { permission: { name: "geolocation" }, setting: "denied", origin });

  const evaluate = async (expression, onSessionId) => {
    const result = await send("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true }, onSessionId ?? sessionId);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text || "evaluation failed");
    }
    return result.result.value;
  };
  const waitFor = async (expression, label, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      checkInterrupted();
      if (await evaluate(expression)) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await sleep(200);
    }
  };
  const pressKey = async (key, code, vk, modifiers = 0) => {
    const text = key === "Enter" ? "\r" : key === " " ? " " : undefined;
    await page("Input.dispatchKeyEvent",
      { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers, text });
    await page("Input.dispatchKeyEvent",
      { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
    await sleep(key === "Enter" ? 150 : 45);
  };
  const tab = () => pressKey("Tab", "Tab", 9);
  const shiftTab = () => pressKey("Tab", "Tab", 9, 8);
  const enter = () => pressKey("Enter", "Enter", 13);
  const space = () => pressKey(" ", "Space", 32);
  const arrowDown = () => pressKey("ArrowDown", "ArrowDown", 40);
  const arrowUp = () => pressKey("ArrowUp", "ArrowUp", 38);
  const activeId = () => evaluate("document.activeElement?.id ?? ''");
  const focusInfo = () => evaluate(`(() => {
    const e = document.activeElement; const cs = getComputedStyle(e);
    const rect = e.getBoundingClientRect();
    return { id: e.id, tag: e.tagName,
      outline: cs.outlineStyle, outlineWidth: parseFloat(cs.outlineWidth),
      top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
  })()`);
  const assertFocusOutline = async (where) => {
    const focus = await focusInfo();
    assert.equal(focus.outline, "solid",
      `no visible focus outline at ${where}: ${focus.tag}#${focus.id}`);
    assert.ok(focus.outlineWidth >= 2,
      `thin focus outline at ${where}: #${focus.id}`);
    return focus;
  };
  // Real Tab / Shift+Tab travel only: every stop must show its
  // focus outline, and travel is bounded so a focus trap fails.
  const tabUntil = async (predicateExpr, label, { direction = 1, max = 160 } = {}) => {
    for (let i = 0; i <= max; i += 1) {
      if (await evaluate(predicateExpr)) return;
      await (direction > 0 ? tab() : shiftTab());
      const focus = await focusInfo();
      assert.notEqual(focus.tag, "BODY",
        `focus fell to <body> while travelling to ${label} ` +
        `(stop ${i}, direction ${direction})`);
      await assertFocusOutline(`travel to ${label}`);
    }
    throw new Error(`keyboard travel to ${label} exceeded ${max} stops (focus trap?)`);
  };
  const tabUntilId = (id, options) =>
    tabUntil(`document.activeElement?.id === ${JSON.stringify(id)}`, `#${id}`, options);
  const noHorizontalOverflow = () => evaluate(`(() => {
    const bad = [...document.querySelectorAll('*')]
      .filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5)
      .slice(0, 5).map((e) => e.tagName + '#' + e.id);
    return { innerWidth, clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth, bad };
  })()`);
  const assertNoOverflow = async (where) => {
    const layout = await noHorizontalOverflow();
    assert.deepEqual(layout.bad, [], `horizontal overflow ${where}: ${layout.bad}`);
    assert.ok(layout.scrollWidth <= layout.clientWidth,
      `scrollWidth ${layout.scrollWidth} > clientWidth ${layout.clientWidth} ${where}`);
    return layout;
  };

  // Bypass CSP for the bootstrap load only, so the isolation
  // control below proves the Fetch blocking layer itself (the page
  // CSP connect-src 'self' would otherwise reject the control
  // before Fetch sees it). CSP is restored and the page reloaded
  // before any test step; Fetch blocking stays on throughout.
  await page("Page.setBypassCSP", { enabled: true });
  await page("Page.navigate", { url: origin + "/" });
  await waitFor("document.querySelectorAll('#prefecture option').length > 40",
    "prefecture options");
  await waitFor("document.querySelector('#net-status').textContent.length > 0",
    "net status");
  // Isolation gate: at least one Service Worker must have completed
  // Network+Fetch setup and been resumed, with no setup or handler
  // errors, before any test step runs.
  {
    const deadline = Date.now() + 20000;
    while (workerSetups.size === 0) {
      checkInterrupted();
      if (Date.now() > deadline) throw new Error("no Service Worker attached for isolation gate");
      await sleep(100);
    }
    try {
      await Promise.all(workerSetups.values());
    } catch (error) {
      throw new Error(
        `isolation gate failed; test not started: ${error.message}`);
    }
    assert.deepEqual(workerSetupErrors, [], "service-worker isolation setup failed");
    assert.deepEqual(fetchHandlerErrors, [], "fetch blocking handler failed");
    await waitFor("navigator.serviceWorker.controller !== null", "service worker control");
    // Synthetic control: page- and worker-originated requests to a
    // non-allowed origin must be rejected before reaching it.
    const pageControl = await evaluate(
      `fetch(${JSON.stringify(controlOrigin + "/__qa_control_page")})` +
      `.then(() => "reached", () => "rejected")`);
    assert.equal(pageControl, "rejected", "page control request was not blocked");
    const workerSessionId = [...workerSessions][0];
    assert.ok(workerSessionId, "no live Service Worker session for control");
    const workerControl = await evaluate(
      `fetch(${JSON.stringify(controlOrigin + "/__qa_control_worker")})` +
      `.then(() => "reached", () => "rejected")`, workerSessionId);
    assert.equal(workerControl, "rejected", "worker control request was not blocked");
    assert.equal(controlHits, 0, "non-allowed control origin was reached");
    assert.ok(blockedRequests.some((r) =>
      r.url === controlOrigin + "/__qa_control_page" && r.sessionId === sessionId),
      "page control block not recorded on the page session: " + JSON.stringify(blockedRequests));
    assert.ok(blockedRequests.some((r) =>
      r.url === controlOrigin + "/__qa_control_worker" && r.sessionId === workerSessionId),
      "worker control block not recorded on the worker session: " + JSON.stringify(blockedRequests));
    assert.deepEqual(fetchHandlerErrors, [], "fetch blocking handler failed during control");
    // Restore CSP and reload so the test body runs under the real
    // policy; isolation (Fetch on page+worker) remains in force.
    await page("Page.setBypassCSP", { enabled: false });
    await page("Page.reload", { ignoreCache: false });
    await waitFor("document.querySelectorAll('#prefecture option').length > 40",
      "prefecture options after CSP restore");
    await waitFor("navigator.serviceWorker.controller !== null",
      "service worker control after CSP restore");
    await Promise.all(workerSetups.values());
    assert.deepEqual(workerSetupErrors, [], "service-worker isolation setup failed");
    // Bootstrap ledger is verified, not just discarded: the only
    // blocked requests are the two controls, and no non-control
    // request left the allowed origin during bootstrap either.
    assert.deepEqual(
      blockedRequests.map((r) => r.url).sort(),
      [controlOrigin + "/__qa_control_page",
        controlOrigin + "/__qa_control_worker"].sort(),
      "unexpected blocked requests during bootstrap");
    assert.deepEqual(
      networkRequests.filter((r) => {
        try {
          const url = new URL(r.url);
          return url.origin !== origin && url.origin !== controlOrigin;
        } catch { return true; }
      }), [], "external requests during bootstrap");
    // Ledgers now measure only the test body.
    networkRequests.length = 0;
    blockedRequests.length = 0;
    console.log("isolation gate: page+worker Fetch blocking confirmed; " +
      "synthetic non-allowed origin rejected on both paths, control hits 0");
  }
  assert.equal(
    await evaluate(`navigator.permissions.query({ name: "geolocation" }).then((s) => s.state)`),
    "denied", "geolocation permission is not explicitly denied for the origin");

  // 320 CSS px: no horizontal overflow, and the basemap-auto checkbox
  // is a checkbox-sized box beside its label, not a full-width strip.
  const layout = await assertNoOverflow("at 320px");
  assert.equal(layout.innerWidth, 320);
  const autoBox = await evaluate(`(() => {
    const input = document.querySelector('#basemap-auto');
    const rect = input.getBoundingClientRect();
    return { width: rect.width, height: rect.height, checked: input.checked,
      label: input.labels[0]?.textContent.trim() ?? '' };
  })()`);
  assert.ok(autoBox.width <= 32 && autoBox.height <= 32,
    `basemap-auto box is ${autoBox.width}x${autoBox.height}, expected checkbox size`);
  assert.match(autoBox.label, /背景地図を自動で表示/);

  // Skip link is first, visible on focus, and moves focus to <main>.
  await tab();
  const skip = await evaluate(`(() => {
    const e = document.activeElement; const rect = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    return { text: e.textContent.trim(), top: rect.top,
      outline: cs.outlineStyle, outlineWidth: cs.outlineWidth };
  })()`);
  assert.match(skip.text, /検索へスキップ/);
  assert.ok(skip.top >= 0, "skip link not visible on focus");
  assert.equal(skip.outline, "solid");
  await enter();
  assert.equal(await activeId(), "main", "skip link did not focus main");

  // Keyboard walk from <main> to the search button, operating each
  // main-path control on arrival: basemap auto-display OFF by Space,
  // geolocation refusal by Enter, search error by Enter. No direct
  // focus() or value setting anywhere in the main path.
  const walked = [];
  let geoChecked = false;
  for (let i = 0; i < 40 && !walked.includes("search"); i += 1) {
    await tab();
    const focus = await assertFocusOutline("main-path walk");
    if (focus.id) walked.push(focus.id);
    if (focus.id === "basemap-auto") {
      await space();
      assert.equal(await evaluate("document.querySelector('#basemap-auto').checked"),
        false, "basemap auto-display did not switch off");
    }
    if (focus.id === "geolocate") {
      await enter();
      await waitFor(
        "/位置情報の許可がありません/.test(document.querySelector('#geo-status').textContent)",
        "geolocation denial status");
      const geo = await evaluate(`(() => { const e = document.querySelector('#geo-status');
        return { role: e.getAttribute('role'), text: e.textContent,
          lat: document.querySelector('#lat').value,
          lon: document.querySelector('#lon').value }; })()`);
      assert.equal(geo.role, "status");
      // Denial-only wording: the success text must not satisfy this,
      // and coordinates stay empty with the alternative path named.
      assert.match(geo.text, /位置情報の許可がありません/);
      assert.doesNotMatch(geo.text, /現在地を入力しました/);
      assert.match(geo.text, /市区町村・施設名で一覧を見る/);
      assert.match(geo.text, /距離不明の一覧で、最寄り検索ではありません/);
      assert.equal(geo.lat, "", "denial left a latitude behind");
      assert.equal(geo.lon, "", "denial left a longitude behind");
      // Negative control: the denial pattern must not match the
      // known success wording (app.js onGeolocate success branch).
      assert.doesNotMatch(
        "現在地を入力しました。次に、検索する都道府県を確認してから" +
        "「近くの避難場所を検索」を押してください。",
        /位置情報の許可がありません/);
      geoChecked = true;
    }
    if (focus.id === "search") {
      await enter();
      await waitFor("document.querySelector('#search-status').textContent.length > 0",
        "search error status");
      assert.match(await evaluate("document.querySelector('#search-status').textContent"),
        /緯度・経度|都道府県/);
    }
  }
  assert.ok(geoChecked, "geolocation denial was not exercised on the walk");
  const order = ["basemap-auto", "geolocate", "prefecture", "load-data",
    "disaster-type", "limit", "search"];
  const positions = order.map((id) => walked.indexOf(id));
  assert.ok(positions.every((pos) => pos >= 0),
    `main-path controls not all reached by Tab: ${walked.join(",")}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions,
    `Tab order differs from DOM order: ${walked.join(",")}`);

  // Reverse travel: Shift+Tab back to the prefecture select and
  // choose Kanagawa (14) with real arrow keys.
  await tabUntilId("prefecture", { direction: -1 });
  for (let i = 0; i < 60 &&
      await evaluate("document.querySelector('#prefecture').value") !== "14"; i += 1) {
    await arrowDown();
  }
  assert.equal(await evaluate("document.querySelector('#prefecture').value"), "14",
    "arrow keys did not select Kanagawa");
  // Saved-prefectures disclosure by keyboard, then load data.
  await tabUntil(
    "document.activeElement === document.querySelector('#saved-prefectures summary')",
    "saved-prefectures summary");
  await enter();
  await waitFor("document.querySelectorAll('#saved-prefectures-list li').length === 47",
    "saved prefectures list");
  assert.match(await evaluate(
    "document.querySelector('#saved-prefectures-status').textContent"), /保存済み/);
  await tabUntilId("load-data");
  await enter();
  await waitFor("/読み込み、端末に保存しました/.test(" +
    "document.querySelector('#data-status').textContent)", "load-data status");

  // Force-refresh: success and explicit failure are distinguished,
  // and focus restore follows the started-focused / user-moved rules
  // against a locally delayed refresh (server-side /data/ delay).
  const refreshStatus = () =>
    evaluate("document.querySelector('#refresh-status').textContent");
  const waitRefreshRunning = () => waitFor(
    "document.querySelector('#refresh-data').disabled && " +
    "document.querySelector('#refresh-status').textContent.includes('更新しています')",
    "force-refresh running");
  const waitRefreshSuccess = async () => {
    await waitFor(
      "!document.querySelector('#refresh-data').disabled && " +
      "/の最新データに更新し、端末の保存も置き換えました/.test(" +
      "document.querySelector('#refresh-status').textContent)",
      "force-refresh success");
    assert.doesNotMatch(await refreshStatus(),
      /更新できませんでした|保存に失敗|保存できませんでした/);
  };
  await tabUntilId("refresh-data");
  // (1) Started focused, focus lost to <body> by disabling, restored.
  delayNextDataMs = 2500;
  await enter();
  await waitRefreshRunning();
  assert.equal(await evaluate("document.activeElement === document.body"), true,
    "disabling the focused refresh button did not drop focus to body");
  await waitRefreshSuccess();
  assert.equal(await activeId(), "refresh-data",
    "focus was not restored after force-refresh");
  // (2) User Tabs away during the refresh: focus is not stolen back.
  delayNextDataMs = 2500;
  await enter();
  await waitRefreshRunning();
  await tab();
  assert.equal(await evaluate("document.querySelector('#refresh-data').disabled"),
    true, "refresh finished before the user-moved control could run");
  const movedTo = await activeId();
  assert.notEqual(movedTo, "refresh-data");
  assert.notEqual(movedTo, "", "Tab during refresh landed nowhere");
  await waitRefreshSuccess();
  assert.equal(await activeId(), movedTo,
    "focus was stolen back from where the user moved");
  // (3) User presses elsewhere (focus returns to <body>): the
  // pointerdown guard must still prevent stealing it back.
  await tabUntilId("refresh-data", { direction: -1 });
  delayNextDataMs = 2500;
  await enter();
  await waitRefreshRunning();
  const heading = await evaluate(`(() => {
    const rect = document.querySelector('#search-heading').getBoundingClientRect();
    return { x: rect.left + 4, y: rect.top + 4 };
  })()`);
  await page("Input.dispatchMouseEvent",
    { type: "mousePressed", x: heading.x, y: heading.y, button: "left", clickCount: 1 });
  await page("Input.dispatchMouseEvent",
    { type: "mouseReleased", x: heading.x, y: heading.y, button: "left", clickCount: 1 });
  await sleep(150);
  assert.equal(await evaluate("document.querySelector('#refresh-data').disabled"),
    true, "refresh finished before the press-elsewhere control could run");
  assert.equal(await evaluate("document.activeElement === document.body"), true,
    "pressing elsewhere did not return focus to body");
  await waitRefreshSuccess();
  assert.equal(await evaluate("document.activeElement === document.body"), true,
    "focus was stolen back after the user pressed elsewhere");
  // (4) Started without button focus (setup-only click() exceptions,
  // not main-path operation): focus stays where it was, including
  // when it was on <body> — the pre-fix code stole it in that case.
  await tabUntilId("disaster-type");
  delayNextDataMs = 2500;
  await evaluate("document.querySelector('#refresh-data').click()");
  await waitRefreshRunning();
  await waitRefreshSuccess();
  assert.equal(await activeId(), "disaster-type",
    "refresh started from another element stole focus");
  delayNextDataMs = 2500;
  await evaluate("document.activeElement.blur(); " +
    "document.querySelector('#refresh-data').click()");
  await waitRefreshRunning();
  await waitRefreshSuccess();
  assert.equal(await evaluate("document.activeElement === document.body"), true,
    "refresh started from <body> stole focus to the button");
  // (5) Explicit failure via local mock, then recovery. Saved-data
  // status must be unchanged by the failed refresh.
  await tabUntilId("refresh-data", { direction: -1 });
  const dataStatusBefore = await evaluate(
    "document.querySelector('#data-status').textContent");
  failDataRequests = true;
  await enter();
  await waitFor(
    "!document.querySelector('#refresh-data').disabled && " +
    "/更新できませんでした/.test(document.querySelector('#refresh-status').textContent)",
    "force-refresh explicit failure");
  failDataRequests = false;
  assert.doesNotMatch(await refreshStatus(), /最新データに更新し/);
  assert.equal(await activeId(), "refresh-data",
    "focus was not restored after failed force-refresh");
  assert.equal(await evaluate("document.querySelector('#data-status').textContent"),
    dataStatusBefore, "failed refresh changed saved-data status");
  await enter();
  await waitRefreshSuccess();

  // Selection keys round-trip on the remaining selects.
  await tabUntilId("disaster-type");
  const disasterInitial = await evaluate(
    "document.querySelector('#disaster-type').value");
  await arrowDown();
  assert.notEqual(await evaluate("document.querySelector('#disaster-type').value"),
    disasterInitial, "ArrowDown did not change disaster-type");
  await arrowUp();
  assert.equal(await evaluate("document.querySelector('#disaster-type').value"),
    disasterInitial, "ArrowUp did not restore disaster-type");
  await tabUntilId("limit");
  const limitInitial = await evaluate("document.querySelector('#limit').value");
  await arrowDown();
  const limitChanged = await evaluate("document.querySelector('#limit').value");
  await arrowUp();
  assert.equal(await evaluate("document.querySelector('#limit').value"),
    limitInitial, "ArrowUp did not restore limit");
  assert.notEqual(limitChanged, limitInitial,
    "ArrowDown did not change limit");

  // Browse path (no coordinates; the post-denial alternative):
  // query typed, activation by Tab+Enter, results and summary.
  await tabUntilId("browse-query");
  await page("Input.insertText", { text: "港北区" });
  await tab();
  assert.equal(await activeId(), "browse");
  await enter();
  await waitFor("document.querySelectorAll('#results > li').length > 0", "browse results");
  const browse = await evaluate(`(() => ({
    summary: document.querySelector('#results-summary').textContent,
    count: document.querySelectorAll('#results > li').length,
    moreHidden: document.querySelector('#browse-more').hidden,
    firstSummary: document.querySelector('#results summary')?.textContent ?? '',
  }))()`);
  assert.match(browse.summary, /港北区/);
  assert.match(browse.summary, /距離不明/);
  assert.equal(browse.moreHidden, false, "browse-more should be offered");
  assert.match(browse.firstSummary, /住所：/);
  // Continuation by keyboard travel through the results; focus must
  // land exactly on the first appended result (index = pre-count).
  await tabUntilId("browse-more", { max: 80 });
  await enter();
  await waitFor(`document.querySelectorAll('#results > li').length > ${browse.count}`,
    "browse continuation");
  assert.equal(await evaluate(
    `document.activeElement === document.querySelectorAll('#results > li')[${browse.count}]`),
    true, "focus did not move to the first appended result");
  // No focus trap around the appended results: Tab moves on and
  // Shift+Tab moves back into the results.
  await tab();
  await assertFocusOutline("after appended result");
  await shiftTab();
  assert.equal(await evaluate(
    "document.querySelector('#results').contains(document.activeElement)"), true,
    "Shift+Tab did not return into the results");

  // Manual-coordinate search: reverse travel to the details summary,
  // open by Enter, type coordinates, travel to search, Enter.
  await tabUntil(
    "document.activeElement === document.querySelector('.search-details summary')",
    "search-details summary", { direction: -1, max: 200 });
  await enter();
  assert.equal(await evaluate("document.querySelector('.search-details').open"), true);
  await tab();
  assert.equal(await activeId(), "lat");
  await page("Input.insertText", { text: "35.4657" });
  await tab();
  assert.equal(await activeId(), "lon");
  await page("Input.insertText", { text: "139.6223" });
  await tabUntilId("search");
  await enter();
  await waitFor(`!document.querySelector('#schematic-map').hidden &&
    document.querySelectorAll('#results > li').length > 0`, "search results + schematic");
  const search = await evaluate(`(() => ({
    summary: document.querySelector('#results-summary').textContent,
    svgLabel: document.querySelector('#schematic-map-svg svg')
      ?.getAttribute('aria-label') ?? '',
    firstText: document.querySelector('#results > li').textContent,
  }))()`);
  assert.match(search.summary, /神奈川県/);
  assert.match(search.svgLabel, /模式図/);
  assert.match(search.firstText, /備考|受入対象者/);

  // Browser accessibility tree: interactive nodes carry names, live
  // regions exist. (Not a screen-reader pass; see HOLD lines.)
  const { nodes } = await page("Accessibility.getFullAXTree");
  const interactive = nodes.filter((node) => !node.ignored &&
    ["button", "link", "textbox", "combobox", "checkbox", "DisclosureTriangle"]
      .includes(node.role?.value));
  assert.ok(interactive.length >= 15, "too few interactive AX nodes");
  for (const node of interactive) {
    assert.ok((node.name?.value ?? "").trim().length > 0,
      `unnamed ${node.role.value} in accessibility tree`);
  }
  assert.ok(nodes.some((node) => node.role?.value === "status"),
    "no status live region in accessibility tree");
  assert.ok(nodes.some((node) => node.role?.value === "checkbox" &&
    /背景地図を自動で表示/.test(node.name?.value ?? "")),
    "basemap-auto checkbox missing from accessibility tree");

  // Computed-style contrast measured in the real browser (light and
  // emulated dark). This is distinct from the static token test in
  // test/accessibility.test.mjs and from real-panel display, which
  // remains a HOLD below.
  const measureContrast = () => evaluate(`(() => {
    const parse = (color) => {
      const m = /rgba?\\(([^)]+)\\)/.exec(color);
      if (!m) return null;
      const parts = m[1].split(",").map((v) => parseFloat(v));
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    const luminance = ({ r, g, b }) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (fg, bg) => {
      const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      return (hi + 0.05) / (lo + 0.05);
    };
    const effectiveBg = (el) => {
      for (let node = el; node; node = node.parentElement) {
        const bg = parse(getComputedStyle(node).backgroundColor);
        if (bg && bg.a > 0) return bg;
      }
      // No authored background: the canvas color for the active
      // color scheme (dark canvas is not white).
      const probe = document.createElement("div");
      probe.style.backgroundColor = "Canvas";
      document.body.appendChild(probe);
      const canvas = parse(getComputedStyle(probe).backgroundColor);
      probe.remove();
      return canvas;
    };
    const check = (selector) => {
      const el = document.querySelector(selector);
      return ratio(parse(getComputedStyle(el).color), effectiveBg(el));
    };
    return {
      body: check("body"),
      primaryButton: check("#search"),
      status: check("#results-summary"),
    };
  })()`);
  for (const scheme of ["light", "dark"]) {
    await page("Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: scheme }] });
    await sleep(200);
    assert.equal(await evaluate(
      `matchMedia("(prefers-color-scheme: dark)").matches`),
      scheme === "dark", `color-scheme emulation did not apply (${scheme})`);
    const contrast = await measureContrast();
    for (const [name, value] of Object.entries(contrast)) {
      assert.ok(value >= 4.5,
        `computed contrast ${name} (${scheme}) is ${value.toFixed(2)}:1, below 4.5:1`);
    }
    console.log(`computed-style contrast (${scheme}): ` +
      Object.entries(contrast).map(([k, v]) => `${k} ${v.toFixed(2)}:1`).join(", "));
  }
  await page("Emulation.setEmulatedMedia", { features: [] });

  // 200% text resize proxy: doubled root font at 320 CSS px must not
  // force horizontal scrolling, and the main browse operation must
  // still work by keyboard in that state. (Browser zoom / OS text
  // scaling itself remains a HOLD.)
  await evaluate("document.documentElement.style.fontSize = '32px'");
  await sleep(300);
  await assertNoOverflow("at 200% text size");
  // Overflow detector negative control: an injected wide element
  // must be reported, then removed and clean again.
  await evaluate(`(() => {
    const div = document.createElement("div");
    div.id = "qa-overflow-control";
    div.style.width = "200%";
    div.style.height = "1px";
    document.body.appendChild(div);
  })()`);
  const overflowControl = await noHorizontalOverflow();
  assert.ok(overflowControl.bad.length > 0 ||
    overflowControl.scrollWidth > overflowControl.clientWidth,
    "overflow detector missed the injected wide element");
  await evaluate("document.querySelector('#qa-overflow-control').remove()");
  await assertNoOverflow("at 200% text size after control removal");
  await tabUntilId("browse-query");
  await tab();
  assert.equal(await activeId(), "browse");
  await shiftTab();
  assert.equal(await activeId(), "browse-query",
    "Shift+Tab did not return at 200% text size");
  await tab();
  assert.equal(await activeId(), "browse");
  // Setup only: clear prior results so the wait below proves this
  // Enter actually re-ran the browse at 200% text size.
  await evaluate("document.querySelector('#results').replaceChildren()");
  await enter();
  await waitFor("document.querySelectorAll('#results > li').length > 0",
    "browse results at 200% text size");
  const zoomFocus = await assertFocusOutline("browse at 200% text size");
  assert.ok(zoomFocus.top >= 0 && zoomFocus.bottom <= 800,
    "focused browse button is outside the viewport at 200% text size");
  await assertNoOverflow("after browse at 200% text size");
  await evaluate("document.documentElement.style.fontSize = ''");

  // Nothing left the allowed origin during the test body, nothing
  // had to be blocked, and every worker setup settled cleanly.
  await Promise.all(workerSetups.values());
  assert.deepEqual(workerSetupErrors, [], "service-worker isolation setup failed");
  assert.deepEqual(fetchHandlerErrors, [], "fetch blocking handler failed");
  assert.deepEqual(blockedRequests, [],
    `non-allowed requests attempted: ${blockedRequests.map((r) => r.url).join(", ")}`);
  const external = networkRequests.filter((r) => {
    try { return new URL(r.url).origin !== origin; } catch { return true; }
  });
  assert.deepEqual(external, [],
    `external requests: ${external.map((r) => r.url).join(", ")}`);
  assert.equal(controlHits, 0, "non-allowed control origin was reached");

  console.log("accessibility-browser: PASS (implemented checks only; " +
    `tab walk ${walked.length} controls, browse ${browse.count}+ results, ` +
    `${interactive.length} named AX interactive nodes, external requests 0)`);
  const holds = [
    "real screen reader (VoiceOver/NVDA etc.) reading order and live-region announcement",
    "iOS Safari / Web Clip and physical iPhone acceptance",
    "forced-colors real rendering",
    "browser 200% zoom / OS text scaling (root-font proxy only)",
    "real-panel display contrast (computed-style measurement only; " +
      "static token test is separate)",
    "geocode (external CSIS) and hazard (removed in shelters-only) " +
      "real-browser paths; focus helper covered there by shared code + static guard",
    "basemap panel keyboard operation (auto-display kept OFF here)",
    "IME composition input for Japanese query text (CDP text insertion only)",
  ];
  for (const hold of holds) console.log(`HOLD (not verified): ${hold}`);
} finally {
  for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  try { ws?.close(); } catch { /* already closed */ }
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { /* already stopped */ }
    const deadline = Date.now() + 5000;
    while (chrome.exitCode === null && chrome.signalCode === null && Date.now() < deadline) {
      await sleep(100);
    }
    if (chrome.exitCode === null && chrome.signalCode === null) {
      try { process.kill(-chrome.pid, "SIGKILL"); } catch { /* already stopped */ }
      await sleep(300);
    }
  }
  server.close();
  controlServer.close();
  if (chrome?.exitCode !== null || chrome?.signalCode !== null || !chrome) {
    rmSync(profileDir, { recursive: true, force: true });
  } else {
    console.error(`Chrome did not stop; profile preserved at ${profileDir}`);
  }
}
if (interrupted) process.exitCode = 130;
