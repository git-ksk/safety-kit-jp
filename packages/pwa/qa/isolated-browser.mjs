#!/usr/bin/env node
/**
 * Q-03 isolated-browser representative path.
 *
 * Serves the shelters-only build on loopback, launches Chrome with a
 * throwaway profile, and checks cache disappearance / write failure /
 * re-preparation in the real browser. This is optional QA: it is not
 * part of `npm test`, adds no dependency, and does not replace the
 * iPhone real-device acceptance.
 *
 * Usage:
 *   node packages/pwa/scripts/build.mjs --shelters-only
 *   node packages/pwa/qa/isolated-browser.mjs [--chrome <path>] [--dist <dir>]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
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

const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};
const requestedPaths = [];
let serverOnline = true;
const serviceWorkerSource = readFileSync(join(distDir, "service-worker.js"), "utf8");
const sourceShellName = /const SHELL_CACHE = "(safety-kit-(?:jp|shelters)-shell-v[0-9]+)";/u.exec(
  serviceWorkerSource)?.[1];
assert.ok(sourceShellName, "built shell identity missing");
// Derive the expected shell size from the built worker itself: the
// public shell gained the basemap assets, so a hard-coded count would
// fail (or, worse, pass against a stale build) after every shell change.
const shellFilesBlock = /const SHELL_FILES = \[([\s\S]*?)\];/u.exec(serviceWorkerSource)?.[1];
const shellFileCount = shellFilesBlock
  ? [...shellFilesBlock.matchAll(/"([^"]+)"/gu)].length
  : 0;
assert.ok(shellFileCount > 0, "built shell file list missing");
const shellCompleteText = `保存を確認しました（${shellFileCount}/${shellFileCount}ファイル）`;
const shellEmptyText = `不完全です（0/${shellFileCount}ファイル）`;
const nextShellName = sourceShellName + "-qa-update";
let serveNextShell = false;
const server = createServer((req, res) => {
  if (!serverOnline) {
    req.socket.destroy(); // The origin must not be able to serve a fallback.
    return;
  }
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    requestedPaths.push(url.pathname);
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
    const file = resolve(distDir, relative);
    if (file !== distDir && !file.startsWith(distDir + sep)) throw new Error("outside dist");
    let body = readFileSync(file);
    if (serveNextShell && (relative === "service-worker.js" || relative === "logic.js")) {
      body = Buffer.from(body.toString("utf8").replaceAll(sourceShellName, nextShellName));
    }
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
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const origin = `http://127.0.0.1:${server.address().port}`;
const profileDir = mkdtempSync(join(qaDir, ".isolated-browser-"));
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
  if (interrupted) throw new Error("isolated browser QA interrupted");
};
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
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    });
    chrome.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    chrome.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited before DevTools was ready (${code}): ${stderr}`));
    });
  });

  ws = new WebSocket(browserWsUrl);
  await new Promise((resolveOpen, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolveOpen();
    };
    const timer = setTimeout(() => finish(new Error("DevTools open timeout")), 10000);
    ws.addEventListener("open", () => finish(), { once: true });
    ws.addEventListener("error", () => finish(new Error("DevTools open failed")), { once: true });
    ws.addEventListener("close", () => finish(new Error("DevTools closed")), { once: true });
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
    try {
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Network.enable");

  const evaluate = async (expression) => {
    const result = await page("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text || "evaluation failed";
      throw new Error(detail);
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
      } catch (error) {
        last = error.message;
      }
      await new Promise((done) => setTimeout(done, 200));
    }
    throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
  };
  const statusText = () => evaluate(`({
    shell: document.getElementById("offline-shell-status")?.textContent || "",
    data: document.getElementById("offline-data-status")?.textContent || "",
    load: document.getElementById("data-status")?.textContent || "",
    refresh: document.getElementById("refresh-status")?.textContent || "",
    href: location.href,
  })`);
  const cacheSnapshot = () => evaluate(`(async () => {
    const logic = await import("./logic.js");
    const names = await caches.keys();
    const entries = {};
    for (const name of names) {
      const cache = await caches.open(name);
      entries[name] = (await cache.keys()).map((request) => new URL(request.url).pathname).sort();
    }
    return { shellCache: logic.SHELL_CACHE, dataCache: logic.DATA_CACHE, names: names.sort(), entries };
  })()`);
  const navigate = async () => {
    await evaluate("window.__qaPreviousDocument = true");
    const { errorText, loaderId } = await page("Page.navigate", { url: `${origin}/` });
    assert.ok(!errorText && loaderId, errorText || "navigation must load a new document");
    await waitFor("new app document", `!window.__qaPreviousDocument &&
      document.readyState === "complete" && !!document.getElementById("offline-shell-status")`);
  };
  const selectKanagawaAndLoad = async () => {
    await evaluate(`(() => {
      const select = document.getElementById("prefecture");
      const option = [...select.options].find((item) => item.textContent.includes("神奈川県"));
      if (!option) throw new Error("Kanagawa option missing");
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("load-data").click();
      return option.value;
    })()`);
    await waitFor("Kanagawa saved", `document.getElementById("offline-data-status")
      ?.textContent.includes("選択中の神奈川県は保存済み")`);
  };

  await navigate();
  await waitFor("service worker control", `navigator.serviceWorker.controller !== null`);
  await waitFor("complete shell", `document.getElementById("offline-shell-status")
    ?.textContent.includes(${JSON.stringify(shellCompleteText)})`);
  await selectKanagawaAndLoad();
  let snapshot = await cacheSnapshot();
  assert.equal(snapshot.entries[snapshot.shellCache]?.length, shellFileCount,
    `shell cache should hold ${shellFileCount} files`);
  assert.ok(snapshot.entries[snapshot.dataCache]?.some((path) => path.includes("14")),
    "Kanagawa data should be saved");
  console.log(`1. initial save: shell ${shellFileCount}/${shellFileCount} and Kanagawa data saved`);

  await evaluate(`(async () => {
    const logic = await import("./logic.js");
    if (!await caches.delete(logic.DATA_CACHE)) throw new Error("data cache delete failed");
  })()`);
  await navigate();
  await waitFor("data missing after eviction", `document.getElementById("offline-data-status")
    ?.textContent.includes("選択中の神奈川県は未保存")`);
  let status = await statusText();
  assert.ok(status.shell.includes(shellCompleteText), status.shell);
  assert.match(status.data, /未保存・確認不能の県はオフラインで検索できるとは限りません/);
  await selectKanagawaAndLoad();
  console.log("2. data-cache loss: shell preserved, missing shown honestly, re-save recovered");

  await evaluate(`(() => {
    window.__qaOriginalCachePut = Cache.prototype.put;
    Cache.prototype.put = async () => {
      throw new DOMException("quota exceeded (QA injection)", "QuotaExceededError");
    };
    document.getElementById("refresh-data").click();
  })()`);
  await waitFor("write failure disclosed", `(() => {
    const text = document.getElementById("refresh-status")?.textContent || "";
    return text.includes("保存に失敗") || text.includes("保存できませんでした");
  })()`);
  await evaluate(`(() => { Cache.prototype.put = window.__qaOriginalCachePut; })()`);
  status = await statusText();
  assert.match(status.data, /選択中の神奈川県は保存済み/);
  snapshot = await cacheSnapshot();
  assert.ok(snapshot.entries[snapshot.dataCache]?.some((path) => path.includes("14")),
    "write failure must preserve previously saved Kanagawa data");
  console.log("3. write failure: failure disclosed and previous saved data preserved");

  await evaluate(`(async () => {
    const logic = await import("./logic.js");
    if (!await caches.delete(logic.SHELL_CACHE)) throw new Error("shell cache delete failed");
  })()`);
  await navigate();
  await waitFor("missing shell disclosed without unregister", `(async () =>
    !!(await navigator.serviceWorker.getRegistration())?.active &&
    document.getElementById("offline-shell-status")?.textContent.includes(${JSON.stringify(shellEmptyText)})
  )()`);
  status = await statusText();
  assert.match(status.data, /選択中の神奈川県は保存済み/);
  console.log("4. shell-cache loss: incomplete shown, active registration and saved data retained");

  // Same-script registration cannot refill an evicted shell. Push a
  // distinct shell generation only in this isolated fixture and let
  // the browser's normal update/install mechanism prepare it.
  serveNextShell = true;
  await evaluate(`(async () => {
    window.__qaOldWorker = navigator.serviceWorker.controller;
    const registration = await navigator.serviceWorker.getRegistration();
    await registration.update();
    return true;
  })()`);
  await waitFor("updated Worker controls the old document without being unregistered", `(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const newName = ${JSON.stringify(nextShellName)};
    if (!window.__qaOldWorker || !registration?.active ||
        registration.active !== navigator.serviceWorker.controller ||
        window.__qaOldWorker === navigator.serviceWorker.controller ||
        await caches.has(${JSON.stringify(sourceShellName)}) || !await caches.has(newName)) return false;
    return (await (await caches.open(newName)).keys()).length === ${shellFileCount};
  })()`);
  await navigate();
  await waitFor("new shell ready", `document.getElementById("offline-shell-status")
    ?.textContent.includes(${JSON.stringify(shellCompleteText)})`);
  snapshot = await cacheSnapshot();
  assert.equal(snapshot.shellCache, nextShellName);
  assert.equal(snapshot.entries[snapshot.shellCache]?.length, shellFileCount);
  assert.ok(snapshot.entries[snapshot.dataCache]?.some((path) => path.includes("14")));
  console.log(`5. distinct shell update: new Worker and ${shellFileCount}/${shellFileCount} files, saved data preserved`);

  const lastDoc = await evaluate("window.__qaPreviousDocument = true; performance.timeOrigin");
  serverOnline = false;
  server.closeAllConnections?.();
  await page("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  await page("Page.reload", { ignoreCache: false });
  await waitFor("fresh offline shell reload", `!window.__qaPreviousDocument &&
    performance.timeOrigin !== ${JSON.stringify(lastDoc)} && navigator.onLine === false &&
    performance.getEntriesByType("navigation")[0]?.type === "reload" &&
    document.readyState === "complete" &&
    document.getElementById("offline-shell-status")?.textContent.includes("${shellFileCount}/${shellFileCount}ファイル") &&
    document.getElementById("offline-data-status")?.textContent.includes("選択中の神奈川県は保存済み")`);
  await page("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  assert.ok(requestedPaths.every((path) => path.startsWith("/")),
    "QA server should only receive loopback paths");
  console.log("6. fresh offline reload: shell and saved prefecture remain available with the origin blocked");
  console.log("Q-03 isolated-browser representative path passed.");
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
