import assert from "node:assert/strict";
import { test } from "node:test";

class Element {
  value = "";
  textContent = "";
  hidden = true;
  childElementCount = 0;
  events = new Map();
  classList = { toggle() {} };
  append() {}
  replaceChildren() { this.childElementCount = 0; }
  focus() { this.focused = true; }
  addEventListener(type, handler) { this.events.set(type, handler); }
  async emit(type) { return this.events.get(type)?.(); }
}

test("GPS requires renewed prefecture selection without deleting the saved choice", async () => {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const key = "safety-kit-shelters:prefecture";
  const storage = new Map([[key, "01"]]);
  const requests = [];
  let gps;
  globalThis.document = {
    documentElement: { dataset: { profile: "shelters-only" } },
    getElementById: el,
    createElement: () => new Element(),
  };
  globalThis.window = { addEventListener() {} };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    onLine: true,
    geolocation: { getCurrentPosition(success, error) { gps = { success, error }; } },
  } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  } });
  globalThis.fetch = async (url) => { requests.push(url); return { ok: false, status: 404 }; };

  await import("../public/app.js");
  assert.equal(el("prefecture").value, "01");
  await el("geolocate").emit("click");
  gps.error({ code: 1 });
  assert.equal(el("prefecture").value, "01");
  assert.match(el("geo-status").textContent, /許可がありません/);

  await el("geolocate").emit("click");
  const staleGps = gps;
  el("lat").value = "34.2";
  await el("lat").emit("input");
  staleGps.success({ coords: { latitude: 43, longitude: 141, accuracy: 10 } });
  staleGps.error({ code: 1 });
  assert.equal(el("lat").value, "34.2");
  assert.equal(el("prefecture").value, "01");
  assert.equal(el("geo-status").textContent, "");

  await el("geolocate").emit("click");
  const previousGps = gps;
  await el("geolocate").emit("click");
  previousGps.success({ coords: { latitude: 43, longitude: 141, accuracy: 10 } });
  assert.equal(el("lat").value, "34.2");

  el("results").childElementCount = 1;
  await el("geolocate").emit("click");
  gps.success({ coords: { latitude: 35.4657, longitude: 139.6223, accuracy: 20 } });
  assert.equal(el("lat").value, "35.465700");
  assert.equal(el("lon").value, "139.622300");
  assert.equal(el("prefecture").value, "");
  assert.equal(storage.get(key), "01");
  assert.equal(el("results").childElementCount, 0);
  assert.match(el("geo-status").textContent, /都道府県を選んで/);

  await el("search").emit("click");
  await el("load-data").emit("click");
  await el("refresh-data").emit("click");
  assert.match(el("search-status").textContent, /都道府県を選択/);
  assert.match(el("data-status").textContent, /都道府県を選択/);
  assert.match(el("refresh-status").textContent, /都道府県を選択/);
  assert.equal(el("prefecture").focused, true);
  assert.deepEqual(requests, ["data/manifest.json"]);

  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  assert.equal(storage.get(key), "14");
  await el("search").emit("click");
  assert.ok(requests.some((url) => String(url).includes("data/14.json")));
  assert.ok(!requests.some((url) => String(url).includes("data/01.json")));
});
