#!/usr/bin/env node
// Optional real-browser regression. Serve the isolated build on the permitted
// loopback origin first. Playwright is not required for stock npm test.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(resolve("package.json"));
const { chromium } = require("playwright");
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
const origin = "http://127.0.0.1:48319";
const browser = await chromium.launch({ executablePath });
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(() => {
    window.postalSmoke = { fetches: 0, storageWrites: 0, geo: 0, geocodeClicks: 0 };
    const diagnostic = window.postalSmoke;
    const originalFetch = window.fetch.bind(window);
    window.fetch = (...args) => { diagnostic.fetches++; return originalFetch(...args); };
    const put = Storage.prototype.setItem;
    Storage.prototype.setItem = function (...args) { diagnostic.storageWrites++; return put.apply(this, args); };
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition = () => { diagnostic.geo++; };
    }
    document.addEventListener("click", (event) => {
      if (event.target.closest("#geocode")) diagnostic.geocodeClicks++;
    }, true);
  });
  const requests = [];
  const errors = [];
  context.on("request", (request) => requests.push(request.url()));
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/", { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("postal-assist")?.hidden === false);
  const cases = await page.evaluate(async () => {
    const { sample } = await import("./postal-sample.mjs");
    const groups = Object.entries(sample.entries);
    return {
      single: groups.find(([, v]) => v.length === 1),
      multiple: groups.find(([, v]) => v.length > 1),
    };
  });
  assert.ok(cases.single && cases.multiple, "trial fixture should contain one and multiple matches");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 15000 });
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("postal-assist")?.hidden === false && !navigator.onLine);
  const snapshot = () => page.evaluate(() => ({ ...window.postalSmoke }));
  const before = await snapshot();
  const requestsBefore = requests.length;
  const postal = page.locator("#postal-assist-code");
  const address = page.locator("#address");
  const buttons = page.locator("#postal-assist-candidates button");
  await page.locator("#postal-assist > summary").click();
  await postal.fill(cases.single[0]);
  assert.equal(await address.inputValue(), "");
  assert.equal(await buttons.count(), 1);
  await postal.fill(cases.multiple[0]);
  assert.equal(await address.inputValue(), "");
  assert.equal(await buttons.count(), cases.multiple[1].length);
  await postal.press("Enter"); // no default action in the input itself
  assert.equal(await address.inputValue(), "");
  await postal.press("Tab");
  await page.keyboard.press("Enter");
  assert.equal(await address.inputValue(), cases.multiple[1][0]);
  assert.equal(await address.evaluate(el => el.ownerDocument.activeElement === el), true);
  const detailed = cases.multiple[1][0] + "12番3号";
  await address.fill(detailed);
  await postal.fill(cases.single[0]);
  assert.equal(await buttons.count(), 0);
  assert.equal(await address.inputValue(), detailed);
  assert.match(await page.locator("#postal-assist-status").textContent(), /変更しません/);
  assert.deepEqual(await snapshot(), before, "postal interactions must not fetch, store, geolocate or search");
  assert.deepEqual(requests.slice(requestsBefore), [], "postal interactions generated network requests");
  await page.locator("#geocode").click();
  assert.match(await page.locator("#geocode-status").textContent(), /オフラインのため住所検索は使えません/);
  assert.equal((await snapshot()).fetches, before.fetches, "explicit offline address search attempted to send data");
  assert.deepEqual(errors, [], "unexpected browser error");
  assert.deepEqual(requests.filter(url => !url.startsWith(origin + "/")), [], "trial navigated off-origin");
  console.log("Offline cold reload and mobile-width postal/keyboard/manual-address flow passed; zero interaction requests.");
} finally {
  await browser.close();
}
