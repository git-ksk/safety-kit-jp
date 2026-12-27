#!/usr/bin/env node
/**
 * Dev-basemap isolated-browser representative path.
 *
 * Serves the full (development) PWA build on loopback, launches Chrome
 * with a throwaway profile, and replaces tile fetch in the page with a
 * local 256x256 PNG mock, so no request ever leaves the machine. It
 * checks that nothing is fetched before any search or button, that
 * a finished search auto-displays the basemap, Leaflet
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
 *   node packages/pwa/qa/basemap-browser.mjs [--chrome <path>] [--dist <dir>] [--layout-only]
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
let layoutOnly = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--chrome" && args[i + 1]) chromePath = args[++i];
  else if (args[i] === "--dist" && args[i + 1]) distDir = resolve(args[++i]);
  else if (args[i] === "--layout-only") layoutOnly = true;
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
      const state = { starts: 0, concurrent: 0, maxConcurrent: 0, urls: [], failNext: 0, delayMs: 30 };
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
          await new Promise((done) => setTimeout(done, state.delayMs));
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
      viewDisplay: getComputedStyle(view).display,
      viewHeight: view.getBoundingClientRect().height,
      layoutOverrides: ["display", "aspect-ratio", "max-width",
        "grid-template-columns", "grid-template-rows"].map((name) => view.style.getPropertyValue(name)),
      gridImages: [...view.querySelectorAll("img:not(.leaflet-image-layer)")]
        .filter((img) => img.complete && img.naturalWidth === 256).length,
      gridPins: view.querySelectorAll(".basemap-pin").length,
      gridMissing: view.querySelectorAll(".basemap-missing").length,
      status: document.getElementById("basemap-status").textContent,
      pinsStatus: document.getElementById("basemap-pins-status").textContent,
      attribution: document.querySelector("#basemap-panel a")?.href || "",
    };
  })()`);

  if (layoutOnly) {
    // Inspect actual loaded manifest text, not just the initial short HTML.
    const expected = JSON.parse(readFileSync(join(distDir, "data", "v2", "manifest.json"), "utf8")).source.attribution;
    assert.ok(expected.includes("https://"), "expected real attribution URL");
    await page("Page.navigate", { url: `${origin}/` });
    await waitFor("complete manifest attribution",
      `document.getElementById("attribution").textContent === ${JSON.stringify(expected)}`);
    for (const width of [320, 375, 402, 1024]) {
      await page("Emulation.setDeviceMetricsOverride",
        { width, height: 800, deviceScaleFactor: 1, mobile: width < 600 });
      await waitFor(`viewport ${width}`, `innerWidth === ${width}`);
      const layout = await evaluate(`(() => {
        const d=document.documentElement, b=document.body, a=document.getElementById("attribution");
        return { width:innerWidth, root:d.scrollWidth, body:b.scrollWidth,
          attributionClient:a.clientWidth, attributionScroll:a.scrollWidth,
          text:a.textContent, wrap:getComputedStyle(a).overflowWrap,
          starts:window.__qaTiles.starts };
      })()`);
      assert.equal(layout.text, expected, "no attribution truncation or mutation");
      assert.equal(layout.wrap, "anywhere", "long source URL can wrap");
      assert.ok(layout.root <= width+1 && layout.body <= width+1,
        `page horizontally overflows at ${width}: ${layout.root}/${layout.body}`);
      assert.ok(layout.attributionScroll <= layout.attributionClient+1,
        `attribution overflows at ${width}: ${layout.attributionScroll}/${layout.attributionClient}`);
      assert.equal(layout.starts, 0, "layout check starts no tiles");
      console.log(`layout ${width}: root=${layout.root} body=${layout.body} attribution=${layout.attributionScroll}/${layout.attributionClient}, text exact, tile starts=0`);
    }
  } else {
  await page("Page.navigate", { url: `${origin}/` });
  await waitFor("basemap module ready",
    `document.readyState === "complete" && !document.getElementById("basemap-show").disabled`);
  let state = await snapshot();
  assert.equal(state.starts, 0, "no tile fetch before any search or button");
  console.log("1. no tile fetch before any search or display button");

  // Public coordinates (Tokyo Station area) plus two on-device pins.
  await evaluate(`(() => {
    document.getElementById("lat").value = "35.6812";
    document.getElementById("lon").value = "139.7671";
    window.dispatchEvent(new CustomEvent("basemap-results-changed", { detail: { groups: [
      { name: "QA施設A", members: [{ name: "QA施設A", lat: 35.6812, lon: 139.7671 }] },
      { name: "QA施設B", members: [{ name: "QA施設B", lat: 35.6822, lon: 139.7681 }] },
    ] } }));
    // No button click: the finished search auto-displays the map.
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
  const assertCollapsed = (snapshot) => {
    assert.equal(snapshot.viewHidden, true, "close sets hidden");
    assert.equal(snapshot.viewDisplay, "none", "close removes renderer display");
    assert.equal(snapshot.viewHeight, 0, "close leaves no empty map layout");
    assert.deepEqual(snapshot.layoutOverrides, ["", "", "", "", ""], "close clears inline layout");
  };
  assertCollapsed(state);
  console.log("4. Leaflet close clears the map and its layout");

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


  const resetPage = async () => {
    await page("Page.navigate", { url: "about:blank" });
    await page("Page.navigate", { url: origin + "/" });
    await waitFor("fresh basemap module", 'document.readyState === "complete" && !document.getElementById("basemap-show").disabled');
    await evaluate(`(() => {
      document.getElementById("lat").value = "35.6812";
      document.getElementById("lon").value = "139.7671";
      // Opt out of auto display so the explicit-button flows below
      // start from a closed map (auto display is covered in step 2).
      document.getElementById("basemap-auto").checked = false;
      window.dispatchEvent(new CustomEvent("basemap-results-changed", { detail: { groups: [
        { name: "QA施設A", members: [{ name: "QA施設A", lat: 35.6812, lon: 139.7671 }] },
        { name: "QA施設B", members: [{ name: "QA施設B", lat: 35.6822, lon: 139.7681 }] },
      ] } }));
      const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
      window.__qaUrls = new Set();
      URL.createObjectURL = (blob) => { const u = create(blob); window.__qaUrls.add(u); return u; };
      URL.revokeObjectURL = (url) => { window.__qaUrls.delete(url); revoke(url); };
    })()`);
  };
  const clickShow = () => evaluate('document.getElementById("basemap-show").click()');
  const clickClose = () => evaluate('document.getElementById("basemap-close").click()');
  const waitPartial = () => waitFor("partial with one retry",
    'document.getElementById("basemap-status").textContent.includes("一部を取得できませんでした") && document.querySelectorAll("#basemap-retry button").length === 1');

  await resetPage();
  await evaluate('window.__qaTiles.failNext = 1');
  await clickShow();
  await waitPartial();
  const retryStarts = (await snapshot()).starts;
  // The next requested tile is valid and decoded by fetchTileBlob;
  // force just its Leaflet image placement to signal a real load error.
  await evaluate(`(() => {
    const native = L.imageOverlay;
    L.imageOverlay = function (...args) {
      L.imageOverlay = native;
      const layer = native(...args);
      const add = layer.addTo;
      layer.addTo = function (...params) {
        const result = add.apply(this, params);
        this.getElement().src = "blob:invalid-qa-placement";
        return result;
      };
      return layer;
    };
    document.querySelector("#basemap-retry button").click();
  })()`);
  await waitFor("retry placement recovers via grid without another fetch", `(() => {
    const v = document.getElementById("basemap-view");
    return !v.classList.contains("leaflet-container") &&
      document.getElementById("basemap-status").textContent.includes("表示しています") &&
      v.querySelectorAll(".basemap-pin").length === 2;
  })()`);
  state = await snapshot();
  assert.equal(state.starts, retryStarts + 1, "only the explicit retry makes an additional fetch");
  assert.equal(state.gridImages, retryStarts);
  assert.equal(state.gridMissing, 0);
  assert.equal(state.gridPins, 2);
  assert.ok(state.starts <= 64 && state.maxConcurrent <= 2);
  await clickClose();
  assertCollapsed(await snapshot());
  assert.equal(await evaluate("window.__qaUrls.size"), 0, "all grid and failed Leaflet URLs revoked");
  console.log("7. retry image error uses the fetched PNGs in grid fallback; one extra retry and no blank layout");

  await resetPage();
  await evaluate(`(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    // Keep the PNG fetch/bitmap validation real; both renderer img
    // elements receive a broken Blob URL on this disposable test page.
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...descriptor,
      set(value) {
        return descriptor.set.call(this, String(value).startsWith("blob:")
          ? "blob:invalid-qa-grid-and-leaflet" : value);
      },
    });
  })()`);
  await clickShow();
  await waitFor("both renderers fail closed",
    'document.getElementById("basemap-status").textContent.includes("背景地図を取得できませんでした")');
  state = await snapshot();
  assert.equal(state.leaflet, false);
  assert.equal(state.gridImages, 0);
  assert.equal(state.gridPins, 0);
  assert.equal(state.gridMissing, state.starts);
  assert.ok(state.starts > 0 && state.starts <= 12);
  assert.ok(!state.status.includes("表示しています"));
  await clickClose();
  assertCollapsed(await snapshot());
  assert.equal(await evaluate("window.__qaUrls.size"), 0);
  console.log("8. both renderer placements fail: explicit holes and no pins or success");

  await resetPage();
  await evaluate('(() => { const original=L.imageOverlay; L.imageOverlay=(...args)=>{ L.imageOverlay=original; throw new Error("QA renderer throw"); }; })()');
  await clickShow();
  await waitFor("Leaflet throw recovers via grid", 'document.getElementById("basemap-status").textContent.includes("表示しています") && document.querySelectorAll(".basemap-pin").length === 2');
  state = await snapshot();
  assert.equal(state.leaflet, false);
  assert.equal(state.gridImages, state.starts, "throw fallback reuses fetched blobs");
  assert.ok(state.starts > 0 && state.starts <= 12);
  await clickClose();
  assertCollapsed(await snapshot());
  assert.equal(await evaluate("window.__qaUrls.size"), 0);
  console.log("9. synchronous renderer throw reuses blobs without another fetch");

  await resetPage();
  await evaluate(`(() => {
    const methods = L.Map.prototype;
    window.__qaRefits = { size: 0, fit: 0, bounds: "" };
    const size = methods.invalidateSize, fit = methods.fitBounds;
    methods.invalidateSize = function (...args) {
      window.__qaRefits.size += 1;
      return size.apply(this, args);
    };
    methods.fitBounds = function (...args) {
      window.__qaRefits.fit += 1;
      window.__qaRefits.bounds = JSON.stringify(args[0]);
      return fit.apply(this, args);
    };
  })()`);
  await clickShow();
  await waitFor("Leaflet viewport and pins", 'document.getElementById("basemap-status").textContent.includes("表示しています") && document.querySelectorAll(".basemap-pin-leaflet").length === 2');
  const preResize = await evaluate("({...window.__qaRefits,starts:window.__qaTiles.starts,width:document.getElementById('basemap-view').clientWidth})");
  await page("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 1, mobile: false });
  await waitFor("local refit after resize", "window.__qaRefits.fit > " + preResize.fit +
    " && document.getElementById('basemap-view').clientWidth !== " + preResize.width);
  const postResize = await evaluate(`(() => {
    const v=document.getElementById("basemap-view").getBoundingClientRect();
    return { ...window.__qaRefits, starts:window.__qaTiles.starts,
      pinCenters:[...document.querySelectorAll(".basemap-pin-leaflet")].map((el) => {
        const r=el.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;
        return x>=v.left && x<=v.right && y>=v.top && y<=v.bottom;
      }) };
  })()`);
  assert.equal(postResize.starts, preResize.starts, "resize performs no fetch");
  assert.ok(postResize.size > preResize.size, "leaflet invalidated its local dimensions");
  assert.equal(postResize.bounds, preResize.bounds, "refit retains the same geographic rectangle");
  assert.deepEqual(postResize.pinCenters, [true, true], "both pins remain inside resized viewport");
  await clickClose();
  assertCollapsed(await snapshot());
  await page("Emulation.clearDeviceMetricsOverride");
  console.log("10. responsive refit keeps the same bounds and pins with zero additional fetches");

  await resetPage();
  await evaluate('window.__qaTiles.failNext = 1');
  await clickShow();
  await waitPartial();
  const beforeStaleRetry = (await snapshot()).starts;
  await evaluate('window.__qaTiles.delayMs = 170; document.querySelector("#basemap-retry button").click()');
  await waitFor("explicit retry has started", "window.__qaTiles.starts === " + (beforeStaleRetry + 1));
  await clickClose();
  await new Promise((done) => setTimeout(done, 300));
  state = await snapshot();
  assertCollapsed(state);
  assert.equal(state.pins.length + state.gridPins, 0, "late callback cannot restore pins");
  assert.ok(state.status.includes("閉じました"), "late callback cannot replace closed status");
  assert.equal(state.starts, beforeStaleRetry + 1);
  assert.equal(await evaluate("window.__qaUrls.size"), 0);
  console.log("11. late retry after close cannot repaint or retain any Blob URL");


  const changeResultSelection = (id) => evaluate('(() => { const s=document.getElementById(' +
    JSON.stringify(id) + '); const prev=s.value; s.value=[...s.options].find(o=>o.value && o.value!==prev).value;' +
    's.dispatchEvent(new Event("change", {bubbles:true})); const snap={pins:document.querySelectorAll(".basemap-pin,.basemap-pin-leaflet").length,pinStatus:document.getElementById("basemap-pins-status").textContent,starts:window.__qaTiles.starts,changed:s.value!==prev};return snap; })()');
  await resetPage();
  await clickShow();
  await waitFor("old list pins before delayed pan", 'document.querySelectorAll(".basemap-pin-leaflet").length === 2');
  const prePanChange = (await snapshot()).starts;
  await new Promise((done) => setTimeout(done, 2100));
  await evaluate('window.__qaTiles.delayMs=450; document.querySelector("[data-basemap-action=pan-east]").click()');
  await waitFor("delayed pan starts but does not finish", "window.__qaTiles.starts > " + prePanChange);
  assert.equal((await snapshot()).pins.length, 2, "old view still carries its list before the real selection changes");
  const prefChanged = await changeResultSelection("prefecture");
  assert.equal(prefChanged.changed, true);
  assert.equal(prefChanged.pins, 0, "real prefecture selection synchronously removes old pins while moving");
  assert.equal(prefChanged.pinStatus, "", "old numbered-pin explanation also cleared");
  await waitFor("new-view placement after prefecture change",
    'document.getElementById("basemap-status").textContent.includes("表示しています")');
  state = await snapshot();
  assert.equal(state.pins.length, 0, "pan completion may not revive cleared result pins");
  assert.ok(state.starts > prePanChange && state.starts - prePanChange <= 12 && state.maxConcurrent <= 2);
  await clickClose();
  assertCollapsed(await snapshot());
  console.log("12. real prefecture change clears old list numbers during delayed pan; only one bounded view starts");

  await resetPage();
  await evaluate('window.__qaTiles.failNext=1');
  await clickShow();
  await waitPartial();
  state = await snapshot();
  assert.ok(state.pins.length > 0, "initial result pins available");
  const prePendingChange = state.starts;
  await evaluate(`(() => {
    const native = L.imageOverlay;
    window.__qaDelayedPlacement = false;
    window.__qaDelayedPlacementFinished = false;
    L.imageOverlay = function (...args) {
      L.imageOverlay = native;
      const layer = native(...args), fire = layer.fire;
      layer.fire = function (kind, ...params) {
        if (kind !== "load") return fire.call(this, kind, ...params);
        window.__qaDelayedPlacement = true;
        setTimeout(() => {
          window.__qaDelayedPlacementFinished = true;
          fire.call(this, kind, ...params);
        }, 800);
        return this;
      };
      return layer;
    };
    document.querySelector("#basemap-retry button").click();
  })()`);
  await waitFor("retry has an actual pending image load", "window.__qaDelayedPlacement && !window.__qaDelayedPlacementFinished");
  const disasterChanged = await changeResultSelection("disaster-type");
  assert.equal(disasterChanged.changed, true);
  assert.equal(disasterChanged.pins, 0, "real disaster selection synchronously removes old pins during placement");
  assert.equal(disasterChanged.pinStatus, "");
  assert.equal(disasterChanged.starts, prePendingChange + 1, "filter never starts a tile request");
  await evaluate(`(() => {
    window.dispatchEvent(new CustomEvent("basemap-results-changed", { detail: { groups: [
      { name: "新しい検索結果C", members: [{ name: "新しい検索結果C", lat: 35.6813, lon: 139.7672 }] },
    ] } }));
  })()`);
  assert.equal((await snapshot()).pins.length, 0, "no result pins before pending placement settles");
  await waitFor("only new result pin after retry placement", `(() => {
    const pins=[...document.querySelectorAll(".basemap-pin-leaflet")];
    return window.__qaDelayedPlacementFinished && pins.length===1 &&
      pins[0].title.includes("新しい検索結果C") &&
      document.getElementById("basemap-status").textContent.includes("表示しています");
  })()`);
  assert.equal((await snapshot()).starts, prePendingChange + 1);
  await clickClose();
  assertCollapsed(await snapshot());
  console.log("13. real disaster change clears old pins during retry placement; only newest list is shown");

  // Exercise the actual search/browse button wiring, not just the
  // synthetic basemap event. Tokyo Station is a public test point;
  // geolocation is simulated without querying the device.
  const freshSearchPage = async (savedOff) => {
    await evaluate(`localStorage.${savedOff ? 'setItem("safety-kit-jp:basemap-auto","off")' : 'removeItem("safety-kit-jp:basemap-auto")'}`);
    await page("Page.navigate", { url: "about:blank" });
    await page("Page.navigate", { url: origin + "/" });
    await waitFor("real search ready", 'document.readyState === "complete" && !document.getElementById("basemap-show").disabled && document.getElementById("prefecture").options.length > 1');
    const ready = await evaluate(`(() => {
      const d = document.getElementById("basemap-disclosure"), t = document.getElementById("basemap-auto");
      return { checked: t.checked, before: !!(d.compareDocumentPosition(document.getElementById("geolocate")) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        !!(t.compareDocumentPosition(document.getElementById("search")) & Node.DOCUMENT_POSITION_FOLLOWING),
        visible: !d.hidden && d.getClientRects().length > 0,
        disclosed: d.textContent.includes("国土地理院") && d.textContent.includes("通信元IP") };
    })()`);
    assert.deepEqual(ready, { checked: !savedOff, before: true, visible: true, disclosed: true });
    assert.equal((await snapshot()).starts, 0);
    await evaluate(`(() => {
      navigator.geolocation.getCurrentPosition = (success) => success({ coords: { latitude: 35.6812, longitude: 139.7671, accuracy: 25 } });
      document.getElementById("geolocate").click();
    })()`);
    await waitFor("synthetic GPS entered", 'document.getElementById("geo-status").textContent.includes("現在地を入力しました")');
    assert.equal((await snapshot()).starts, 0, "GPS alone starts no tiles");
    await evaluate(`(() => {
      const p = document.getElementById("prefecture");
      p.value = Array.from(p.options).find(o => o.textContent.includes("東京都")).value;
      p.dispatchEvent(new Event("change"));
    })()`);
    assert.equal((await snapshot()).starts, 0, "prefecture selection alone starts no tiles");
  };
  const realSearch = () => evaluate('document.getElementById("search").click()');
  const mapShown = () => waitFor("real search map visible and fallback hidden",
    'document.getElementById("results").childElementCount > 0 && document.getElementById("basemap-status").textContent.includes("表示しています") && document.getElementById("schematic-map").hidden');
  await freshSearchPage(false);
  await realSearch();
  await mapShown();
  await waitFor("synthetic GPS blue dot and accuracy circle",
    'document.querySelectorAll(".basemap-location-leaflet").length === 1 && document.getElementById("basemap-pins-status").textContent.includes("青点と円は現在地と精度")');
  const firstRealStarts = (await snapshot()).starts;
  assert.ok(firstRealStarts > 0 && firstRealStarts <= 12);
  // Wait for a second complete search, not the first result state.
  await evaluate(`(() => {
    const target=document.getElementById("results");
    window.__qaRealSearchCompleted=false;
    new MutationObserver((_, observer) => {
      if (target.childElementCount) { window.__qaRealSearchCompleted=true; observer.disconnect(); }
    }).observe(target,{childList:true});
    document.getElementById("search").click();
  })()`);
  await waitFor("real same-coordinate search completed", "window.__qaRealSearchCompleted");
  await mapShown();
  assert.equal((await snapshot()).starts, firstRealStarts, "same-coordinate re-search does not start another view");
  assert.equal(await evaluate('document.querySelectorAll(".basemap-location-leaflet").length'), 1);
  await evaluate(`(() => {
    const lat=document.getElementById("lat");
    lat.value="35.6813";
    lat.dispatchEvent(new Event("input"));
  })()`);
  assert.equal(await evaluate('document.querySelectorAll(".basemap-location-leaflet, .basemap-location").length'),0);
  assert.equal((await snapshot()).starts, firstRealStarts);
  // Coordinate-less browse must not fetch tiles.
  await evaluate(`(() => { document.getElementById("browse-query").value="千代田区"; document.getElementById("browse").click(); })()`);
  await waitFor("browse results", 'document.getElementById("results").childElementCount > 0 && document.getElementById("basemap-view").hidden');
  assert.equal((await snapshot()).starts, firstRealStarts);
  console.log("14. real search auto-display, GPS/initial/browse no tiles, same-coordinate schematic stays hidden; manual coordinate edit clears GPS marker");

  await freshSearchPage(true);
  await realSearch();
  await waitFor("opt-out search complete", 'document.getElementById("results").childElementCount > 0 && !document.getElementById("schematic-map").hidden');
  assert.equal((await snapshot()).starts, 0, "persisted old opt-out blocks auto display");
  // Explicit display is still allowed under OFF.
  await clickShow();
  await mapShown();
  assert.ok((await snapshot()).starts > 0);
  await clickClose();
  console.log("15. retained OFF avoids automatic transfer; explicit display still works");

  await freshSearchPage(false);
  await evaluate("window.__qaTiles.delayMs = 1000");
  await realSearch();
  await waitFor("first delayed automatic starts", "window.__qaTiles.starts > 0");
  const cancelledAt = await evaluate(`(() => {
    const t=document.getElementById("basemap-auto");
    t.click();
    return window.__qaTiles.starts;
  })()`);
  await new Promise(done=>setTimeout(done, 1500));
  const cancelledView = await snapshot();
  assert.equal(cancelledView.starts, cancelledAt, "OFF aborts active and blocks queued tile starts");
  assert.equal(cancelledView.viewHidden, true, "late results cannot reopen cancelled map");
  assert.equal(await evaluate('document.getElementById("schematic-map").hidden'), false);
  console.log("16. OFF during delayed auto fetch cancels queue and prevents late display");

  // GPS denial after a successful fix: old coordinates/results are
  // cleared, guidance is shown, no tiles start, and the coordinate-free
  // browse fallback still works (closure route for the map-first UI).
  await freshSearchPage(false);
  await realSearch();
  await mapShown();
  await waitFor("old GPS map and location rendered",
    'document.querySelectorAll(".basemap-location-leaflet").length === 1 && document.getElementById("basemap-pins-status").textContent.includes("青点と円は現在地と精度") && window.__qaTiles.concurrent === 0');
  const beforeDenial = await snapshot();
  const oldFix = await evaluate(`(() => ({
    lat: document.getElementById("lat").value,
    lon: document.getElementById("lon").value,
    results: document.getElementById("results").childElementCount,
  }))()`);
  assert.ok(oldFix.lat !== "" && oldFix.lon !== "" && oldFix.results > 0,
    "old coordinates and actual search results exist before denial");
  assert.ok(!beforeDenial.viewHidden && beforeDenial.overlayLoaded > 0 &&
    beforeDenial.pins.length > 0 && beforeDenial.starts > 0 && beforeDenial.starts <= 12,
    "old map, result pins and bounded tile fetches exist before denial");
  await evaluate(`(() => {
    navigator.geolocation.getCurrentPosition = (success, error) => error({ code: 1 });
    document.getElementById("geolocate").click();
  })()`);
  await waitFor("GPS denial guidance",
    'document.getElementById("geo-status").textContent.includes("位置情報の許可がありません")');
  const denied = await evaluate(`(() => ({
    lat: document.getElementById("lat").value,
    lon: document.getElementById("lon").value,
    results: document.getElementById("results").childElementCount,
    guide: document.getElementById("geo-status").textContent.includes("古い現在地には戻していません"),
  }))()`);
  assert.deepEqual(denied, { lat: "", lon: "", results: 0, guide: true },
    "denial clears old coordinates and results instead of falling back");
  const assertOldMapCleared = async () => {
    const cleared = await snapshot();
    assertCollapsed(cleared);
    assert.equal(cleared.leaflet, false, "old Leaflet map is torn down");
    assert.equal(cleared.overlays + cleared.gridImages + cleared.pins.length + cleared.gridPins, 0,
      "no old tiles or result pins remain");
    assert.equal(await evaluate('document.querySelectorAll(".basemap-location-leaflet, .basemap-location, .basemap-location-accuracy").length'), 0,
      "no old location marker remains");
    assert.equal(cleared.starts, beforeDenial.starts, "no additional tile requests");
  };
  await assertOldMapCleared();
  await evaluate(`(() => { document.getElementById("browse-query").value="千代田区"; document.getElementById("browse").click(); })()`);
  await waitFor("browse after GPS denial",
    'document.getElementById("results").childElementCount > 0 && document.getElementById("basemap-view").hidden');
  await assertOldMapCleared();
  assert.equal(await evaluate('document.getElementById("lat").value + document.getElementById("lon").value'), "",
    "browse does not restore old coordinates");
  console.log("17. GPS denial clears real search results, old map and location marker; guidance and browse fallback work, zero additional tiles");

  }

  const external = networkUrls.filter((url) =>
    !url.startsWith(origin) && !url.startsWith("blob:") && !url.startsWith("data:"));
  assert.deepEqual(external, [], "no network request left loopback");
  console.log(layoutOnly ? "layout: zero non-loopback network requests" : "18. zero non-loopback network requests");
  console.log(layoutOnly ? "Manifest attribution browser layout passed." : "Dev basemap isolated-browser representative path passed.");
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
