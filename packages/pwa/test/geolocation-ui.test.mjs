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

  const { renderBrowseResults } = await import("../public/app.js");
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
  assert.match(el("results-summary").textContent, /一致した1か所（指定1件）のうち1か所（指定1件）/);
  assert.equal(el("results").childElementCount, 1);
  assert.match(el("results").children[0].children[1].textContent, /距離不明/);
  assert.ok(requests.every((url) => String(url).startsWith("data/")),
    "browse query must not leave the device");
  assert.ok(!requests.some((url) => String(url).includes("札幌")));
  globalThis.fetch = async (url) => { requests.push(url); return { ok: false, status: 404 }; };

  const oldHit = { name: "試験小学校", address: "札幌市中央区1-1",
    kind: "shelter", distanceKm: null, disasterMask: 0, pet: { status: "unknown" } };
  renderBrowseResults({total: 13, hits: Array(10).fill(oldHit)}, "北海道", "", false, "試験小学校");
  const oldSummary = el("results-summary").textContent;
  assert.match(oldSummary, /指定13件のうち10件/);
  assert.match(oldSummary, /残り3指定は未表示/);
  assert.match(oldSummary, /区名照合・施設単位表示は未対応/);
  assert.doesNotMatch(oldSummary, /か所|指定明細は上限で切りません/);
  assert.equal(el("results").childElementCount, 10);
  renderBrowseResults({total: 0, hits: []}, "北海道", "", false, "中央区");
  assert.match(el("results-summary").textContent, /区名照合・施設単位表示は未対応/);
  assert.equal(el("results").childElementCount, 0);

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
      match: async (url) => url === "data/14.json" ? new Promise((resolve) => { finishRead = resolve; }) : null,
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
  navigator.locks = { request: async (_name, operation) => operation() };
  const delayedReads = [];
  let delayPath = "data/v2/01.json";
  let remainingDelays = 2;
  globalThis.caches.open = async () => ({
    match: async (path) => {
      if (path !== delayPath || remainingDelays === 0) return undefined;
      remainingDelays--;
      return new Promise((resolve) => { delayedReads.push(resolve); });
    },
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
  await el("refresh-data").emit("click");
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
  await olderFailure;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(el("data-status").textContent, refreshedStatus);

  // Even if the selection changes while the refresh is awaiting its
  // response, a stale read cannot install data when the user comes back.
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  delayPath = "data/v2/14.json";
  remainingDelays = 1;
  const previousRead = el("load-data").emit("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayedReads.length, 3);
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
  await otherRefresh;
  assert.equal(withdrawalChecks, 2);
  assert.match(el("refresh-status").textContent, /現在の検索対象とは異なります/);
  el("prefecture").value = "14";
  await el("prefecture").emit("change");
  const statusOnReturn = el("data-status").textContent;
  delayedReads[2](Response.json({ ...oldV2, code: "14", prefecture: "神奈川県" }));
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

test("prefecture save reports shell readiness without claiming offline reopening", async () => {
  for (const state of ["incomplete", "unknown", "saved"]) {
    const { el } = await setupShellStatusTest(state);
    await el("load-data").emit("click");
    await new Promise((resolve) => setImmediate(resolve));
    const status = el("data-status").textContent;
    assert.match(status, /北海道: 1件を読み込み、端末に保存しました/);
    assert.doesNotMatch(status, /オフラインでも検索できます/);
    if (state === "incomplete") assert.match(status, /保存が不完全です（0\/15ファイル）/);
    else if (state === "unknown") assert.match(status, /保存状態を確認できませんでした/);
    else assert.match(status, /アプリ本体の保存も確認しました.*保証ではありません/);
  }
});

test("a late shell check cannot overwrite a same-prefecture refresh after save failure", async () => {
  const { el, delayShell } = await setupShellStatusTest("race");
  const { entered, release } = delayShell();
  try {
    let loadDidNotWait = false;
    const loading = el("load-data").emit("click").then(() => { loadDidNotWait = true; });
    await entered;
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(el("prefecture-data-date").textContent, /2005-01-01/);
    // The shell check is pending, but search can already use the data.
    assert.equal(loadDidNotWait, true);
    await el("refresh-data").emit("click");
    assert.match(el("prefecture-data-date").textContent, /2026-12-08/);
    assert.match(el("refresh-status").textContent, /端末への保存に失敗/);
    const refreshStatus = el("data-status").textContent;
    assert.match(refreshStatus, /北海道: 2件/);
    release();
    await loading;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(el("data-status").textContent, refreshStatus);
  } finally {
    release();
  }
});

async function setupShellStatusTest(state, { saveSucceeds = false } = {}) {
  const { SHELL_CACHE, refreshPlan } = await import("../public/logic.js");
  const manifestRequests = [];
  const plan = refreshPlan("01", "legacy");
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const old = {
    code: "01", prefecture: "北海道", retrievedAt: "2005-01-01T00:00:00Z",
    rows: [[1, "旧データの避難所", "試験住所", 43, 141, 0, "試験市", "old"]],
  };
  const next = {
    ...old, retrievedAt: "2026-12-08T00:00:00Z",
    rows: [...old.rows, [1, "新データの避難所", "新住所", 43, 141, 0, "試験市", "new"]],
  };
  const pendingShells = [];
  const stored = new Map();
  const cache = {
    match: async (path) =>
      stored.get(path)?.clone() ??
      (path === plan.prefecture ? Response.json(old) : undefined),
    put: async (path, response) => {
      if (!saveSucceeds) throw new Error("quota");
      stored.set(path, response.clone());
    },
    delete: async (path) => stored.delete(path),
  };
  const storage = new Map([["safety-kit-shelters:prefecture", "01"]]);
  globalThis.document = {
    documentElement: { dataset: { profile: "shelters-only" } },
    getElementById: el,
    createElement: () => new Element(),
    createTextNode: (text) => ({ textContent: text }),
  };
  Object.defineProperty(globalThis, "caches", { configurable: true, value: {
    open: async () => cache,
    match: async (path, { cacheName } = {}) => {
      if (cacheName !== SHELL_CACHE) return cache.match(path);
      if (pendingShells.length && path === "./") {
        const pending = pendingShells.shift();
        pending.enter();
        return pending.reply;
      }
      if (state === "unknown") throw new Error("shell read blocked");
      if (state === "saved") {
        // Bodies must pass the same structural checks as a real
        // saved shell (Q-03 slice 7), not just be present.
        const body = path.endsWith(".webmanifest") ? '{"start_url":"./"}'
          : path.endsWith(".js") || path.endsWith(".css") ? "/* shell */"
          : path.endsWith(".svg") || path.endsWith(".png") ? "icon"
          : path === "about.html"
            ? '<!doctype html><h1 id="about-heading">詳しい説明</h1><a href="index.html">戻る</a>'
            : '<!doctype html><button id="search"></button>' +
              '<script type="module" src="app.js"></script>';
        const type = path.endsWith(".js") ? "text/javascript"
          : path.endsWith(".css") ? "text/css"
          : path.endsWith(".webmanifest") ? "application/manifest+json"
          : path.endsWith(".svg") ? "image/svg+xml"
          : path.endsWith(".png") ? "image/png"
          : "text/html";
        return new Response(body, { headers: { "content-type": type } });
      }
      return undefined;
    },
  } });
  globalThis.window = { addEventListener() {}, caches: globalThis.caches };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true,
    locks: { request: async (_name, operation) => operation() },
  } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  } });
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("manifest.json")) manifestRequests.push([String(url), options?.cache]);
    if (String(url).startsWith("data/v2/")) return new Response("not shipped", { status: 404 });
    if (String(url).startsWith(plan.manifest)) {
      return Response.json({ source: { attribution: "試験" }, retrievedAt: next.retrievedAt,
        prefectureCounts: { 北海道: next.rows.length } });
    }
    return Response.json(next);
  };
  await import(
    `../public/app.js?shell-status=${state}-${saveSucceeds ? "save" : "quota"}`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  return {
    el, manifestRequests,
    delayShell(count = 2) {
      let enter;
      let release;
      const entered = new Promise((resolve) => { enter = resolve; });
      const reply = new Promise((resolve) => { release = resolve; });
      for (let i = 0; i < count; i++) pendingShells.push({ enter, reply });
      return { entered, release };
    },
  };
}

test("forced refresh save reports shell readiness like the normal load (C2)", async () => {
  for (const state of ["incomplete", "unknown", "saved"]) {
    const { el } = await setupShellStatusTest(state, { saveSucceeds: true });
    await el("refresh-data").emit("click");
    await new Promise((resolve) => setImmediate(resolve));
    const status = el("refresh-status").textContent;
    assert.match(status, /最新データに更新し、端末の保存も置き換えました/);
    assert.doesNotMatch(status, /オフラインでも検索できます/);
    if (state === "incomplete") {
      // Full-source shell 0/15 + prefecture saved must not read as usable offline,
      // in the refresh message or in the readiness panel.
      assert.match(status, /アプリ本体の保存が不完全です（0\/15ファイル）/);
      assert.match(
        status,
        /県データだけでは、通信なしで開き直して検索できるとは限りません/,
      );
      assert.match(
        el("offline-shell-status").textContent,
        /保存が不完全です（0\/15ファイル）/,
      );
      assert.match(
        el("offline-data-status").textContent,
        /選択中の北海道は保存済みです/,
      );
    } else if (state === "unknown") {
      assert.match(status, /アプリ本体の保存状態を確認できませんでした/);
      assert.match(status, /県データだけでは/);
    } else {
      assert.match(status, /アプリ本体の保存も確認しました.*保証ではありません/);
    }
  }
});

test("startup checks the delivered nationwide manifest, not an earlier service worker copy", async () => {
  const { el, manifestRequests } = await setupShellStatusTest("manifest-network");
  assert.deepEqual(manifestRequests, [
    ["data/v2/manifest.json", "no-store"], ["data/manifest.json", "no-store"],
  ]);
  assert.match(el("manifest-date").textContent, /2026-12-08/);
});

test("GPS and manual selection clear a delayed post-refresh shell note", async () => {
  for (const method of ["gps", "manual"]) {
    const { el, delayShell } = await setupShellStatusTest("refresh-change-" + method, { saveSucceeds: true });
    const { entered, release } = delayShell(1);
    try {
      await el("refresh-data").emit("click");
      await entered;
      assert.match(el("refresh-status").textContent, /北海道.*保存も置き換えました.*確認中/);
      if (method === "gps") {
        navigator.geolocation = { getCurrentPosition(ok) {
          ok({ coords: { latitude: 35, longitude: 139, accuracy: 5 } });
        } };
        await el("geolocate").emit("click");
        assert.equal(el("prefecture").value, "");
      } else {
        el("prefecture").value = "02";
        await el("prefecture").emit("change");
      }
      assert.equal(el("refresh-status").textContent, "");
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(el("refresh-status").textContent, "");
    } finally {
      release();
    }
  }
});

test("a later failed refresh keeps its warning when an older shell check finishes", async () => {
  const { el, delayShell } = await setupShellStatusTest("refresh-later-failure", { saveSucceeds: true });
  const { entered, release } = delayShell(1);
  try {
    await el("refresh-data").emit("click");
    await entered;
    navigator.onLine = false;
    await el("refresh-data").emit("click");
    const warning = el("refresh-status").textContent;
    assert.match(warning, /オフラインのため更新できません/);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(el("refresh-status").textContent, warning);
  } finally {
    release();
  }
});
