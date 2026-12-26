#!/usr/bin/env node
// Optional real-Chromium mock acceptance; no production dependency.
// Usage: PLAYWRIGHT_PACKAGE=playwright node .../basemap-ui-mock.mjs FULL LIMITED [V94_FULL V87_LIMITED V89_ROLLBACK]
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, resolve, sep } from "node:path";
import { deflateSync } from "node:zlib";

const roots = process.argv.slice(2).map((path) => resolve(path));
assert.ok(roots.length === 2 || roots.length === 5,
  "Specify separate full and shelters-only builds plus, optionally, v94 full, v87 shelters-only, and a private v89 shelters-only rollback fixture");
let upgradeRoot;
const localRequests = [];
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const contentTypes = {
  ".html": "text/html; charset=UTF-8", ".js": "text/javascript; charset=UTF-8",
  ".css": "text/css; charset=UTF-8", ".png": "image/png", ".json": "application/json",
  ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json",
};
const server = createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    localRequests.push(reqUrl.pathname);
    const match = reqUrl.pathname.match(/^\/(full|limited|upgrade)\/(.*)$/);
    assert.equal(req.method, "GET");
    const root = match[1] === "upgrade" ? upgradeRoot : roots[match[1] === "full" ? 0 : 1];
    const file = resolve(root, decodeURIComponent(match[2]) || "index.html");
    assert.ok(file.startsWith(root + sep));
    const bytes = await readFile(file);
    res.writeHead(200, {
      "content-type": contentTypes[extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const origin = "http://127.0.0.1:" + server.address().port;
const { basemapTileUrl, planBasemapTiles, planBasemapPins, projectBasemapPins, shiftBasemapCenter } = await import("../../public/basemap.js");
const { savedPrefectureBundlePath } = await import("../../public/logic.js");
const planned = planBasemapTiles({ lat: 35.6895, lon: 139.6917, zoom: 15, widthPx: 512, heightPx: 384 }).length;
const TILE = /^https:\/\/cyberjapandata\.gsi\.go\.jp\/xyz\/pale\/(?:1[2-8])\/\d+\/\d+\.png$/;
const GEOCODE = /^https:\/\/geocode\.csis\.u-tokyo\.ac\.jp\//;
const CORS = { "access-control-allow-origin": "*" };

function png(width, height) {
  function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const start = Buffer.alloc(4);
    start.writeUInt32BE(data.length);
    const end = Buffer.alloc(4);
    end.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([start, body, end]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + 3 * width), 127);
  for (let y = 0; y < height; y++) raw[y * (1 + 3 * width)] = 0;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
const good = png(256, 256);
const wrongSize = png(128, 256);
const geocodeReply = "<results><geodetic>wgs1984</geodetic><iConf>5</iConf>" +
  "<candidate><address>神奈川県横浜市西区高島</address><longitude>139.622300</longitude>" +
  "<latitude>35.465700</latitude><iLvl>5</iLvl></candidate></results>";

let browser;
try {
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
    args: [
      // Defense in depth: the route handler never forwards an external request.
      "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
  async function scenario(name, execute, { profile = "full", serviceWorkers = "block", leaflet = false } = {}) {
    const context = await browser.newContext({
      serviceWorkers,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    const external = [];
    const pageErrors = [];
    let tileAction = async (route) => route.fulfill({
      status: 200, headers: CORS, contentType: "image/png", body: good,
    });
    const pending = new Set();
    try {
      await context.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.startsWith(origin + "/")) return route.continue();
        external.push(url);
        if (TILE.test(url)) {
          const action = tileAction(route);
          pending.add(action);
          try { return await action; } finally { pending.delete(action); }
        }
        if (GEOCODE.test(url)) {
          return route.fulfill({ headers: CORS, contentType: "text/xml; charset=utf-8", body: geocodeReply });
        }
        return route.abort();
      });
      await context.addInitScript((leaflet) => {
        // Existing placement/race scenarios assert the deliberate local
        // grid fallback. Separate tests exercise real Leaflet in both builds.
        if (!leaflet) Object.defineProperty(window, "L", { get: () => undefined, set: () => {} });
        const fetchImpl = window.fetch.bind(window);
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
        const tracked = new Set(), calls = [];
        const diag = window.basemapMock = {
          tracked, calls, creates: 0, revoked: 0, aborted: 0, mode: "normal",
          ignoresAbort: false, cancelledStreams: 0, decoded: 0, networkPending: 0, networkPeak: 0,
        };
        const decode = window.createImageBitmap.bind(window);
        window.createImageBitmap = async (...args) => {
          const decoded = await decode(...args);
          diag.decoded++;
          return decoded;
        };
        URL.createObjectURL = (obj) => {
          const url = create(obj);
          if (obj?.type === "image/png") { tracked.add(url); diag.creates++; }
          return url;
        };
        URL.revokeObjectURL = (url) => {
          if (tracked.delete(url)) diag.revoked++;
          revoke(url);
        };
        Object.defineProperty(navigator.geolocation, "getCurrentPosition", {
          value: (success, error) => { diag.geo = { success, error }; },
        });
        window.fetch = (input, options) => {
          if (!String(input).startsWith("https://cyberjapandata.gsi.go.jp/")) {
            return fetchImpl(input, options);
          }
          calls.push({
            url: String(input), credentials: options.credentials, mode: options.mode,
            redirect: options.redirect, cache: options.cache, referrerPolicy: options.referrerPolicy,
          });
          options.signal.addEventListener("abort", () => diag.aborted++, { once: true });
          if (diag.mode === "oversize-stream") {
            const body = new ReadableStream({
              pull(controller) { controller.enqueue(new Uint8Array(600_000)); },
              cancel() { diag.cancelledStreams++; },
            });
            return Promise.resolve(new Response(body, { headers: { "content-type": "image/png" } }));
          }
          diag.networkPending += 1;
          diag.networkPeak = Math.max(diag.networkPeak, diag.networkPending);
          return fetchImpl(input, diag.ignoresAbort ? { ...options, signal: undefined } : options)
            .finally(() => { diag.networkPending -= 1; });
        };
      }, leaflet);
      const page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.goto(origin + "/" + profile + "/");
      const grid = page.locator("#basemap-view");
      const show = page.locator("#basemap-show");
      const close = page.locator("#basemap-close");
      const retry = page.locator("#basemap-retry button");
      const counter = () => page.evaluate(() => {
        const { calls, creates, revoked, tracked, aborted } = window.basemapMock;
        return { count: calls.length, creates, revoked, live: tracked.size, aborted };
      });
      const choose = async (lat = "35.6895", lon = "139.6917") => {
        await page.locator(".search-details").evaluate((el) => { el.open = true; });
        await page.locator("#lat").fill(lat);
        await page.locator("#lon").fill(lon);
      };
      const readStatus = () => page.locator("#basemap-status").textContent();
      const waitStatus = (text) => page.waitForFunction(
        (part) => document.getElementById("basemap-status")?.textContent.includes(part), text,
      );
      await execute({ page, context, grid, show, close, retry, counter, choose, readStatus, waitStatus,
        external, setTileAction: (fn) => { tileAction = fn; }, drain: () => Promise.all([...pending]),
      });
      assert.deepEqual(pageErrors, [], name + " page errors");
      assert.ok(external.every((url) => TILE.test(url) || GEOCODE.test(url)), name + " unexpected external URL");
      console.log("PASS " + name);
    } finally {
      await context.close();
    }
  }
  const send = (route, body = good, status = 200, contentType = "image/png", headers = CORS) =>
    route.fulfill({ status, headers, contentType, body });
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };
  const waitCount = (page, min) => page.waitForFunction(
    (count) => window.basemapMock.calls.length >= count, min,
  );
  const advance = (page) => page.clock.fastForward(2001);

  await scenario("explicit only; blank and whitespace; offline click and reconnect", async (t) => {
    assert.equal((await t.counter()).count, 0);
    assert.equal(await t.grid.isVisible(), false);
    assert.equal(await t.close.isVisible(), false);
    await t.choose(" ", "139.6917");
    await t.show.click();
    await t.waitStatus("取得していません");
    await t.choose("35.6895", "");
    await t.show.click();
    await t.waitStatus("取得していません");
    await t.choose();
    await t.context.setOffline(true);
    await t.show.click();
    await t.waitStatus("オフライン");
    await t.context.setOffline(false);
    assert.equal((await t.counter()).count, 0);
    assert.equal(t.external.length, 0);
  });

  await scenario("cancel is available on initial fetch; even late ignored-abort results never get URLs", async (t) => {
    const gate = deferred();
    t.setTileAction(async (route) => { await gate.promise; return send(route); });
    await t.page.evaluate(() => { window.basemapMock.ignoresAbort = true; });
    await t.choose();
    await t.show.click();
    await waitCount(t.page, 2);
    assert.equal(await t.close.isVisible(), true);
    assert.equal(await t.grid.isVisible(), false);
    await t.close.click();
    assert.equal(await t.page.evaluate(() => document.activeElement.id), "basemap-show");
    gate.resolve();
    await t.drain();
    await t.page.waitForFunction(() => window.basemapMock.aborted === 2);
    assert.deepEqual(await t.counter(), { count: 2, creates: 0, revoked: 0, live: 0, aborted: 2 });
    assert.match(await t.readStatus(), /閉じました/);
    assert.equal(await t.grid.isVisible(), false);
  });

  await scenario("valid PNG; exact fetch options; too-soon removes old map and URLs", async (t) => {
    await t.page.clock.install();
    await t.choose();
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const before = await t.counter();
    assert.ok(before.count >= 4 && before.count <= 12);
    assert.equal(before.live, before.count);
    const calls = await t.page.evaluate(() => window.basemapMock.calls);
    for (const call of calls) {
      assert.match(call.url, TILE);
      assert.deepEqual({ ...call, url: undefined }, {
        url: undefined, credentials: "omit", mode: "cors", redirect: "error",
        cache: "no-store", referrerPolicy: "no-referrer",
      });
    }
    assert.ok(await t.grid.locator("img").first().evaluate((img) => img.decode().then(() => img.naturalWidth === 256)));
    for (const width of [390, 1280]) {
      await t.page.setViewportSize({ width, height: 900 });
      assert.ok(await t.grid.evaluate((grid) => {
        const box = grid.getBoundingClientRect();
        return box.width <= 768.1 && box.height <= 480.1 &&
          [...grid.children].every((tile) => {
            const tileBox = tile.getBoundingClientRect();
            return tileBox.bottom <= box.bottom + 0.1 && tileBox.right <= box.right + 0.1;
          });
      }), "all tiles remain within the visible grid at viewport width " + width);
    }
    await t.show.click();
    await t.waitStatus("切替間隔");
    assert.equal(await t.grid.isVisible(), false);
    assert.equal(await t.retry.count(), 0);
    assert.equal(await t.close.isVisible(), false);
    const after = await t.counter();
    assert.equal(after.count, before.count);
    assert.equal(after.live, 0);
    assert.equal(after.revoked, before.creates);
    await advance(t.page);
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    await t.close.click();
    assert.equal((await t.counter()).live, 0);
  });

  await scenario("manual, GPS clear, late GPS result and chosen address invalidate without network re-open", async (t) => {
    await t.page.clock.install();
    await t.choose();
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    await t.choose("35.7000");
    await t.waitStatus("座標が変わった");
    assert.equal((await t.counter()).live, 0);
    await advance(t.page);
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    await t.page.locator("#geolocate").click();
    await t.waitStatus("座標が変わった");
    assert.equal(await t.page.locator("#lat").inputValue(), "");
    assert.equal((await t.counter()).live, 0);
    await t.page.evaluate(() => {
      // Simulate values filled without input/change (as on an async app path).
      document.getElementById("lat").value = "35.7000";
      document.getElementById("lon").value = "139.6917";
    });
    await advance(t.page);
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const gpsCount = (await t.counter()).count;
    await t.page.evaluate(() => window.basemapMock.geo.success({
      coords: { latitude: 35.6895, longitude: 139.6917, accuracy: 20 },
    }));
    await t.waitStatus("座標が変わった");
    assert.equal((await t.counter()).count, gpsCount);
    assert.equal((await t.counter()).live, 0);
    await advance(t.page);
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const addrCount = (await t.counter()).count;
    await t.page.locator("#address").fill("神奈川県横浜市西区高島");
    await t.page.locator("#geocode").click();
    await t.waitStatus("座標が変わった");
    assert.equal(await t.page.locator("#lat").inputValue(), "35.465700");
    assert.equal((await t.counter()).count, addrCount);
    assert.equal((await t.counter()).live, 0);
    await advance(t.page);
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const browseCount = (await t.counter()).count;
    await t.page.locator("#browse-query").fill("横浜市");
    await t.page.locator("#browse").click();
    await t.waitStatus("座標を使わない一覧に切り替えた");
    assert.equal((await t.counter()).count, browseCount);
    assert.equal((await t.counter()).live, 0);
  });

  await scenario("partial map remains partial after one retry and late retry cannot repopulate a closed view", async (t) => {
    let failureCount = 0;
    t.setTileAction((route) => ++failureCount <= 2 ? send(route, "missing", 404, "text/plain") : send(route));
    await t.choose();
    await t.show.click();
    await t.waitStatus("一部を取得できませんでした");
    assert.equal(await t.retry.count(), 2);
    await t.retry.first().click();
    await t.page.waitForFunction(() => document.querySelectorAll("#basemap-retry button").length === 1);
    assert.match(await t.readStatus(), /一部を取得できませんでした/);
    assert.equal(await t.grid.locator(".basemap-missing").count(), 1);
    const gate = deferred();
    t.setTileAction(async (route) => { await gate.promise; return send(route); });
    await t.page.evaluate(() => { window.basemapMock.ignoresAbort = true; });
    const before = await t.counter();
    await t.retry.first().click();
    await waitCount(t.page, before.count + 1);
    await t.close.click();
    gate.resolve();
    await t.drain();
    const after = await t.counter();
    assert.equal(after.creates, before.creates);
    assert.equal(after.live, 0);
    assert.equal(after.revoked, before.creates);
    assert.equal(await t.retry.count(), 0);
    assert.match(await t.readStatus(), /閉じました/);
  });

  await scenario("bad MIME, corrupt/truncated PNG, wrong dimensions, oversize and redirect fail closed", async (t) => {
    let request = 0;
    t.setTileAction((route) => {
      request++;
      if (request === 1) return send(route, good, 200, "image/svg+xml");
      if (request === 2) return send(route, good.subarray(0, 40));
      if (request === 3) return send(route, wrongSize);
      if (request === 4) return send(route, Buffer.alloc(1024 * 1024 + 1));
      // A malicious redirect must fail, not make a second request.
      return send(route, "", 302, "text/plain", { ...CORS, location: "https://blocked.invalid/redirected" });
    });
    await t.choose();
    await t.show.click();
    await t.waitStatus("背景地図を取得できませんでした");
    assert.ok(request >= 4);
    assert.equal((await t.counter()).creates, 0);
    assert.equal(t.external.some((url) => url.includes("blocked.invalid")), false);
    assert.ok(await t.retry.count() >= 4);
  });

  await scenario("stream limit without a declared size", async (t) => {
    await t.page.evaluate(() => { window.basemapMock.mode = "oversize-stream"; });
    await t.choose();
    await t.show.click();
    await t.waitStatus("背景地図を取得できませんでした");
    assert.equal((await t.counter()).creates, 0);
    assert.ok(await t.page.evaluate(() => window.basemapMock.cancelledStreams > 0));
    assert.equal(t.external.length, 0);
  });

  await scenario("network timeout is retryable, real offline abort is not and reconnect does not fetch", async (t) => {
    const gate = deferred();
    let request = 0;
    t.setTileAction(async (route) => {
      if (++request === 1) {
        await gate.promise;
        try { return await send(route); } catch { /* expected timed-out route */ }
      }
      return send(route);
    });
    await t.page.clock.install();
    await t.choose();
    await t.show.click();
    await t.page.waitForFunction((total) => window.basemapMock.decoded === total - 1, planned);
    await t.page.clock.fastForward(10001);
    await t.waitStatus("一部を取得できませんでした");
    assert.equal(await t.retry.count(), 1);
    gate.resolve();
    await t.drain();
    await t.retry.click();
    await t.waitStatus("背景地図を表示しています");
    const count = (await t.counter()).count;
    await t.context.setOffline(true);
    await t.waitStatus("オフライン");
    assert.equal((await t.counter()).live, 0);
    await t.context.setOffline(false);
    assert.equal((await t.counter()).count, count);
  });

  // Compare the real geometry rather than merely CSS strings. At a
  // narrow viewport or large text size, missing-cell text must not
  // widen/stretch any tile row and shift the coordinate system.
  const center = { lat: 35.6895, lon: 139.6917 };
  const pinTiles = planBasemapTiles({ ...center, zoom: 15, widthPx: 512, heightPx: 384 });
  const tileCols = new Set(pinTiles.map((tile) => tile.x)).size;
  const tileRows = new Set(pinTiles.map((tile) => tile.y)).size;
  const coordAt = (left, top) => {
    const n = 2 ** pinTiles[0].z;
    const x = pinTiles[0].x + left * tileCols;
    const y = pinTiles[0].y + top * tileRows;
    return { lon: x / n * 360 - 180, lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI };
  };
  const groupsEvent = (page, groups) => page.evaluate((groups) =>
    window.dispatchEvent(new CustomEvent("basemap-results-changed", { detail: { groups } })), groups);
  const rowAt = (pin) => Math.floor(pin.top * tileRows) * tileCols + Math.floor(pin.left * tileCols);
  const assertGeometry = async (t, expectedPins, tiles = pinTiles) => {
    const localCols = new Set(tiles.map((tile) => tile.x)).size;
    const localRows = new Set(tiles.map((tile) => tile.y)).size;
    const geometry = await t.grid.evaluate((grid) => {
      const box = grid.getBoundingClientRect();
      const bounds = (node) => {
        const r = node.getBoundingClientRect();
        return { x: r.x - box.x, y: r.y - box.y, width: r.width, height: r.height };
      };
      return {
        width: box.width, height: box.height, overflow: getComputedStyle(grid).overflow,
        cells: [...grid.querySelectorAll(":scope > img, :scope > .basemap-missing")].map(bounds),
        pins: [...grid.querySelectorAll(".basemap-pin")].map((pin) => ({
          ...bounds(pin), label: pin.getAttribute("aria-label"), text: pin.textContent,
          childCount: pin.childElementCount,
        })),
      };
    });
    assert.ok(geometry.width > 0 && geometry.height > 0 && geometry.height <= 480.1);
    assert.equal(geometry.overflow, "hidden");
    assert.equal(geometry.cells.length, tiles.length);
    const e = 0.8;
    const tileWidth = geometry.width / localCols;
    const tileHeight = geometry.height / localRows;
    assert.ok(Math.abs(tileWidth - tileHeight) < e, "rectangular tiles must remain square");
    geometry.cells.forEach((cell, i) => {
      assert.ok(Math.abs(cell.width - tileWidth) < e && Math.abs(cell.height - tileHeight) < e,
        "every tile including missing cells must have fixed equal dimensions");
      assert.ok(Math.abs(cell.x - (i % localCols) * tileWidth) < e);
      assert.ok(Math.abs(cell.y - Math.floor(i / localCols) * tileHeight) < e);
    });
    assert.deepEqual(geometry.pins.map(({ label, text, childCount }) => [label, text, childCount]),
      expectedPins.map(({ index, name }) => [(index + 1) + ". " + name, String(index + 1), 0]));
    geometry.pins.forEach((pin, i) => {
      assert.ok(Math.abs(pin.x + pin.width / 2 - expectedPins[i].left * geometry.width) < e,
        "pin centre must be at its longitude");
      assert.ok(Math.abs(pin.y + pin.height / 2 - expectedPins[i].top * geometry.height) < e,
        "pin centre must be at its latitude");
    });
  };

  await scenario("real search and synthetic edge pins use list numbers, square tiles, and local text only", async (t) => {
    let failedFirstCell = false;
    const firstCellUrl = basemapTileUrl(pinTiles[0]);
    t.setTileAction((route) => {
      if (!failedFirstCell && route.request().url() === firstCellUrl) {
        failedFirstCell = true;
        return send(route, "missing", 404, "text/plain");
      }
      return send(route);
    });
    await t.choose();
    await t.page.locator("#prefecture").selectOption("13");
    await t.show.click();
    await t.waitStatus("一部を取得できませんでした");
    const initialCount = (await t.counter()).count;
    await t.page.evaluate(() => {
      window.addEventListener("basemap-results-changed", (event) => { window.resultGroups = event.detail?.groups; });
    });
    await t.page.locator("#search").click();
    await t.page.waitForFunction(() => Array.isArray(window.resultGroups) &&
      window.resultGroups.length > 0 && document.querySelectorAll("#results > li").length === window.resultGroups.length);
    const actualGroups = await t.page.evaluate(() => window.resultGroups);
    const actualPlan = planBasemapPins(actualGroups);
    const actualProjected = projectBasemapPins(actualPlan.pins, pinTiles);
    const visibleActual = actualProjected.positioned.filter((pin) => rowAt(pin) !== 0);
    assert.ok(visibleActual.length > 0, "real selected fixture has visible nearby pins");
    const schematicText = await t.page.locator("#schematic-map-text > li").allTextContents();
    for (const pin of visibleActual) assert.ok(schematicText[pin.index].includes(pin.name), pin.name);
    await assertGeometry(t, visibleActual);
    assert.equal((await t.counter()).count, initialCount, "search updates pins, not tile requests");

    // Synthetic event data specifically tests an unsafe-looking name,
    // same location, an omitted pin, the clipped edge and out-of-view
    // points. No synthetic result is mistaken for an actual search.
    const edge = [
      { name: "group", members: [{ name: "<img src=x onerror=alert(1)>", ...coordAt(0.02, 0.02) }] },
      { name: "同位置", members: [{ name: "同位置", ...coordAt(0.02, 0.02) }] },
      { name: "南東", members: [{ name: "南東", ...coordAt(0.98, 0.98) }] },
      { name: "外", members: [{ name: "外", ...coordAt(1.01, 0.5) }] },
    ];
    const synthetic = projectBasemapPins(planBasemapPins(edge).pins, pinTiles);
    assert.equal(synthetic.outside, 1);
    await groupsEvent(t.page, edge);
    const visibleSynthetic = synthetic.positioned.filter((pin) => rowAt(pin) !== 0);
    assert.deepEqual(visibleSynthetic.map((pin) => pin.index), [2]);
    for (const width of [320, 390, 1280]) {
      await t.page.setViewportSize({ width, height: 900 });
      await t.page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      await assertGeometry(t, visibleSynthetic);
    }
    const pinNote = t.page.locator("#basemap-pins-status");
    assert.match(await pinNote.textContent(), /区画の2件はピンなし/);
    assert.match(await pinNote.textContent(), /外にある1件は端に寄せず/);
    assert.equal((await t.counter()).count, initialCount);
    await t.retry.click();
    await t.waitStatus("背景地図を表示しています");
    await assertGeometry(t, synthetic.positioned);
    assert.equal((await t.counter()).count, initialCount + 1);
    assert.match(await pinNote.textContent(), /3件表示/);
    assert.doesNotMatch(await pinNote.textContent(), /区画の2件/);
    // A results-filter change clears the actual list and overlays,
    // but still must not request another tile.
    await t.page.locator("#limit").selectOption("10");
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
    assert.equal(await t.page.locator("#results > li").count(), 0);
    assert.match(await pinNote.textContent(), /検索結果がまだない/);
    assert.equal((await t.counter()).count, initialCount + 1);
    // Missing change events cannot make newer groups appear on an old map.
    await t.page.evaluate(() => { document.getElementById("lat").value = "35.7000"; });
    await groupsEvent(t.page, edge);
    assert.equal(await t.grid.isVisible(), false);
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
    assert.equal((await t.counter()).count, initialCount + 1);
  });

  await scenario("all failed tiles, empty results, late retry, GPS and browse keep pins isolated", async (t) => {
    await t.page.clock.install();
    await t.choose();
    // A real search starts after the coordinate input has committed
    // its change event. Simulated search results must follow that
    // same ordering, rather than being invalidated by the next blur.
    await t.page.locator("#lon").blur();
    await t.page.waitForFunction(() => document.getElementById("basemap-show")?.disabled === false);
    const groups = [{ name: "施設", members: [{ name: "施設", ...coordAt(0.02, 0.02) }] }];
    await groupsEvent(t.page, groups);
    t.setTileAction((route) => send(route, "missing", 404, "text/plain"));
    await t.show.click();
    await t.waitStatus("背景地図を取得できませんでした");
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
    const pinNote = t.page.locator("#basemap-pins-status");
    assert.match(await pinNote.textContent(), /背景地図を取得できなかったため、ピンは表示していません/);
    await assertGeometry(t, []);
    const before = await t.counter();
    await groupsEvent(t.page, []);
    assert.match(await pinNote.textContent(), /検索条件に合う避難場所は一覧にありません/);
    await groupsEvent(t.page, groups);
    const gate = deferred();
    t.setTileAction(async (route) => { await gate.promise; return send(route); });
    await t.retry.first().click();
    await waitCount(t.page, before.count + 1);
    await groupsEvent(t.page, null);
    assert.match(await pinNote.textContent(), /検索結果がまだない/);
    gate.resolve();
    await t.drain();
    await t.waitStatus("一部を取得できませんでした");
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0, "late retry must not resurrect cleared pins");
    await groupsEvent(t.page, groups);
    assert.equal(await t.grid.locator(".basemap-pin").count(), 1);
    const currentCount = (await t.counter()).count;
    await t.page.locator("#geolocate").click();
    await t.waitStatus("座標が変わった");
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
    await t.page.evaluate(() => window.basemapMock.geo.success({
      coords: { latitude: 35.6895, longitude: 139.6917, accuracy: 20 },
    }));
    assert.equal((await t.counter()).count, currentCount);
    await t.page.clock.fastForward(2001);
    await t.show.click();
    // Reopening the same viewport does not license implicit retries
    // of the other previously failed cells. Only the one successful
    // explicit retry is now eligible for an ordinary fetch.
    await t.waitStatus("一部を取得できませんでした");
    assert.equal((await t.counter()).count, currentCount + 1);
    assert.equal(await t.grid.locator(":scope > img").count(), 1);
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0, "late GPS does not reuse old pins");
    await groupsEvent(t.page, groups);
    assert.equal(await t.grid.locator(".basemap-pin").count(), 1);
    const beforeBrowse = (await t.counter()).count;
    await t.page.locator("#browse-query").fill("市");
    await t.page.locator("#browse").click();
    await t.waitStatus("座標を使わない一覧に切り替えた");
    assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
    assert.equal((await t.counter()).count, beforeBrowse);
  });


  await scenario("explicit pan/zoom/reset stay in the bounded session; too-soon keeps the map", async (t) => {
    await t.page.clock.install();
    await t.choose();
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const controls = t.page.locator("#basemap-controls");
    assert.equal(await controls.isVisible(), true);
    assert.equal(await t.page.locator('[data-basemap-action="reset"]').isEnabled(), false);
    const home = (await t.counter()).count;
    // Counterexample: an immediate move must not fetch or remove the map.
    await t.page.locator('[data-basemap-action="pan-east"]').click();
    await t.waitStatus("切替間隔（2秒）");
    assert.equal((await t.counter()).count, home);
    assert.equal(await t.grid.isVisible(), true);
    const zoom16 = planBasemapTiles({ lat: 35.6895, lon: 139.6917, zoom: 16, widthPx: 512, heightPx: 384 }).length;
    await advance(t.page);
    await t.page.locator('[data-basemap-action="zoom-in"]').click();
    await waitCount(t.page, home + zoom16);
    await t.waitStatus("背景地図を表示しています");
    let calls = await t.page.evaluate(() => window.basemapMock.calls.map((c) => c.url));
    assert.ok(calls.slice(home).every((url) => url.includes("/pale/16/")));
    const eastCenter = shiftBasemapCenter({ lat: 35.6895, lon: 139.6917, zoom: 16, dxPx: 256, dyPx: 0 });
    const eastCount = planBasemapTiles({ ...eastCenter, zoom: 16, widthPx: 512, heightPx: 384 }).length;
    const beforeEast = (await t.counter()).count;
    await advance(t.page);
    await t.page.locator('[data-basemap-action="pan-east"]').click();
    await waitCount(t.page, beforeEast + eastCount);
    await t.waitStatus("背景地図を表示しています");
    calls = await t.page.evaluate(() => window.basemapMock.calls.map((c) => c.url));
    const xs = (urls) => urls.map((url) => Number(url.split("/").at(-2)));
    assert.ok(Math.min(...xs(calls.slice(beforeEast))) > Math.min(...xs(calls.slice(home, beforeEast))));
    const beforeReset = (await t.counter()).count;
    await advance(t.page);
    await t.page.locator('[data-basemap-action="reset"]').click();
    await waitCount(t.page, beforeReset + home);
    await t.waitStatus("背景地図を表示しています");
    calls = await t.page.evaluate(() => window.basemapMock.calls.map((c) => c.url));
    assert.ok(calls.slice(beforeReset).every((url) => url.includes("/pale/15/")));
    assert.equal(await t.page.locator('[data-basemap-action="reset"]').isEnabled(), false);
  });

  await scenario("late first retry interval refuses move without destroying the old display", async (t) => {
    await t.page.clock.install();
    await t.choose();
    t.setTileAction((route) => send(route, "missing", 404, "text/plain"));
    await t.show.click();
    await t.waitStatus("背景地図を取得できませんでした");
    const count = (await t.counter()).count;
    await advance(t.page);
    await t.show.click();
    await t.waitStatus("背景地図を取得できませんでした");
    assert.equal((await t.counter()).count, count, "prior failures are not retried by reopening");
    const groups = [{ name: "施設", members: [{ name: "施設", ...coordAt(0.02, 0.02) }] }];
    await groupsEvent(t.page, groups);
    await advance(t.page); // UI click age is now >2s, but retry starts next
    const gate = deferred();
    t.setTileAction(async (route) => { await gate.promise; return send(route); });
    await t.retry.first().click();
    await waitCount(t.page, count + 1);
    const controls = t.page.locator("#basemap-controls button");
    const disabled = await controls.evaluateAll((buttons) => buttons.map((b) => b.disabled));
    const retries = await t.retry.count();
    const pinNote = await t.page.locator("#basemap-pins-status").textContent();
    try {
      await t.page.locator('[data-basemap-action="pan-east"]').click();
      await t.waitStatus("切替間隔（2秒）");
      assert.equal(await t.grid.isVisible(), true, "interval refusal must preserve the prior displayed rectangle");
      assert.equal(await t.close.isVisible(), true);
      assert.equal(await t.retry.count(), retries);
      assert.equal(await t.retry.first().isEnabled(), false);
      assert.deepEqual(await controls.evaluateAll((buttons) => buttons.map((b) => b.disabled)), disabled);
      assert.equal(await t.page.locator("#basemap-pins-status").textContent(), pinNote);
      assert.match(await t.readStatus(), /前の地図には未取得の区画/);
      assert.equal((await t.counter()).count, count + 1);
      assert.equal((await t.counter()).aborted, 0);
    } finally {
      gate.resolve();
    }
    await t.waitStatus("一部を取得できませんでした");
    assert.equal(await t.grid.locator(".basemap-pin").count(), 1, "the existing explicit retry can still finish");
    assert.equal((await t.counter()).count, count + 1);
  });

  await scenario("move reprojects existing pin numbers and releases every old tile URL", async (t) => {
    await t.page.clock.install();
    await t.choose();
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const groups = [
      { name: "西端", members: [{ name: "西端", ...coordAt(0.02, 0.5) }] },
      { name: "東端", members: [{ name: "東端", ...coordAt(0.98, 0.5) }] },
    ];
    const plan = planBasemapPins(groups);
    await groupsEvent(t.page, groups);
    await assertGeometry(t, projectBasemapPins(plan.pins, pinTiles).positioned);
    const oldUrls = await t.page.evaluate(() => [...window.basemapMock.tracked]);
    const east = shiftBasemapCenter({ ...center, zoom: 15, dxPx: 256, dyPx: 0 });
    const eastTiles = planBasemapTiles({ ...east, zoom: 15, widthPx: 512, heightPx: 384 });
    const eastProjection = projectBasemapPins(plan.pins, eastTiles);
    assert.deepEqual(eastProjection.positioned.map((pin) => pin.index), [1]);
    const before = await t.counter();
    await t.page.locator('[data-basemap-action="pan-east"]').click();
    await t.waitStatus("切替間隔（2秒）");
    await assertGeometry(t, projectBasemapPins(plan.pins, pinTiles).positioned);
    assert.deepEqual(await t.counter(), before, "too-soon move preserves pins and all live URLs");
    await advance(t.page);
    await t.page.locator('[data-basemap-action="pan-east"]').click();
    await waitCount(t.page, before.count + eastTiles.length);
    await t.waitStatus("背景地図を表示しています");
    await assertGeometry(t, eastProjection.positioned, eastTiles);
    assert.match(await t.page.locator("#basemap-pins-status").textContent(), /外にある1件/);
    assert.deepEqual(await t.page.evaluate(() => [document.getElementById("lat").value,
      document.getElementById("lon").value]), ["35.6895", "139.6917"]);
    const after = await t.counter();
    assert.equal(after.count, before.count + eastTiles.length);
    assert.equal(after.revoked - before.revoked, oldUrls.length);
    assert.equal(after.live, eastTiles.length);
    const newUrls = await t.page.evaluate(() => [...window.basemapMock.tracked]);
    assert.ok(newUrls.every((url) => !oldUrls.includes(url)));
    assert.ok(t.external.every((url) => TILE.test(url)));
  });

  await scenario("accepted move ignores late prior retry without leaving stale pins or URLs", async (t) => {
    await t.page.clock.install();
    await t.choose();
    let firstFailure = true;
    t.setTileAction((route) => {
      if (firstFailure && route.request().url() === basemapTileUrl(pinTiles[0])) {
        firstFailure = false;
        return send(route, "missing", 404, "text/plain");
      }
      return send(route);
    });
    await t.show.click();
    await t.waitStatus("一部を取得できませんでした");
    const groups = [{ name: "施設", members: [{ name: "施設", ...center }] }];
    const plan = planBasemapPins(groups);
    await groupsEvent(t.page, groups);
    const before = await t.counter();
    const gate = deferred();
    await t.page.evaluate(() => { window.basemapMock.ignoresAbort = true; });
    t.setTileAction(async (route) => { await gate.promise; return send(route); });
    await t.retry.first().click();
    await waitCount(t.page, before.count + 1);
    t.setTileAction((route) => send(route));
    const next = planBasemapTiles({ ...center, zoom: 16, widthPx: 512, heightPx: 384 });
    let rendered;
    try {
      await advance(t.page);
      await t.page.locator('[data-basemap-action="zoom-in"]').click();
      await waitCount(t.page, before.count + 1 + next.length);
      await t.waitStatus("背景地図を表示しています");
      await assertGeometry(t, projectBasemapPins(plan.pins, next).positioned, next);
      rendered = await t.counter();
      assert.equal(rendered.live, next.length);
      assert.equal(rendered.creates - before.creates, next.length);
      assert.equal(rendered.revoked - before.revoked, before.live);
    } finally {
      gate.resolve();
    }
    await t.page.waitForFunction(() => window.basemapMock.networkPending === 0);
    const after = await t.counter();
    assert.deepEqual(after, rendered);
    assert.ok(await t.page.evaluate(() => window.basemapMock.networkPeak <= 2));
    await assertGeometry(t, projectBasemapPins(plan.pins, next).positioned, next);
  });

  for (const action of ["close", "coordinates"]) {
    await scenario("move in-flight " + action + " discards late results and URLs", async (t) => {
      await t.page.clock.install();
      await t.choose();
      await t.show.click();
      await t.waitStatus("背景地図を表示しています");
      await groupsEvent(t.page, [{ name: "施設", members: [{ name: "施設", ...center }] }]);
      const before = await t.counter();
      const gate = deferred();
      await t.page.evaluate(() => { window.basemapMock.ignoresAbort = true; });
      t.setTileAction(async (route) => { await gate.promise; return send(route); });
      await advance(t.page);
      await t.page.locator('[data-basemap-action="zoom-in"]').click();
      await waitCount(t.page, before.count + 2);
      try {
        assert.match(await t.readStatus(), /前の取得結果を表示中/);
        assert.equal(await t.grid.isVisible(), true);
        assert.equal(await t.close.isVisible(), true);
        if (action === "close") await t.close.click();
        else await t.choose("35.7000");
        assert.equal(await t.grid.isVisible(), false);
        assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
        assert.equal((await t.counter()).live, 0);
      } finally {
        gate.resolve();
      }
      await t.page.waitForFunction(() => window.basemapMock.networkPending === 0);
      const after = await t.counter();
      assert.equal(after.count, before.count + 2);
      assert.equal(after.creates, before.creates);
      assert.equal(after.revoked - before.revoked, before.live);
      assert.equal(after.live, 0);
      assert.equal(await t.grid.isVisible(), false);
      assert.equal(await t.grid.locator(".basemap-pin").count(), 0);
      assert.ok(await t.page.evaluate(() => window.basemapMock.networkPeak <= 2));
    });
  }

  for (const bound of [12, 18]) {
    await scenario("zoom bound " + bound + " disables further movement without sending", async (t) => {
      await t.page.clock.install();
      await t.choose();
      await t.show.click();
      await t.waitStatus("背景地図を表示しています");
      const action = bound === 12 ? "zoom-out" : "zoom-in";
      const button = t.page.locator('[data-basemap-action="' + action + '"]');
      for (let zoom = 15; zoom !== bound;) {
        zoom += bound === 12 ? -1 : 1;
        const expected = planBasemapTiles({ ...center, zoom, widthPx: 512, heightPx: 384 });
        const before = (await t.counter()).count;
        await advance(t.page);
        await button.click();
        await waitCount(t.page, before + expected.length);
        await t.waitStatus("背景地図を表示しています");
        assert.equal((await t.counter()).count, before + expected.length);
        const calls = await t.page.evaluate(() => window.basemapMock.calls.map((c) => c.url));
        assert.deepEqual(calls.slice(before).sort(), expected.map(basemapTileUrl).sort());
      }
      assert.equal(await button.isEnabled(), false);
      const count = (await t.counter()).count;
      await advance(t.page);
      await button.evaluate((el) => el.click());
      assert.equal((await t.counter()).count, count);
      assert.equal(await t.grid.isVisible(), true);
      assert.ok((await t.page.locator("#basemap-controls button").evaluateAll((els) =>
        els.every((el) => el.getAttribute("aria-describedby") === "basemap-disclosure"))));
    });
  }

  await scenario("world edge refuses east move without changing displayed grid", async (t) => {
    await t.page.clock.install();
    await t.choose("0", "179.9999");
    await t.show.click();
    await t.waitStatus("背景地図を表示しています");
    const before = await t.counter();
    await advance(t.page);
    await t.page.locator('[data-basemap-action="pan-east"]').click();
    await t.waitStatus("その方向へは地図を移動できません");
    assert.equal(await t.grid.isVisible(), true);
    assert.deepEqual(await t.counter(), before);
  });

  for (const profile of ["full", "limited"]) {
    await scenario(profile + ": explicit moves share 64-start page cap and at most two in-flight requests", async (t) => {
      await t.page.clock.install();
      await t.choose();
      await t.show.click();
      await t.waitStatus("背景地図を表示しています");
      const east = t.page.locator('[data-basemap-action="pan-east"]');
      for (let i = 0; i < 16 && (await t.counter()).count < 64; i += 1) {
        const before = (await t.counter()).count;
        await advance(t.page);
        await east.click();
        await t.page.waitForFunction(() => !document.getElementById("basemap-status").textContent.includes("取得しています…"));
        const count = (await t.counter()).count;
        assert.ok(count > before && count <= 64 && count - before <= 12);
      }
      const before = await t.counter();
      assert.equal(before.count, 64);
      await advance(t.page);
      await east.click();
      await t.waitStatus("取得上限に達したため");
      assert.deepEqual(await t.counter(), before);
      assert.equal(await t.grid.isVisible(), true);
      assert.ok(await t.page.evaluate(() => window.basemapMock.networkPeak <= 2));
      assert.ok(t.external.every((url) => TILE.test(url)));
    }, { profile });
  }

  await scenario("shelters-only has basemap assets, minimal CSP, and no pre-action external requests", async (t) => {
    assert.equal(await t.show.count(), 1);
    assert.equal(await t.page.locator('link[href="basemap.css"]').count(), 1);
    const csp = await t.page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    assert.match(csp, /connect-src 'self' https:\/\/cyberjapandata\.gsi\.go\.jp; img-src 'self' data: blob:;/);
    assert.doesNotMatch(csp, /geocode\.csis|disaportaldata/);
    const statuses = await t.page.evaluate(() => Promise.all(
      ["basemap.js", "basemap-ui.js", "basemap.css", "vendor/leaflet-1.9.4/leaflet.js"]
        .map((file) => fetch(file).then((response) => response.status)),
    ));
    assert.deepEqual(statuses, [200, 200, 200, 200]);
    assert.deepEqual(t.external, []);
  }, { profile: "limited" });

  for (const profile of ["full", "limited"]) {
    await scenario(profile + ": real Leaflet, decoded tile overlays, actual result pins, partial failure and close; offline never fetches", async (t) => {
      assert.equal(await t.page.title(), "避難場所検索（オフライン） | safety-kit-jp");
      if (profile === "limited") {
        for (const selector of ["#address", "#geocode", "#hazard", "#hazard-status", "#pet-only"]) {
          assert.equal(await t.page.locator(selector).count(), 0, selector);
        }
      }
      await t.page.clock.install();
      await t.page.evaluate(() => {
        const createMap = window.L.map;
        window.L.map = (...args) => (window.qaLeafletMap = createMap(...args));
        window.addEventListener("basemap-results-changed", (event) => {
          window.testGroups = event.detail?.groups;
        });
      });
      assert.equal(await t.page.evaluate(() => window.L.version), "1.9.4");
      await t.page.locator("#geolocate").click();
      await t.page.evaluate(() => window.basemapMock.geo.success({
        coords: { latitude: 35.6895, longitude: 139.6917, accuracy: 20 },
      }));
      await t.page.waitForFunction(() => document.getElementById("lat")?.value === "35.689500");
      await t.page.locator("#prefecture").selectOption("13");
      await t.page.locator("#search").click();
      await t.page.waitForFunction(() => window.testGroups?.length > 0);
      const actual = await t.page.locator("#results > li").allTextContents();
      const actualPins = planBasemapPins(await t.page.evaluate(() => window.testGroups)).pins;
      assert.ok(actual.length > 0 && actualPins.length > 0);
      assert.deepEqual(t.external, []);
      const all = new Set(pinTiles.map(basemapTileUrl));
      const checkPlacement = async (available) => {
        assert.equal(await t.grid.evaluate((node) => node.classList.contains("leaflet-container")), true);
        assert.equal(await t.grid.locator(".basemap-pin, .basemap-missing").count(), 0);
        const tiles = t.grid.locator("img.leaflet-image-layer");
        assert.equal(await tiles.count(), available.size);
        assert.ok(await tiles.evaluateAll(async (tiles) => {
          await Promise.all(tiles.map((img) => img.decode()));
          return tiles.every((img) => img.naturalWidth === 256 && img.naturalHeight === 256 &&
            img.src.startsWith("blob:") && img.width > 0 && img.height > 0);
        }));
        const columns = new Set(pinTiles.map(({ x }) => x)).size;
        const rows = new Set(pinTiles.map(({ y }) => y)).size;
        const expected = projectBasemapPins(actualPins, pinTiles).positioned.filter((pin) => {
          const tile = pinTiles[Math.floor(pin.top * rows) * columns + Math.floor(pin.left * columns)];
          return tile && available.has(basemapTileUrl(tile));
        });
        assert.ok(expected.length > 0);
        const observed = await t.grid.locator(".basemap-pin-leaflet").evaluateAll((markers, pins) => {
          const root = document.getElementById("basemap-view").getBoundingClientRect();
          const map = window.qaLeafletMap;
          return markers.map((marker) => {
            const pin = pins.find(({ index }) => String(index + 1) === marker.textContent);
            if (!pin) return false;
            const box = marker.getBoundingClientRect();
            const { x, y } = map.latLngToContainerPoint([pin.lat, pin.lon]);
            return [marker.textContent, marker.title,
              Math.abs(box.x + box.width / 2 - root.x - x) <= 2 &&
              Math.abs(box.y + box.height / 2 - root.y - y) <= 2];
          });
        }, expected);
        assert.deepEqual(observed, expected.map(({ index, name }) => [String(index + 1), (index + 1) + ". " + name, true]));
      };
      await t.show.click();
      await t.waitStatus("背景地図を表示しています。");
      assert.doesNotMatch(await t.readStatus(), /開発版/);
      await checkPlacement(all);
      assert.ok(await t.page.evaluate(() => window.basemapMock.decoded > 0));
      const full = await t.counter();
      assert.ok(full.creates > 0 && full.creates === full.live && full.count <= 12);
      const firstUrl = basemapTileUrl(pinTiles[0]);
      t.setTileAction((route) => route.request().url() === firstUrl
        ? send(route, "missing", 404, "text/plain") : send(route));
      await advance(t.page);
      await t.show.click();
      await t.waitStatus("背景地図の一部を取得できませんでした。");
      assert.equal(await t.grid.locator(".basemap-missing-label").count(), 1);
      const subset = new Set(all);
      subset.delete(firstUrl);
      await checkPlacement(subset);
      const partial = await t.counter();
      assert.ok(partial.count - full.count <= 12);
      await t.close.click();
      assert.equal(await t.grid.isVisible(), false);
      const closed = await t.counter();
      assert.equal(closed.live, 0);
      assert.equal(closed.revoked, closed.creates);
      assert.equal(await t.page.evaluate(() => document.activeElement.id), "basemap-show");
      assert.deepEqual(await t.page.locator("#results > li").allTextContents(), actual);
      await advance(t.page);
      await t.context.setOffline(true);
      await t.show.click();
      await t.waitStatus("オフライン");
      await t.context.setOffline(false);
      assert.equal((await t.counter()).count, closed.count);
      assert.equal(await t.grid.isVisible(), false);
      assert.ok(t.external.length > 0 && t.external.every((url) => TILE.test(url)));
      const calls = await t.page.evaluate(() => window.basemapMock.calls);
      for (const { url, ...options } of calls) {
        assert.match(url, TILE);
        assert.deepEqual(options, { credentials: "omit", mode: "cors", redirect: "error",
          cache: "no-store", referrerPolicy: "no-referrer" });
      }
    }, { profile, leaflet: true });
  }

  await scenario("public: deliberate Leaflet outage falls back to grid with decoded tiles and real result pins", async (t) => {
    assert.equal(await t.page.evaluate(() => typeof window.L), "undefined");
    assert.deepEqual(t.external, []);
    await t.choose();
    await t.page.locator("#prefecture").selectOption("13");
    await t.page.locator("#search").click();
    await t.page.locator("#results > li").first().waitFor();
    assert.deepEqual(t.external, []);
    await t.show.click();
    await t.waitStatus("背景地図を表示しています。");
    assert.equal(await t.grid.evaluate((node) => node.classList.contains("leaflet-container")), false);
    assert.equal(await t.grid.locator(".basemap-pin-leaflet").count(), 0);
    await t.grid.locator(".basemap-pin").first().waitFor();
    assert.ok(await t.grid.locator("img").first().evaluate(async (img) => {
      await img.decode();
      return img.naturalWidth === 256 && img.naturalHeight === 256 && img.src.startsWith("blob:");
    }));
    assert.ok(t.external.length > 0 && t.external.every((url) => TILE.test(url)));
    await t.close.click();
    assert.equal((await t.counter()).live, 0);
  }, { profile: "limited" });

  if (roots.length === 5) {
    const mapFiles = ["basemap-ui.js", "basemap.css", "basemap.js",
      "vendor/leaflet-1.9.4/leaflet.js", "vendor/leaflet-1.9.4/leaflet.css"];
    const baseFiles = ["", "app.js", "icons/icon-192.png", "icons/icon-512.png", "icons/icon.svg",
      "index.html", "logic.js", "manifest.webmanifest", "style.css"].sort();
    const mapShellFiles = [...baseFiles, ...mapFiles].sort();
    const readActivatedShell = (page, prefix, version, previous) => page.evaluate(async ({
      prefix, version, previous,
    }) => {
      const current = prefix + "-shell-v" + version;
      const old = previous && prefix + "-shell-v" + previous;
      const deadline = performance.now() + 12000;
      while (performance.now() < deadline) {
        const controller = navigator.serviceWorker.controller;
        const names = await caches.keys();
        if (controller?.state === "activated" && names.includes(current) &&
            (!old || (window.upgradedWorker && !names.includes(old)))) {
          const scope = (await navigator.serviceWorker.getRegistration()).scope;
          const requests = await (await caches.open(current)).keys();
          return requests.map((request) => {
            if (!request.url.startsWith(scope)) throw new Error("Unexpected shell scope");
            return request.url.slice(scope.length);
          }).sort();
        }
        await new Promise((ready) => setTimeout(ready, 25));
      }
      throw new Error("Activated shell version was not observed: " + version);
    }, { prefix, version, previous });

    const switchShell = async (page, newRoot) => {
      upgradeRoot = newRoot;
      await page.evaluate(async () => {
        window.upgradedWorker = false;
        navigator.serviceWorker.addEventListener("controllerchange", () => {
          window.upgradedWorker = true;
        }, { once: true });
        const registration = await navigator.serviceWorker.getRegistration();
        await registration.update();
      });
    };
    const cachedPrefecture = (page, prefix) => page.evaluate(async ({ prefix, path }) => {
      const response = await caches.match(path, { cacheName: prefix + "-data-v1" });
      if (!response?.ok) return null;
      const bytes = await response.arrayBuffer();
      return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    }, { prefix, path: savedPrefectureBundlePath("13") });
    const loadPrefecture = async (t, prefix) => {
      await t.page.locator("#prefecture").selectOption("13");
      await t.page.locator("#load-data").click();
      await t.page.waitForFunction(() => document.getElementById("data-status").textContent.includes("端末に保存しました"));
      const saved = await cachedPrefecture(t.page, prefix);
      assert.equal(saved?.length, 32, "the app must have actually saved a validated prefecture bundle");
      return saved;
    };
    const offlineSearch = async (t, prefix, expectedData, basemap) => {
      const start = localRequests.length;
      await t.context.setOffline(true);
      assert.equal((await t.page.reload())?.fromServiceWorker(), true);
      await t.choose();
      await t.page.locator("#prefecture").selectOption("13");
      await t.page.locator("#search").click();
      await t.page.locator("#results > li").first().waitFor();
      assert.deepEqual(await cachedPrefecture(t.page, prefix), expectedData);
      if (basemap) {
        await t.show.click();
        await t.waitStatus("オフライン");
      } else {
        assert.equal(await t.show.count(), 0);
      }
      assert.equal((await t.counter()).count, 0);
      assert.deepEqual(t.external, []);
      assert.deepEqual(localRequests.slice(start), [], "offline reload/search requires no network");
    };
    const assertNoPrefectureRefetch = (start) => assert.ok(
      localRequests.slice(start).every((url) => !/\/data\/(?:v2\/)?13\.json$/.test(url)),
      "worker switch must not fetch saved prefecture data");

    upgradeRoot = roots[2];
    await scenario("full v94 to v95 actual worker migration, retained prefecture and offline search", async (t) => {
      const prefix = "safety-kit-jp";
      assert.deepEqual(await readActivatedShell(t.page, prefix, 94), mapShellFiles);
      const saved = await loadPrefecture(t, prefix);
      const start = localRequests.length;
      await switchShell(t.page, roots[0]);
      assert.deepEqual(await readActivatedShell(t.page, prefix, 95, 94), mapShellFiles);
      assertNoPrefectureRefetch(start);
      await offlineSearch(t, prefix, saved, true);
    }, { profile: "upgrade", serviceWorkers: "allow" });

    upgradeRoot = roots[3];
    await scenario("public v87 to v88 and safe no-map v89 rollback keep saved data and offline search", async (t) => {
      const prefix = "safety-kit-shelters";
      assert.deepEqual(await readActivatedShell(t.page, prefix, 87), baseFiles);
      assert.equal(await t.show.count(), 0);
      const saved = await loadPrefecture(t, prefix);
      let start = localRequests.length;
      await switchShell(t.page, roots[1]);
      assert.deepEqual(await readActivatedShell(t.page, prefix, 88, 87), mapShellFiles);
      assertNoPrefectureRefetch(start);
      await offlineSearch(t, prefix, saved, true);
      await t.context.setOffline(false);
      start = localRequests.length;
      await switchShell(t.page, roots[4]);
      assert.deepEqual(await readActivatedShell(t.page, prefix, 89, 88), baseFiles);
      assertNoPrefectureRefetch(start);
      await offlineSearch(t, prefix, saved, false);
      const csp = await t.page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
      assert.match(csp, /connect-src 'self'; img-src 'self' data:;/);
      assert.doesNotMatch(csp, /blob:|cyberjapandata/);
      await t.page.locator("#geolocate").click();
      await t.page.evaluate(() => window.basemapMock.geo.success({
        coords: { latitude: 35.6895, longitude: 139.6917, accuracy: 20 },
      }));
      await t.page.waitForFunction(() => document.getElementById("lat")?.value === "35.689500");
      assert.deepEqual(t.external, []);
    }, { profile: "upgrade", serviceWorkers: "allow" });
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
