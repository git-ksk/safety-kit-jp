import assert from "node:assert/strict";
import { test } from "node:test";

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
    createTextNode: (text) => ({ textContent: text }),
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
  // Offline readiness (PWA-UX-2): with no Cache Storage / service
  // worker in this harness, both the app shell and the prefecture
  // data must be reported separately as unconfirmed, never usable.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(el("offline-shell-status").textContent, /アプリ本体：保存状態を確認できませんでした/);
  assert.match(el("offline-shell-status").textContent, /利用できるとは断定しません/);
  assert.match(el("offline-data-status").textContent, /県データ：保存済み 0件、未保存 0件、確認不能 47件/);
  assert.match(el("offline-data-status").textContent, /選択中の北海道は確認不能です/);
  // Denied: the previous prefecture choice stays selected and the
  // coordinate-free browse fallback is explained.
  await el("geolocate").emit("click");
  gps.error({ code: 1 });
  assert.equal(el("prefecture").value, "01");
  assert.match(el("geo-status").textContent, /許可がありません/);
  assert.match(el("geo-status").textContent, /市区町村・施設名で一覧を見る/);
  assert.match(el("geo-status").textContent, /距離不明の一覧で、最寄り検索ではありません/);

  // Without any coordinates, the selected prefecture's data can be
  // browsed by municipality / facility name. The query stays
  // on-device: only the same-origin prefecture data is requested.
  assert.equal(el("lat").value, "");
  assert.equal(el("lon").value, "");
  const browseData = {
    code: "01", prefecture: "北海道", retrievedAt: "2026-12-08T00:00:00Z",
    rows: [
      [1, "札幌市立試験小学校", "札幌市中央区1-1", 43.06, 141.35, 0, "札幌市", "fixture-1"],
      [1, "函館市立試験中学校", "函館市2-2", 41.77, 140.73, 0, "函館市", "fixture-2"],
    ],
  };
  globalThis.fetch = async (url) => {
    requests.push(url);
    // v1-bundled deployment: the v2 generation is not shipped (404),
    // so the shell falls back to the legacy data/ generation below.
    if (String(url).includes("data/v2/")) return new Response("nope", { status: 404 });
    const body = String(url).includes("manifest.json")
      ? { source: { attribution: "試験" }, retrievedAt: browseData.retrievedAt,
          prefectureCounts: { 北海道: 2 } }
      : browseData;
    return Response.json(body);
  };
  el("browse-query").value = "札幌市";
  await el("browse-query").emit("input");
  await el("browse").emit("click");
  assert.match(el("results-summary").textContent, /距離不明の一覧（最寄り検索ではありません）/);
  assert.match(el("results-summary").textContent, /一致した1件のうち1件/);
  assert.equal(el("results").childElementCount, 1);
  assert.match(el("results").children[0].children[1].textContent, /距離不明/);
  assert.ok(requests.every((url) => String(url).startsWith("data/")),
    "browse query must not leave the device");
  assert.ok(!requests.some((url) => String(url).includes("札幌")));
  globalThis.fetch = async (url) => { requests.push(url); return { ok: false, status: 404 }; };

  // Timeout: same fallback guidance, selection untouched.
  await el("geolocate").emit("click");
  gps.error({ code: 3 });
  assert.equal(el("prefecture").value, "01");
  assert.match(el("geo-status").textContent, /タイムアウト/);
  assert.match(el("geo-status").textContent, /市区町村・施設名で一覧を見る/);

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
  // Re-acquiring clears the old coordinates up front (C1): the
  // manually entered 34.2 must not survive as a silent fallback.
  assert.equal(el("lat").value, "");
  await el("geolocate").emit("click");
  previousGps.success({ coords: { latitude: 43, longitude: 141, accuracy: 10 } });
  assert.equal(el("lat").value, "");

  el("results").childElementCount = 1;
  await el("geolocate").emit("click");
  gps.success({ coords: { latitude: 35.4657, longitude: 139.6223, accuracy: 20 } });
  assert.equal(el("lat").value, "35.465700");
  assert.equal(el("lon").value, "139.622300");
  assert.equal(el("prefecture").value, "");
  assert.equal(storage.get(key), "01");
  assert.equal(el("results").childElementCount, 0);
  assert.match(el("geo-status").textContent, /都道府県を確認してから「近くの避難場所を検索」/);
  assert.match(el("geo-status").textContent, /前回選んだ都道府県は自動で適用していません/);
  assert.equal(el("prefecture").focused, true);

  const requestsBeforeConfirm = requests.length;
  await el("search").emit("click");
  await el("load-data").emit("click");
  await el("refresh-data").emit("click");
  assert.match(el("search-status").textContent, /都道府県を選択/);
  assert.match(el("data-status").textContent, /都道府県を選択/);
  assert.match(el("refresh-status").textContent, /都道府県を選択/);
  assert.equal(el("prefecture").focused, true);
  assert.equal(requests.length, requestsBeforeConfirm,
    "no prefecture data is fetched until the user confirms a prefecture");

  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  assert.equal(storage.get(key), "14");
  await el("search").emit("click");
  const afterConfirm = requests.slice(requestsBeforeConfirm);
  // The confirmed prefecture's load probes the v2 generation first
  // (404 here, then legacy); the previous prefecture is never fetched.
  assert.ok(afterConfirm.some((url) => String(url).includes("data/v2/manifest.json")));
  assert.ok(!afterConfirm.some((url) => String(url).includes("01.json")),
    "searching the newly confirmed prefecture must not fetch the previous one");


  // A delayed older search must not overwrite a newer error, even
  // when the user pressed Search again with the exact same inputs.
  const requestsPending = [];
  globalThis.fetch = (url) => new Promise((_resolve, reject) => {
    requestsPending.push({ url: String(url), reject });
  });
  const older = el("search").emit("click");
  const newer = el("search").emit("click");
  const files = requestsPending.filter(({ url }) => url.includes("data/v2/manifest.json"));
  assert.equal(files.length, 2);
  files[1].reject(new Error("今回の検索"));
  await newer;
  assert.match(el("search-status").textContent, /今回の検索/);
  files[0].reject(new Error("前回の検索"));
  await older;
  assert.match(el("search-status").textContent, /今回の検索/);
  assert.doesNotMatch(el("search-status").textContent, /前回の検索/);

  // Even a newer click with invalid inputs owns its validation message.
  requestsPending.length = 0;
  const stale = el("search").emit("click");
  el("lat").value = "";
  await el("search").emit("click");
  assert.match(el("search-status").textContent, /緯度・経度/);
  requestsPending.find(({ url }) => url.includes("data/v2/manifest.json")).reject(new Error("古い失敗"));
  await stale;
  assert.match(el("search-status").textContent, /緯度・経度/);

  // A successfully parsed older cache read is also silent after an input change.
  el("lat").value = "35.46";
  let finishRead;
  Object.defineProperty(globalThis, "caches", { configurable: true, value: {
    open: async () => ({
      match: async (url) => url.startsWith("data/v2/") ? null : new Promise((resolve) => { finishRead = resolve; }),
    }),
  } });
  globalThis.window.caches = globalThis.caches;
  const cached = el("search").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishRead, "function");
  el("prefecture").value = "01";
  await el("prefecture").emit("change");
  finishRead(Response.json({
    prefecture: "神奈川県", code: "14",
    rows: [[1, "試験避難所", "試験住所", 35.46, 139.62, 0, "試験市", "fixture"]],
  }));
  await cached;
  assert.equal(el("search-status").textContent, "");
  assert.doesNotMatch(el("results-summary").textContent, /神奈川県/);

  // A completed manual update remains authoritative over older page reads.
  const delayedReads = [];
  globalThis.caches.open = async () => ({
    match: async () => new Promise((resolve) => { delayedReads.push(resolve); }),
    put: async () => {},
    delete: async () => false,
  });
  el("prefecture").value = "01";
  const olderData = el("load-data").emit("click");
  const olderFailure = el("load-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 2);
  const old = {
    code: "01", prefecture: "北海道", retrievedAt: "2005-01-01T00:00:00Z",
    rows: [[1, "旧データの避難所", "試験住所", 43, 141, 0, "試験市", "old"]],
  };
  const refreshed = {
    ...old, retrievedAt: "2026-12-08T00:00:00Z",
    rows: [[1, "新データの避難所", "試験住所", 43, 141, 0, "試験市", "new"]],
  };
  let withdrawalChecks = 0;
  function withdrawalResponse(url, options) {
    if (options.cache !== "no-store" ||
        !/^data\/v2\/manifest\.json\?safety-kit-refresh=.+-withdrawal$/.test(url)) return null;
    assert.equal(typeof options.signal?.aborted, "boolean");
    withdrawalChecks += 1;
    return new Response("not shipped", { status: 404 });
  }
  globalThis.fetch = async (url, options) => {
    const withdrawn = withdrawalResponse(url, options);
    if (withdrawn) return withdrawn;
    if (options.cache !== "reload") throw new Error("前の読み込みは失敗");
    if (url.includes("data/v2/")) return new Response("nope", { status: 404 });
    const body = url.includes("manifest.json")
      ? { source: { attribution: "試験" }, retrievedAt: refreshed.retrievedAt, prefectureCounts: { 北海道: 1 } }
      : refreshed;
    return Response.json(body);
  };
  const refreshing = el("refresh-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  // Rollback guard reads the saved v2 then legacy copies first.
  assert.equal(delayedReads.length, 3);
  delayedReads[2](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 4);
  delayedReads[3](null);
  await new Promise((resolve) => setImmediate(resolve));
  // The save snapshots manifest / prefecture / v2-retire entries first
  // so a part-way write failure can restore the previous generation.
  assert.equal(delayedReads.length, 5);
  delayedReads[4](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 6);
  delayedReads[5](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 7);
  delayedReads[6](null);
  await refreshing;
  assert.equal(withdrawalChecks, 1, "legacy refresh rechecks absence with a separate no-store request");
  assert.match(el("refresh-status").textContent, /最新データに更新/);
  assert.match(el("prefecture-data-date").textContent, /2026-12-08/);
  const refreshedStatus = el("data-status").textContent;
  const oldV2 = { ...old, rowFormatVersion: 2, rows: old.rows.map((row) => [...row, "", "", ""]) };
  delayedReads[0](Response.json(oldV2));
  await olderData;
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(el("prefecture-data-date").textContent, /2026-12-08/);
  assert.equal(el("data-status").textContent, refreshedStatus);
  delayedReads[1](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 8);
  delayedReads[7](null);
  await olderFailure;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(el("data-status").textContent, refreshedStatus);

  // Even if the selection changes while the refresh is awaiting its
  // response, a stale read cannot install data when the user comes back.
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  const previousRead = el("load-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 9);
  let releaseManifest;
  const kanagawa = { ...refreshed, code: "14", prefecture: "神奈川県" };
  globalThis.fetch = async (url, options) => {
    const withdrawn = withdrawalResponse(url, options);
    if (withdrawn) return withdrawn;
    assert.equal(options.cache, "reload");
    if (url.includes("data/v2/")) return new Response("nope", { status: 404 });
    if (url.includes("manifest.json")) {
      await new Promise((resolve) => { releaseManifest = resolve; });
      return Response.json({ source: { attribution: "試験" }, retrievedAt: kanagawa.retrievedAt,
        prefectureCounts: { 神奈川県: 1 } });
    }
    return Response.json(kanagawa);
  };
  const otherRefresh = el("refresh-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof releaseManifest, "function");
  el("prefecture").value = "01";
  await el("prefecture").emit("change");
  releaseManifest();
  await new Promise((resolve) => setImmediate(resolve));
  // Rollback guard reads the saved v2 then legacy copies first.
  assert.equal(delayedReads.length, 10);
  delayedReads[9](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 11);
  delayedReads[10](null);
  await new Promise((resolve) => setImmediate(resolve));
  // Save snapshot reads (manifest / prefecture / v2-retire entries).
  assert.equal(delayedReads.length, 12);
  delayedReads[11](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 13);
  delayedReads[12](null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 14);
  delayedReads[13](null);
  await otherRefresh;
  assert.equal(withdrawalChecks, 2);
  assert.match(el("refresh-status").textContent, /現在の検索対象とは異なります/);
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  const statusOnReturn = el("data-status").textContent;
  delayedReads[8](Response.json({ ...oldV2, code: "14", prefecture: "神奈川県" }));
  await previousRead;
  assert.equal(el("data-status").textContent, statusOnReturn);
  assert.doesNotMatch(el("prefecture-data-date").textContent, /2005-01-01/);

  // Previously loaded data for a different refresh target also cannot
  // survive a successful cache replacement while another area is selected.
  el("prefecture").value = "01";
  await el("prefecture").emit("change");
  const newest = { ...refreshed, retrievedAt: "2026-12-10T00:00:00Z" };
  const cachedCopies = new Map();
  globalThis.caches.open = async () => ({
    match: async (url) => cachedCopies.get(url)?.clone(),
    put: async (url, response) => cachedCopies.set(url, response.clone()),
    delete: async (url) => cachedCopies.delete(url),
  });
  let releaseNewest;
  globalThis.fetch = async (url, options) => {
    const withdrawn = withdrawalResponse(url, options);
    if (withdrawn) return withdrawn;
    assert.equal(options.cache, "reload");
    if (url.includes("data/v2/")) return new Response("nope", { status: 404 });
    if (url.includes("manifest.json")) {
      await new Promise((resolve) => { releaseNewest = resolve; });
      return Response.json({ source: { attribution: "試験" }, retrievedAt: newest.retrievedAt,
        prefectureCounts: { 北海道: 1 } });
    }
    return Response.json(newest);
  };
  const refreshRetained = el("refresh-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof releaseNewest, "function");
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  releaseNewest();
  await refreshRetained;
  assert.equal(withdrawalChecks, 3);
  assert.match(el("refresh-status").textContent, /端末に保存しました。現在の検索対象とは異なります/);
  el("prefecture").value = "01";
  await el("prefecture").emit("change");
  await el("load-data").emit("click");
  assert.match(el("prefecture-data-date").textContent, /2026-12-10/);
});
