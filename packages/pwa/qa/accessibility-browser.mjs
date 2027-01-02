#!/usr/bin/env node
/**
 * Q-07 accessibility real-browser representative path (#447).
 *
 * Serves the shelters-only (published profile) build on loopback and
 * drives it in a real Chrome with a throwaway profile: 320 CSS px
 * layout, keyboard-only Tab/Enter/Space operation of the main search
 * path, focus visibility and order, live-region error/result text,
 * generated result DOM, the browser accessibility tree, and 200%
 * text resize. The basemap auto-display is switched off by keyboard
 * before searching, non-loopback requests are blocked and counted,
 * and no real position or tile is fetched.
 *
 * This is optional QA: it is not part of `npm test`, adds no
 * dependency, and does not replace a real screen reader (VoiceOver
 * etc.), iOS Simulator, or iPhone real-device acceptance. The AX
 * tree checks are recorded separately from screen-reader operation.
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
// checkbox label layout (#447), not the full-width control layout.
assert.ok(
  readFileSync(join(distDir, "index.html"), "utf8")
    .includes('<label class="checkbox" for="basemap-auto">'),
  "dist is stale; rebuild: node packages/pwa/scripts/build.mjs --shelters-only");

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
    const relative = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname)
      .replace(/^\/+/, "") || "index.html";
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
const profileDir = mkdtempSync(join(tmpdir(), "skj-q07-a11y-"));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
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
  const networkRequests = [];
  const blockedRequests = [];
  const workerSessions = new Set();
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
      networkRequests.push(message.params.request.url);
    }
    if (message.method === "Fetch.requestPaused") {
      const { requestId, request } = message.params;
      const allowed = request.url.startsWith(origin + "/") || request.url === origin ||
        request.url.startsWith("data:") || request.url.startsWith("blob:");
      if (!allowed) blockedRequests.push(request.url);
      void send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
        allowed ? { requestId } : { requestId, errorReason: "BlockedByClient" },
        message.sessionId).catch(() => { /* page may be closing */ });
    }
    if (message.method === "Target.attachedToTarget" &&
        message.params.targetInfo.type === "service_worker") {
      const id = message.params.sessionId;
      workerSessions.add(id);
      void (async () => {
        try { await send("Network.enable", {}, id); } catch { /* recorded via requests */ }
        try { await send("Runtime.runIfWaitingForDebugger", {}, id); } catch { /* ditto */ }
      })();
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
  await page("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await page("Emulation.setDeviceMetricsOverride",
    { width: 320, height: 800, deviceScaleFactor: 1, mobile: false });

  const evaluate = async (expression) => {
    const result = await page("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true });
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
    await sleep(120);
  };
  const tab = () => pressKey("Tab", "Tab", 9);
  const enter = () => pressKey("Enter", "Enter", 13);
  const space = () => pressKey(" ", "Space", 32);
  const activeId = () => evaluate("document.activeElement?.id ?? ''");
  const noHorizontalOverflow = () => evaluate(`(() => {
    const bad = [...document.querySelectorAll('*')]
      .filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5)
      .slice(0, 5).map((e) => e.tagName + '#' + e.id);
    return { innerWidth, scrollWidth: document.documentElement.scrollWidth, bad };
  })()`);

  await page("Page.navigate", { url: origin + "/" });
  await waitFor("document.querySelectorAll('#prefecture option').length > 40",
    "prefecture options");
  await waitFor("document.querySelector('#net-status').textContent.length > 0",
    "net status");

  // 320 CSS px: no horizontal overflow, and the basemap-auto checkbox
  // is a checkbox-sized box beside its label, not a full-width strip.
  const layout = await noHorizontalOverflow();
  assert.equal(layout.innerWidth, 320);
  assert.deepEqual(layout.bad, [], `horizontal overflow at 320px: ${layout.bad}`);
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

  // Keyboard walk from <main>: main-path controls in DOM order, each
  // with a visible focus outline; switch basemap auto-display OFF by
  // Space when reached so searching fetches no tiles.
  const walked = [];
  for (let i = 0; i < 40 && !walked.includes("browse"); i += 1) {
    await tab();
    const focus = await evaluate(`(() => {
      const e = document.activeElement; const cs = getComputedStyle(e);
      return { id: e.id, tag: e.tagName,
        outline: cs.outlineStyle, outlineWidth: parseFloat(cs.outlineWidth) };
    })()`);
    assert.equal(focus.outline, "solid",
      `no visible focus outline on ${focus.tag}#${focus.id}`);
    assert.ok(focus.outlineWidth >= 2, `thin focus outline on #${focus.id}`);
    if (focus.id) walked.push(focus.id);
    if (focus.id === "basemap-auto") {
      await space();
      assert.equal(await evaluate("document.querySelector('#basemap-auto').checked"),
        false, "basemap auto-display did not switch off");
    }
  }
  const order = ["basemap-auto", "geolocate", "prefecture", "load-data",
    "disaster-type", "limit", "search", "browse-query", "browse"];
  const positions = order.map((id) => walked.indexOf(id));
  assert.ok(positions.every((pos) => pos >= 0),
    `main-path controls not all reached by Tab: ${walked.join(",")}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions,
    `Tab order differs from DOM order: ${walked.join(",")}`);

  // Geolocation refusal path announces guidance in a live region.
  await evaluate("document.querySelector('#geolocate').focus()");
  await enter();
  await waitFor("document.querySelector('#geo-status').textContent.length > 0",
    "geolocation status");
  const geo = await evaluate(`(() => { const e = document.querySelector('#geo-status');
    return { role: e.getAttribute('role'), text: e.textContent }; })()`);
  assert.equal(geo.role, "status");
  assert.match(geo.text, /市区町村・施設名で一覧を見る|都道府県を確認/);

  // Search without coordinates/prefecture: error text, not silence.
  await evaluate("document.querySelector('#search').focus()");
  await enter();
  await waitFor("document.querySelector('#search-status').textContent.length > 0",
    "search error status");
  assert.match(await evaluate("document.querySelector('#search-status').textContent"),
    /緯度・経度|都道府県/);

  // Browse path (no coordinates): prefecture choice is setup, the
  // query and activation are keyboard; results and summary appear.
  await evaluate(`(() => { const s = document.querySelector('#prefecture');
    s.value = '14'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await evaluate("document.querySelector('#browse-query').focus()");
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
  // Continuation moves focus to the first appended result.
  await evaluate("document.querySelector('#browse-more').focus()");
  await enter();
  await waitFor(`document.querySelectorAll('#results > li').length > ${browse.count}`,
    "browse continuation");
  assert.equal(await evaluate(
    "document.activeElement.parentElement?.id === 'results'"), true,
    "focus did not move to appended results");

  // Manual-coordinate search: details/summary and lat/lon by keyboard,
  // results plus schematic map with a text alternative.
  await evaluate("document.querySelector('.search-details summary').focus()");
  await enter();
  assert.equal(await evaluate("document.querySelector('.search-details').open"), true);
  await tab();
  assert.equal(await activeId(), "lat");
  await page("Input.insertText", { text: "35.4657" });
  await tab();
  assert.equal(await activeId(), "lon");
  await page("Input.insertText", { text: "139.6223" });
  await evaluate("document.querySelector('#search').focus()");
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

  // Offline preparation: saved-prefectures disclosure by keyboard.
  await evaluate("document.querySelector('#saved-prefectures summary').focus()");
  await enter();
  await waitFor("document.querySelectorAll('#saved-prefectures-list li').length === 47",
    "saved prefectures list");
  assert.match(await evaluate(
    "document.querySelector('#saved-prefectures-status').textContent"), /保存済み/);
  await evaluate("document.querySelector('#load-data').focus()");
  await enter();
  await waitFor("/読み込み、端末に保存しました/.test(" +
    "document.querySelector('#data-status').textContent)", "load-data status");
  // Force-refresh disables its own button while running; focus must
  // not be dropped to <body> when it re-enables (#447).
  await evaluate("document.querySelector('#refresh-data').focus()");
  await enter();
  await waitFor(`!document.querySelector('#refresh-data').disabled &&
    document.querySelector('#refresh-status').textContent.length > 0 &&
    !document.querySelector('#refresh-status').textContent.includes('更新しています')`,
    "refresh completion");
  assert.equal(await activeId(), "refresh-data",
    "focus was lost after force-refresh re-enabled its button");

  // Browser accessibility tree: interactive nodes carry names, live
  // regions exist. (Not a screen-reader pass; see header.)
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

  // 200% text resize proxy: doubled root font at 320 CSS px must not
  // force horizontal scrolling of the main path.
  await evaluate("document.documentElement.style.fontSize = '32px'");
  await sleep(300);
  const zoomed = await noHorizontalOverflow();
  assert.deepEqual(zoomed.bad, [],
    `horizontal overflow at 200% text size: ${zoomed.bad}`);
  await evaluate("document.documentElement.style.fontSize = ''");

  // Nothing left the loopback origin, and nothing had to be blocked.
  assert.deepEqual(blockedRequests, [],
    `non-loopback requests attempted: ${blockedRequests.join(", ")}`);
  const external = networkRequests.filter((url) => !url.startsWith(origin + "/"));
  assert.deepEqual(external, [], `external requests: ${external.join(", ")}`);

  console.log("accessibility-browser: PASS " +
    `(tab walk ${walked.length} controls, browse ${browse.count}+ results, ` +
    `${interactive.length} named AX interactive nodes, external requests 0)`);
  console.log("note: real screen reader (VoiceOver etc.) not exercised; " +
    "AX-tree and keyboard checks only.");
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
  if (chrome?.exitCode !== null || chrome?.signalCode !== null || !chrome) {
    rmSync(profileDir, { recursive: true, force: true });
  } else {
    console.error(`Chrome did not stop; profile preserved at ${profileDir}`);
  }
}
if (interrupted) process.exitCode = 130;
