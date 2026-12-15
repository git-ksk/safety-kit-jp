import assert from "node:assert/strict";
import { test } from "node:test";

// C2 オフライン準備と鮮度 (slice 1): the nationwide manifest date and
// the actually-loaded prefecture date are separate fields with
// separate state. A late startup manifest success/failure must not
// erase the loaded prefecture's >30-day stale warning, and switching
// prefecture must not leave the previous prefecture's date presented
// as the selected one's.
class Element {
  value = "";
  textContent = "";
  hidden = true;
  childElementCount = 0;
  children = [];
  events = new Map();
  classList = { toggle() {} };
  focus() {};
  append(...nodes) { this.children.push(...nodes); this.childElementCount = this.children.length; }
  replaceChildren(...nodes) { this.children = [...nodes]; this.childElementCount = this.children.length; }
  addEventListener(type, handler) { this.events.set(type, handler); }
  async emit(type) { return this.events.get(type)?.(); }
}

function setup(manifestFetch) {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const storage = new Map([["safety-kit-shelters:prefecture", "14"]]);
  globalThis.document = {
    documentElement: { dataset: { profile: "shelters-only" } },
    getElementById: el,
    createElement: () => new Element(),
    createTextNode: (text) => ({ textContent: text }),
  };
  const staleSaved = {
    prefecture: "神奈川県", code: "14", retrievedAt: "2005-01-01T00:00:00Z",
    rowFormatVersion: 2,
    rows: [[1, "試験避難所", "試験住所", 35.46, 139.62, 0, "試験市", "fixture", "", "", ""]],
  };
  const fakeCache = {
    match: async (path) =>
      path === "data/v2/14.json" ? Response.json(staleSaved) : undefined,
    put: async () => {},
    delete: async () => false,
  };
  const fakeCaches = {
    open: async () => fakeCache,
    match: async (path) => fakeCache.match(path),
  };
  globalThis.window = { addEventListener() {}, caches: fakeCaches };
  globalThis.caches = fakeCaches;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { onLine: true },
  });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  } });
  globalThis.fetch = manifestFetch;
  return el;
}

test("late manifest success does not erase the loaded prefecture stale warning", async () => {
  let releaseManifest;
  const el = setup((url) => {
    assert.match(String(url), /manifest\.json/);
    return new Promise((resolve) => { releaseManifest = resolve; });
  });
  await import("../public/app.js");
  assert.equal(el("prefecture").value, "14");

  // Load the stale saved prefecture while the manifest is in flight.
  await el("load-data").emit("click");
  assert.match(el("prefecture-data-date").textContent, /神奈川県データの取得日: 2005-01-01/);
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);
  assert.equal(el("manifest-date").textContent, "");

  // The manifest arrives late with a fresh date: separate field only.
  releaseManifest(Response.json({
    source: { attribution: "試験" }, retrievedAt: "2026-12-15T00:00:00Z",
    rowFormatVersion: 2, counts: { emergency: 1, shelter: 1 },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(el("manifest-date").textContent, /manifest の取得日: 2026-12-15/);
  assert.match(el("prefecture-data-date").textContent, /2005-01-01/);
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);

  // Switching prefecture: the previous date is not the selected one's.
  el("prefecture").value = "01";
  await el("prefecture").emit("change");
  assert.match(el("prefecture-data-date").textContent, /北海道データの取得日: 不明/);
  assert.doesNotMatch(el("prefecture-data-date").textContent, /2005-01-01|神奈川県/);
  assert.match(el("manifest-date").textContent, /2026-12-15/);

  // Switching back restores the loaded prefecture's own warning.
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  assert.match(el("prefecture-data-date").textContent, /神奈川県データの取得日: 2005-01-01/);
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);

  // GPS success resets the selection programmatically, without firing change.
  const manifestBeforeGps = el("manifest-date").textContent;
  navigator.geolocation = {
    getCurrentPosition(onSuccess) {
      onSuccess({ coords: { latitude: 43.06, longitude: 141.35, accuracy: 10 } });
    },
  };
  await el("geolocate").emit("click");
  assert.equal(el("prefecture").value, "");
  assert.match(el("prefecture-data-date").textContent, /都道府県.*取得日: 不明/);
  assert.doesNotMatch(el("prefecture-data-date").textContent, /2005-01-01|神奈川県|30日より前/);
  assert.equal(el("manifest-date").textContent, manifestBeforeGps);
});

test("late manifest failure does not erase the loaded prefecture stale warning", async () => {
  let rejectManifest;
  const el = setup((url) => {
    if (String(url).includes("data/v2/manifest.json")) {
      return new Promise((_resolve, reject) => { rejectManifest = reject; });
    }
    return Promise.reject(new Error("offline"));
  });
  await import("../public/app.js?manifest-failure=1");
  await el("load-data").emit("click");
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);

  rejectManifest(new Error("offline"));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(el("manifest-date").textContent, /manifest の取得日: 不明/);
  assert.match(el("prefecture-data-date").textContent, /神奈川県データの取得日: 2005-01-01/);
  assert.match(el("prefecture-data-date").textContent, /30日より前のデータです/);
});
