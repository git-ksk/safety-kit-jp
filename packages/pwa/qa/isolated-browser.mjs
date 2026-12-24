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
const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    requestedPaths.push(url.pathname);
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
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const origin = `http://127.0.0.1:${server.address().port}`;
const profileDir = mkdtempSync(join(qaDir, ".isolated-browser-"));
let chrome;
let ws;
try {
  chrome = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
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
    chrome.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited before DevTools was ready (${code}): ${stderr}`));
    });
  });

  ws = new WebSocket(browserWsUrl);
  await new Promise((resolveOpen, reject) => {
    ws.addEventListener("open", resolveOpen, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve: done, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
    else done(message.result);
  });
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: done, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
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
    await page("Page.navigate", { url: `${origin}/` });
    await waitFor("app document", `document.readyState === "complete" &&
      !!document.getElementById("offline-shell-status")`);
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
    ?.textContent.includes("保存を確認しました（9/9ファイル）")`);
  await selectKanagawaAndLoad();
  let snapshot = await cacheSnapshot();
  assert.equal(snapshot.entries[snapshot.shellCache]?.length, 9, "shell cache should hold 9 files");
  assert.ok(snapshot.entries[snapshot.dataCache]?.some((path) => path.includes("14")),
    "Kanagawa data should be saved");
  console.log("1. initial save: shell 9/9 and Kanagawa data saved");

  await evaluate(`(async () => {
    const logic = await import("./logic.js");
    if (!await caches.delete(logic.DATA_CACHE)) throw new Error("data cache delete failed");
  })()`);
  await navigate();
  await waitFor("data missing after eviction", `document.getElementById("offline-data-status")
    ?.textContent.includes("選択中の神奈川県は未保存")`);
  let status = await statusText();
  assert.match(status.shell, /保存を確認しました（9\/9ファイル）/);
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
  try {
    await waitFor("shell recovered after eviction", `document.getElementById("offline-shell-status")
      ?.textContent.includes("保存を確認しました（9/9ファイル）")`, 8000);
  } catch (error) {
    const diagnostic = await evaluate(`(async () => {
      const logic = await import("./logic.js");
      const registration = await navigator.serviceWorker.getRegistration();
      const worker = (item) => item ? { state: item.state, scriptURL: item.scriptURL } : null;
      return {
        status: document.getElementById("offline-shell-status")?.textContent,
        caches: await caches.keys(),
        controller: worker(navigator.serviceWorker.controller),
        registration: registration ? {
          scope: registration.scope,
          active: worker(registration.active),
          installing: worker(registration.installing),
          waiting: worker(registration.waiting),
        } : null,
        shell: await logic.readAppShellStorage(window.caches),
      };
    })()`);
    console.error("shell recovery diagnostic", JSON.stringify(diagnostic));
    throw error;
  }
  status = await statusText();
  assert.match(status.data, /選択中の神奈川県は保存済み/);
  snapshot = await cacheSnapshot();
  assert.equal(snapshot.entries[snapshot.shellCache]?.length, 9);
  assert.ok(snapshot.entries[snapshot.dataCache]?.some((path) => path.includes("14")));
  console.log("4. shell-cache loss: online re-preparation restored shell, data preserved");

  await page("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  await page("Page.reload", { ignoreCache: false });
  await waitFor("offline shell document", `document.readyState === "complete" &&
    document.getElementById("offline-shell-status")?.textContent.includes("9/9ファイル") &&
    document.getElementById("offline-data-status")?.textContent.includes("選択中の神奈川県は保存済み")`);
  await page("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  assert.ok(requestedPaths.every((path) => path.startsWith("/")),
    "QA server should only receive loopback paths");
  console.log("5. offline reload: recovered shell and saved prefecture remain available");
  console.log("Q-03 isolated-browser representative path passed.");
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  if (chrome && chrome.exitCode === null) {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { chrome.kill("SIGTERM"); }
    await Promise.race([
      new Promise((done) => chrome.once("exit", done)),
      new Promise((done) => setTimeout(done, 5000)),
    ]);
    if (chrome.exitCode === null) {
      try { process.kill(-chrome.pid, "SIGKILL"); } catch { chrome.kill("SIGKILL"); }
    }
  }
  server.closeAllConnections?.();
  await new Promise((done) => server.close(done));
  rmSync(profileDir, { recursive: true, force: true });
}
