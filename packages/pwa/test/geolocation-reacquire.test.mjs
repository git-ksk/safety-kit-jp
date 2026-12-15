import assert from "node:assert/strict";
import { test } from "node:test";

// C1 現在地再取得: starting a re-acquire invalidates the old GPS
// coordinates, the displayed results and any in-flight search, so a
// denial / timeout / unavailable fix never silently falls back to
// where the user was before. The chosen prefecture (and its saved
// data) and the coordinate-free browse fallback stay available, and
// a late GPS answer after manual input, a manual search or a browse
// is discarded.
class Element {
  value = "";
  textContent = "";
  hidden = true;
  childElementCount = 0;
  children = [];
  events = new Map();
  classList = { toggle() {} };
  append(...nodes) { this.children.push(...nodes); this.childElementCount = this.children.length; }
  replaceChildren(...nodes) { this.children = [...nodes]; this.childElementCount = this.children.length; }
  focus() { this.focused = true; }
  addEventListener(type, handler) { this.events.set(type, handler); }
  async emit(type) { return this.events.get(type)?.(); }
}

test("re-acquiring clears old coordinates/results and never falls back to them", async () => {
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const storage = new Map([["safety-kit-shelters:prefecture", "14"]]);
  let gps;
  let gpsOptions;
  globalThis.document = {
    documentElement: { dataset: { profile: "shelters-only" } },
    getElementById: el,
    createElement: () => new Element(),
    createTextNode: (text) => ({ textContent: text }),
  };
  globalThis.window = { addEventListener() {} };
  // Start with no Geolocation API at all (取得不可).
  const nav = { onLine: true };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: nav });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  } });
  globalThis.fetch = async () => ({ ok: false, status: 404 });

  await import("../public/app.js");
  assert.equal(el("prefecture").value, "14");

  // Unsupported browser: old coordinates/results are still cleared,
  // the prefecture choice stays for the browse fallback.
  el("lat").value = "35.465700";
  el("lon").value = "139.622300";
  el("results").replaceChildren(new Element());
  await el("geolocate").emit("click");
  assert.equal(el("lat").value, "");
  assert.equal(el("lon").value, "");
  assert.equal(el("results").childElementCount, 0);
  assert.equal(el("prefecture").value, "14");
  assert.match(el("geo-status").textContent, /対応していません/);
  assert.match(el("geo-status").textContent, /古い現在地には戻しません/);
  assert.match(el("geo-status").textContent, /市区町村・施設名で一覧を見る/);

  nav.geolocation = {
    getCurrentPosition(success, error, options) {
      gps = { success, error };
      gpsOptions = options;
    },
  };

  // Success after moving, then re-acquire and get denied: the fix
  // from before the move must not come back.
  await el("geolocate").emit("click");
  assert.equal(gpsOptions.maximumAge, 0, "re-acquire must not reuse a cached fix");
  gps.success({ coords: { latitude: 35.4657, longitude: 139.6223, accuracy: 20 } });
  assert.equal(el("lat").value, "35.465700");
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  el("results").replaceChildren(new Element());
  el("hazard-results").replaceChildren(new Element());

  await el("geolocate").emit("click");
  // Cleared at the start of the re-acquire, before any answer.
  assert.equal(el("lat").value, "");
  assert.equal(el("lon").value, "");
  assert.equal(el("results").childElementCount, 0);
  assert.equal(el("hazard-results").childElementCount, 0);
  assert.equal(el("prefecture").value, "14", "saved prefecture stays for browsing");
  assert.match(el("geo-status").textContent, /前の座標と検索結果は消しました/);

  gps.error({ code: 1 });
  assert.equal(el("lat").value, "", "denial must not restore the old fix");
  assert.equal(el("lon").value, "");
  assert.equal(el("prefecture").value, "14");
  assert.match(el("geo-status").textContent, /許可がありません/);
  assert.match(el("geo-status").textContent, /古い現在地には戻していません/);
  assert.match(el("geo-status").textContent, /市区町村・施設名で一覧を見る/);

  // Timeout and unavailable behave the same.
  for (const [code, pattern] of [[3, /タイムアウト/], [2, /取得できませんでした/]]) {
    el("lat").value = "35.465700";
    el("lon").value = "139.622300";
    await el("geolocate").emit("click");
    assert.equal(el("lat").value, "");
    gps.error({ code });
    assert.equal(el("lat").value, "");
    assert.equal(el("lon").value, "");
    assert.match(el("geo-status").textContent, pattern);
    assert.match(el("geo-status").textContent, /古い現在地には戻していません/);
  }

  // An in-flight search is invalidated by the re-acquire: its late
  // failure must not overwrite the new fix or its status.
  el("lat").value = "35.465700";
  el("lon").value = "139.622300";
  el("prefecture").value = "14";
  let rejectFetch;
  globalThis.fetch = (url) => String(url).includes("manifest.json")
    ? new Promise((_resolve, reject) => { rejectFetch = reject; })
    : Promise.resolve({ ok: false, status: 404 });
  const inFlight = el("search").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof rejectFetch, "function");
  await el("geolocate").emit("click");
  gps.success({ coords: { latitude: 43.06, longitude: 141.35, accuracy: 10 } });
  assert.equal(el("lat").value, "43.060000");
  rejectFetch(new Error("古い検索の失敗"));
  await inFlight;
  assert.doesNotMatch(el("search-status").textContent, /古い検索の失敗/);
  assert.equal(el("lat").value, "43.060000");

  // A late GPS answer after a coordinate-free browse is discarded.
  el("prefecture").value = "14";
  await el("geolocate").emit("click");
  const staleAfterBrowse = gps;
  const browseData = {
    code: "14", prefecture: "神奈川県", retrievedAt: "2026-12-08T00:00:00Z",
    rows: [[1, "横浜市立試験小学校", "横浜市港北区1-1", 35.46, 139.62, 0, "横浜市", "fixture-1"]],
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes("data/v2/")) return new Response("nope", { status: 404 });
    const body = String(url).includes("manifest.json")
      ? { source: { attribution: "試験" }, retrievedAt: browseData.retrievedAt,
          prefectureCounts: { 神奈川県: 1 } }
      : browseData;
    return Response.json(body);
  };
  el("browse-query").value = "横浜市";
  await el("browse").emit("click");
  assert.match(el("results-summary").textContent, /距離不明の一覧/);
  staleAfterBrowse.success({ coords: { latitude: 43.06, longitude: 141.35, accuracy: 10 } });
  assert.equal(el("lat").value, "", "stale GPS must not overwrite the browse");
  assert.match(el("results-summary").textContent, /距離不明の一覧/);

  // A result-free summary and a validation error still belong to the
  // previous browse, even when there are no result rows to remove.
  el("browse-query").value = "存在しない施設";
  await el("browse").emit("click");
  assert.equal(el("results").childElementCount, 0);
  assert.match(el("results-summary").textContent, /見つかりませんでした/);
  el("browse-query").value = "";
  await el("browse").emit("click");
  assert.match(el("browse-status").textContent, /入力してください/);
  await el("geolocate").emit("click");
  assert.equal(el("results-summary").textContent, "");
  assert.equal(el("browse-status").textContent, "");
  gps.error({ code: 1 });
  assert.equal(el("results-summary").textContent, "");
  assert.equal(el("browse-status").textContent, "");

  // A late GPS answer after a manual search is discarded too.
  await el("geolocate").emit("click");
  const staleAfterSearch = gps;
  el("lat").value = "35.465700";
  el("lon").value = "139.622300";
  el("prefecture").value = "14";
  await el("search").emit("click");
  staleAfterSearch.success({ coords: { latitude: 43.06, longitude: 141.35, accuracy: 10 } });
  staleAfterSearch.error({ code: 1 });
  assert.equal(el("lat").value, "35.465700");
  assert.equal(el("lon").value, "139.622300");

  // The target coordinate is present in the hazard status while
  // fetches are pending, even though there are no result rows yet.
  const pendingHazard = [];
  globalThis.fetch = () => new Promise((resolve) => { pendingHazard.push(resolve); });
  const hazard = el("hazard").emit("click");
  assert.ok(pendingHazard.length > 0);
  assert.equal(el("hazard-results").childElementCount, 0);
  assert.match(el("hazard-status").textContent, /対象座標: 35\.465700/);
  await el("geolocate").emit("click");
  assert.equal(el("hazard-status").textContent, "");
  gps.error({ code: 3 });
  for (const respond of pendingHazard) respond({ status: 404 });
  await hazard;
  assert.equal(el("hazard-results").childElementCount, 0);
  assert.doesNotMatch(el("hazard-status").textContent, /対象座標/);
  assert.equal(el("hazard").disabled, false);

  // Start a search that will return valid data for a different
  // prefecture, then deny the GPS refresh before the data arrives.
  const another = { ...browseData, code: "13", prefecture: "東京都" };
  let releasePrefecture;
  globalThis.fetch = async (url) => {
    if (String(url).includes("data/v2/")) return new Response("nope", { status: 404 });
    if (String(url).includes("manifest.json")) {
      return Response.json({ source: { attribution: "試験" }, retrievedAt: another.retrievedAt,
        prefectureCounts: { 東京都: 1 } });
    }
    return new Promise((resolve) => { releasePrefecture = resolve; });
  };
  el("prefecture").value = "13";
  el("lat").value = "35.465700";
  el("lon").value = "139.622300";
  const slowSearch = el("search").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof releasePrefecture, "function");
  await el("geolocate").emit("click");
  gps.error({ code: 1 });
  releasePrefecture(Response.json(another));
  await slowSearch;
  assert.equal(el("results").childElementCount, 0);
  assert.equal(el("results-summary").textContent, "");
  assert.match(el("geo-status").textContent, /許可がありません/);
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return new Response("nope", { status: 404 }); };
  await el("search").emit("click");
  assert.equal(fetches, 0);
  assert.match(el("search-status").textContent, /緯度・経度を正しく入力/);
  assert.equal(el("lat").value, "");
  assert.equal(el("lon").value, "");
});
