/**
 * safety-kit-jp offline PWA — UI wiring.
 *
 * Privacy: coordinates (geolocation or manual input) never leave the
 * device for shelter search, and there is no analytics. Same-origin
 * fetches are the app shell, the data manifest and prefecture file
 * (data/v2/ when shipped, else the legacy data/ generation),
 * and data/pet-status.json (the forced-refresh button re-fetches
 * exactly those), kept on the device for offline search.
 * External requests happen only on explicit button presses:
 * (1) address geocoding sends the typed address string to CSIS
 * (CSISシンプルジオコーディング実験を利用, https://geocode.csis.u-tokyo.ac.jp/);
 * (2) hazard coloring fetches one zoom-17 tile per layer from the
 * Hazard Map Portal, which reveals the approximate area (tile z/x/y)
 * but not the exact coordinate. The schematic relative-position
 * map （模式図） is drawn locally from the search point and hits —
 * no external map tiles are fetched, so it works offline and the
 * location never leaves the device. Neither result is stored, and the
 * service worker neither handles nor caches cross-origin requests.
 * Only the chosen prefecture and disaster type are remembered
 * (localStorage); coordinates, addresses and the municipality /
 * facility-name browse query are not. Browsing by municipality or
 * facility name (the coordinate-free fallback when geolocation is
 * denied or unavailable) runs entirely on the loaded prefecture
 * data on-device and never estimates a position.
 */
import {
  DATA_CACHE,
  DISASTER_TYPES,
  CSIS_GEOCODING_SOURCE_NAME,
  CSIS_GEOCODING_URL,
  HAZARD_DISCLAIMER,
  HAZARD_LAYERS,
  HAZARD_SOURCE_NAME,
  inlandFloodNoticeForLayers,
  landslideNoticeForLayers,
  hazardLayersFor,
  HAZARD_TILE_SIZE_PX,
  PREFECTURES,
  browseRecords,
  cacheBustingUrl,
  dataFreshness,
  dataUpdateCheck,
  dataUpdateCheckLabel,
  designationConditionsLabel,
  formatDistance,
  formatSchematicMapText,
  groupConditionsSummaryLabel,
  hazardResultLabel,
  hazardTilePixelForLatLon,
  hazardTileUrl,
  inundationDepthBandForPixel,
  landslideZoneForPixel,
  parseCoordinateInput,
  parseGeocodeResponseBytes,
  parseJsonStrict,
  parsePetStatusOverlay,
  petScopeLabel,
  petStatusLabel,
  projectSchematicMap,
  prefectureForTitle,
  fetchDataManifest,
  fetchValidatedPrefecture,
  assertRefreshNotRolledBack,
  assertLegacyWithdrawalStillCurrent,
  assertV2OfferStillCurrent,
  withPrefectureCacheWrite,
  readAppShellStorage,
  describeAppShellStorage,
  readPrefectureStorage,
  selectSavedPrefecture,
  saveRefreshedPrefecture,
  searchRecords,
  readResponseMetadata,
  cancelUnreadBody,
  readBoundedResponseBytes,
  MAX_PET_STATUS_BYTES,
  MAX_GEOCODE_BYTES,
  MAX_HAZARD_TILE_BYTES,
} from "./logic.js";
const SHELTERS_ONLY = document.documentElement.dataset.profile === "shelters-only";
const preferencePrefix = SHELTERS_ONLY ? "safety-kit-shelters" : "safety-kit-jp";
const PREF_KEY = preferencePrefix + ":prefecture";
const TYPE_KEY = preferencePrefix + ":disaster-type";

const els = {
  prefecture: document.getElementById("prefecture"),
  disasterType: document.getElementById("disaster-type"),
  petOnly: document.getElementById("pet-only"),
  petStatus: document.getElementById("pet-status"),
  lat: document.getElementById("lat"),
  lon: document.getElementById("lon"),
  limit: document.getElementById("limit"),
  loadData: document.getElementById("load-data"),
  refreshData: document.getElementById("refresh-data"),
  refreshStatus: document.getElementById("refresh-status"),
  geolocate: document.getElementById("geolocate"),
  address: document.getElementById("address"),
  geocode: document.getElementById("geocode"),
  geocodeStatus: document.getElementById("geocode-status"),
  geocodeCandidates: document.getElementById("geocode-candidates"),
  hazard: document.getElementById("hazard"),
  hazardStatus: document.getElementById("hazard-status"),
  hazardResults: document.getElementById("hazard-results"),
  includeLandslide: document.getElementById("include-landslide"),
  includeInlandFlood: document.getElementById("include-inland-flood"),
  search: document.getElementById("search"),
  browseQuery: document.getElementById("browse-query"),
  browse: document.getElementById("browse"),
  browseStatus: document.getElementById("browse-status"),
  browseMore: document.getElementById("browse-more"),
  netStatus: document.getElementById("net-status"),
  dataStatus: document.getElementById("data-status"),
  geoStatus: document.getElementById("geo-status"),
  searchStatus: document.getElementById("search-status"),
  resultsSummary: document.getElementById("results-summary"),
  schematicMap: document.getElementById("schematic-map"),
  schematicMapSvg: document.getElementById("schematic-map-svg"),
  schematicMapNote: document.getElementById("schematic-map-note"),
  schematicMapText: document.getElementById("schematic-map-text"),
  results: document.getElementById("results"),
  attribution: document.getElementById("attribution"),
  manifestDate: document.getElementById("manifest-date"),
  prefectureDataDate: document.getElementById("prefecture-data-date"),
  savedPrefectures: document.getElementById("saved-prefectures"),
  savedPrefecturesStatus: document.getElementById("saved-prefectures-status"),
  savedPrefecturesList: document.getElementById("saved-prefectures-list"),
  offlineShellStatus: document.getElementById("offline-shell-status"),
  offlineDataStatus: document.getElementById("offline-data-status"),
};

/**
 * Disable an async action button and return its restore function
 * (Q-07 #447). Disabling the focused button drops focus to <body>;
 * restore focus to the button only when it actually held focus at
 * the start, the user did not move focus or press elsewhere while
 * it ran, and focus is still on <body> at completion. Never steal
 * focus from wherever the user moved, and never focus a button the
 * user had not focused (e.g. a tap that left focus on <body>).
 */
function disableButtonWithFocusRestore(button) {
  const hadFocus = document.activeElement === button;
  let userMoved = false;
  const onFocusIn = (event) => { if (event.target !== button) userMoved = true; };
  const onPointerDown = (event) => { if (event.target !== button) userMoved = true; };
  if (hadFocus) {
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
  }
  button.disabled = true;
  return () => {
    if (hadFocus) {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    }
    button.disabled = false;
    if (hadFocus && !userMoved && document.activeElement === document.body) {
      button.focus();
    }
  };
}

let savedPrefecturesGeneration = 0;
const savedDateFormat = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "medium" });
const storageLabels = { saved: "保存済み", missing: "未保存", unknown: "確認不能" };

async function updateSavedPrefectures() {
  const generation = ++savedPrefecturesGeneration;
  if (!els.savedPrefectures?.open) return;
  const status = els.savedPrefecturesStatus;
  const list = els.savedPrefecturesList;
  status.textContent = "端末内を確認しています…";
  list.replaceChildren();
  let storage;
  try { storage = window.caches; } catch { /* blocked or unavailable */ }
  const summary = { saved: 0, missing: 0, unknown: 0 };
  const items = [];
  for (const pref of PREFECTURES) {
    const result = await readPrefectureStorage(storage, pref);
    if (generation !== savedPrefecturesGeneration || !els.savedPrefectures.open) return;
    const item = document.createElement("li");
    const date = result.retrievedAt ? `（取得日: ${savedDateFormat.format(new Date(result.retrievedAt))}）` : "";
    item.textContent = `${pref.name}：${storageLabels[result.state]}${date}`;
    items.push(item);
    summary[result.state] += 1;
  }
  list.replaceChildren(...items);
  status.textContent = `保存済み ${summary.saved}件、未保存 ${summary.missing}件、確認不能 ${summary.unknown}件。`;
}

/**
 * Offline readiness, shown as two separate facts (PWA-UX-2): the
 * app shell saved on-device and the prefecture data saved
 * on-device. Neither one alone means the app can be reopened and
 * searched offline, and an unconfirmed/unknown state is never
 * presented as usable. This check only reads Cache Storage; it
 * does not fetch, and normal search still loads the selected
 * prefecture on demand.
 */
let offlineReadinessGeneration = 0;
async function updateOfflineReadiness() {
  const generation = ++offlineReadinessGeneration;
  const shellEl = els.offlineShellStatus;
  const dataEl = els.offlineDataStatus;
  if (!shellEl || !dataEl) return;
  let storage;
  try { storage = window.caches; } catch { /* blocked or unavailable */ }
  const shell = await readAppShellStorage(storage);
  if (generation !== offlineReadinessGeneration) return;
  const shellText = describeAppShellStorage(shell);
  setStatus(shellEl, shellText.panelText, shellText.warn);
  const summary = { saved: 0, missing: 0, unknown: 0 };
  const selected = selectedPrefecture();
  let selectedState = null;
  for (const pref of PREFECTURES) {
    const result = await readPrefectureStorage(storage, pref);
    if (generation !== offlineReadinessGeneration) return;
    summary[result.state] += 1;
    if (selected && pref.code === selected.code) selectedState = result.state;
  }
  const selectedText = selected
    ? `選択中の${selected.name}は${storageLabels[selectedState]}です。`
    : "都道府県を選ぶと、その県の保存状態も表示します。";
  setStatus(
    dataEl,
    `県データ：保存済み ${summary.saved}件、未保存 ${summary.missing}件、確認不能 ${summary.unknown}件。${selectedText}` +
      "アプリ本体の保存とは別です。未保存・確認不能の県はオフラインで検索できるとは限りません。",
    summary.unknown > 0 || selectedState !== "saved",
  );
}

/**
 * Forced-refresh shell note (C2): saving prefecture data in a forced
 * refresh must not read as "usable offline" when the app shell
 * itself is incomplete (e.g. 0/9 files) or unconfirmed. The shell
 * check is advisory and asynchronous, like the normal load, so it
 * never blocks the refresh result; a newer refresh supersedes a
 * pending note instead of being overwritten by it.
 */
let forceRefreshGeneration = 0;
// Only a validated, applied refresh supersedes the startup display.
let manifestDisplayRevision = 0;
function appendShellNoteToRefreshStatus(generation, baseText) {
  const selectedCode = els.prefecture.value;
  const pendingText = `${baseText}${SHELL_CHECKING_NOTE}`;
  void (async () => {
    let storage;
    try { storage = window.caches; } catch { /* blocked or unavailable */ }
    const shellText = describeAppShellStorage(
      await readAppShellStorage(storage),
    );
    if (generation !== forceRefreshGeneration ||
        els.prefecture.value !== selectedCode ||
        els.refreshStatus.textContent !== pendingText) return;
    setStatus(
      els.refreshStatus,
      `${baseText}${shellText.savedDataNote}`,
      shellText.warn,
    );
  })();
}
const SHELL_CHECKING_NOTE =
  "アプリ本体は確認中です。県データだけでは、通信なしで開き直して検索できるとは限りません。";

/** Currently loaded prefecture dataset: { code, prefecture, records, skipped } */
let loaded = null;
// A completed refresh must not be replaced by an older in-flight read.
const dataRefreshGenerations = new Map();
const refreshGenerationFor = (code) => dataRefreshGenerations.get(code) ?? 0;

/**
 * Pet-accompaniment overlay state. "unavailable" (fetch/parse failure,
 * e.g. offline before it was ever cached) must never break shelter
 * search: hits then show ペット同行: 不明（取得失敗）, and the
 * pet-only filter refuses to run instead of passing unfiltered hits.
 */
let petData = { state: "loading", records: null, coverage: null };

/**
 * Options for the two cross-origin fetches (address search, hazard
 * tiles): never let the browser HTTP cache store the address query
 * or tile URL, send no referrer, and send no credentials.
 */
const EXTERNAL_FETCH_OPTIONS = {
  cache: "no-store",
  referrerPolicy: "no-referrer",
  credentials: "omit",
};

/**
 * Stale-result guards. Each async flow captures a generation number
 * (and its input snapshot); changing a relevant input bumps the
 * generation and clears the displayed result, so a slow fetch can
 * never apply results for superseded input, and old results never
 * sit next to new inputs looking current.
 */
let searchGeneration = 0;
let geocodeGeneration = 0;
let geolocationGeneration = 0;
let geolocationPending = false;
let hazardGeneration = 0;
// Continuation state for the coordinate-free browse list （続き表示）:
// the exact records snapshot and inputs that produced the shown
// page, so appending the next facility page can never mix a newer
// query/filter/data generation into the list. Memory only; the
// query is never stored. Cleared whenever results are invalidated.
let browseContinuation = null;

function clearBrowseContinuation() {
  const cont = browseContinuation;
  browseContinuation = null;
  // The results may remain visible when a replacement search fails.
  // Remove the continuation promise as well as the button.
  if (cont) {
    setStatus(els.resultsSummary, browseSummaryText({ ...cont, canContinue: false }));
  }
  if (els.browseMore) els.browseMore.hidden = true;
}

function updateBrowseMoreButton() {
  if (!els.browseMore) return;
  const cont = browseContinuation;
  const remainder = cont ? cont.facilityTotal - cont.shownFacilities : 0;
  els.browseMore.hidden = !(cont && remainder > 0);
  if (cont && remainder > 0) {
    els.browseMore.textContent =
      `続きを表示（残り${remainder.toLocaleString("ja-JP")}か所）`;
  }
}

function clearSchematicMap() {
  els.schematicMap.hidden = true;
  els.schematicMapSvg.replaceChildren();
  els.schematicMapText.replaceChildren();
  setStatus(els.schematicMapNote, "");
}

function invalidateSearchResults() {
  window.dispatchEvent?.(new CustomEvent("basemap-results-changed", { detail: { groups: null } })); // full-pwa only
  searchGeneration++;
  clearBrowseContinuation();
  setStatus(els.searchStatus, "");
  if (els.results.childElementCount > 0 || !els.schematicMap.hidden) {
    els.results.replaceChildren();
    clearSchematicMap();
    setStatus(
      els.resultsSummary,
      "入力が変わったため、前の検索結果を消しました。検索し直してください。",
    );
  }
}

function invalidateHazardResults() {
  hazardGeneration++;
  if (els.hazardResults?.childElementCount > 0) {
    els.hazardResults.replaceChildren();
    setStatus(
      els.hazardStatus,
      "座標または判定するレイヤーが変わったため、前のハザード着色結果を消しました。確認し直してください。",
    );
  }
}

function invalidateGeocodeCandidates() {
  geocodeGeneration++;
  const hadCandidates = els.geocodeCandidates.childElementCount > 0;
  els.geocodeCandidates.replaceChildren();
  setStatus(els.geocodeStatus, hadCandidates
    ? "住所入力が変わったため、前の候補を消しました。検索し直してください。"
    : "");
}

function setStatus(el, text, isError = false) {
  // Optional-feature status elements (e.g. hazard) are absent from
  // the shelters-only shell; clearing them must not throw.
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("error", isError);
}

function selectedPrefecture() {
  return PREFECTURES.find((p) => p.code === els.prefecture.value) ?? null;
}

function updateNetStatus() {
  setStatus(
    els.netStatus,
    navigator.onLine
      ? "オンラインです。使う都道府県のデータを今のうちに読み込んでおくと、アプリ本体の保存と合わせてオフライン検索の準備になります（下のオフライン準備で両方を確認してください）。"
      : "オフラインです。端末に読み込み済みのデータで検索できます。通信なしで開き直せるかは、下のオフライン準備でアプリ本体と県データの保存状態を確認してください。",
  );
}

function applyManifest(manifest, savedCopy = false) {
  if (manifest?.source?.attribution) {
    els.attribution.textContent = manifest.source.attribution;
  }
  const retrievedAt = manifest?.retrievedAt;
  const counts = manifest?.counts;
  const dateText =
    typeof retrievedAt === "string" && Number.isFinite(Date.parse(retrievedAt))
      ? retrievedAt.slice(0, 10)
      : "不明（manifestに有効な取得日がありません）";
  const countsText =
    counts && Number.isInteger(counts.emergency) && Number.isInteger(counts.shelter)
      ? `（指定緊急避難場所 ${counts.emergency.toLocaleString("ja-JP")}件 / 指定避難所 ${counts.shelter.toLocaleString("ja-JP")}件）`
      : "";
  // NOTE: manifest and prefecture data are cached independently, so
  // the manifest date must never be presented as the freshness of
  // the data actually searched. Freshness is shown from the loaded
  // prefecture file's own retrievedAt (showLoadedFreshness); until
  // data is loaded it is unknown.
  // Q-04: the update-check record is this manifest's own record,
  // shown apart from both the manifest retrieval date and the
  // loaded prefecture's freshness. A missing/malformed record reads
  // as unknown (never as success or never-run); checks after the
  // recorded one are not knowable from this manifest.
  const updateCheck = dataUpdateCheck({ updateCheck: manifest?.updateCheck, retrievedAt });
  els.manifestDate.textContent =
    `同梱データ manifest の取得日: ${dateText}${countsText}` +
    (savedCopy ? "（端末に保存済みの情報です。配信中の最新状態は未確認）" : "") +
    `／避難所データの更新照合（このmanifestの記録）: ${dataUpdateCheckLabel(updateCheck)}` +
    (updateCheck.status !== "unknown"
      ? "（以降の照合結果はこの記録からは不明）"
      : "") +
    "（検索に使う都道府県データの取得日は、データ読み込み後に表示します）";
}

/** Freshness of the prefecture data actually loaded/searched. */
function showLoadedFreshness(data) {
  const freshness = dataFreshness(data?.retrievedAt);
  if (!freshness) {
    els.prefectureDataDate.textContent =
      `${data?.prefecture ?? ""}データの取得日: 不明` +
      "（保存データに取得日が無いか不正なため、新鮮とは表示しません。" +
      "オンラインで更新すると取得日が記録されます）";
    return;
  }
  els.prefectureDataDate.textContent =
    `${data.prefecture}データの取得日: ${data.retrievedAt.slice(0, 10)}` +
    `（${freshness.ageDays}日前）` +
    (freshness.stale
      ? " ⚠ 30日より前のデータです。指定が変更されている可能性があります。オンラインで更新するか、各市町村の最新情報をご確認ください。"
      : "");
}

/**
 * The manifest date and the loaded prefecture date are separate
 * fields with separate state (C2): a late manifest success/failure
 * at startup must never erase the loaded prefecture's stale (>30
 * days) warning, and switching prefecture must not leave the
 * previous prefecture's date presented as the selected one's.
 */
function showPrefectureFreshnessForSelection() {
  const pref = selectedPrefecture();
  if (pref && loaded?.code === pref.code) {
    showLoadedFreshness(loaded);
    return;
  }
  els.prefectureDataDate.textContent =
    `${pref?.name ?? "選択中の都道府県"}データの取得日: 不明` +
    "（まだ読み込まれていません。manifest の取得日とは別です）";
}

async function loadManifest() {
  const displayRevision = manifestDisplayRevision;
  try {
    // Prefer the v2 generation's manifest; legacy only when v2 is
    // not shipped (404) or unreachable offline with a legacy copy
    // saved. A present-but-broken v2 manifest shows as unknown
    // instead of silently downgrading (see fetchDataManifest).
    const online = navigator.onLine;
    const token = Date.now().toString(36);
    const { manifest } = await fetchDataManifest(online
      ? (url) => fetch(navigator.serviceWorker?.controller
          ? cacheBustingUrl(url, token + "-manifest") : url, { cache: "no-store" })
      : async (url) => await window.caches?.match(url, { cacheName: DATA_CACHE }) ??
          new Response(null, { status: 404 }));
    if (displayRevision === manifestDisplayRevision) applyManifest(manifest, !online);
  } catch {
    if (displayRevision !== manifestDisplayRevision) return;
    // Fail-closed: keep the static attribution in the HTML and say the
    // date is unknown instead of inventing one.
    els.manifestDate.textContent =
      "同梱データ manifest の取得日: 不明（manifest.json を読み込めませんでした。オフラインで未保存の可能性があります）" +
      "／避難所データの更新照合: 不明（manifestの照合記録を確認できません）";
  }
}

function showPetCoverage() {
  if (petData.state === "ready") {
    const c = petData.coverage;
    setStatus(
      els.petStatus,
      `ペット同行可否データ: 公式出典のある ${c.records}件を収録（可 ${c.allowed}件 / 不可 ${c.notAllowed}件）。` +
        "収録がない避難場所は「不明」と表示します。不明は同行不可という意味ではありません。最新の可否・条件は各市町村にご確認ください。",
    );
  } else if (petData.state === "unavailable") {
    setStatus(
      els.petStatus,
      "ペット同行可否データを取得できませんでした（オフラインで未保存の可能性があります）。検索結果ではペット同行を「不明」と表示します。不明は同行不可という意味ではありません。",
      true,
    );
  }
}

/**
 * Fetch the pet-status overlay, validate it, and only then store it in
 * Cache Storage explicitly (same validate-before-save rule as the
 * prefecture data, so a corrupt response cannot overwrite the good
 * on-device copy). Failure is disclosed and leaves petData
 * "unavailable"; shelter search itself keeps working.
 */
let petLoadPromise = null;

function loadPetData() {
  // Dedupe concurrent loads (init + search retry share one fetch).
  if (petLoadPromise) return petLoadPromise;
  petLoadPromise = loadPetDataOnce().finally(() => {
    petLoadPromise = null;
  });
  return petLoadPromise;
}

function petResponseForCache(bytes, source) {
  const headers = new Headers({ "content-type": "application/json" });
  // Keep Cache.put's rejection of Vary: * and its existing vary keys.
  // The bytes are already decoded; do not copy wire encoding or length.
  const vary = source.headers?.get?.("vary");
  if (typeof vary === "string") headers.set("vary", vary);
  return new Response(bytes, { headers });
}

async function loadPetDataOnce() {
  try {
    // Bounded: a hung overlay fetch must not block shelter search.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let res;
    try {
      res = await fetch("data/pet-status.json", { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    const petMeta = readResponseMetadata(res);
    if (!petMeta || petMeta.redirected) {
      cancelUnreadBody(res);
      throw new Error("ペット同行データの応答が不正です");
    }
    if (petMeta.status !== 200) {
      cancelUnreadBody(res);
      throw new Error(`HTTP ${petMeta.status}`);
    }
    const petBytes = await readBoundedResponseBytes(res, MAX_PET_STATUS_BYTES);
    const { records, coverage } = parsePetStatusOverlay(
      parseJsonStrict(new TextDecoder().decode(petBytes)),
    );
    if ("caches" in window) {
      try {
        const cache = await caches.open(DATA_CACHE);
        await cache.put("data/pet-status.json", petResponseForCache(petBytes, res));
      } catch {
        // e.g. quota / private mode — the service worker runtime cache
        // may still hold it; the data is usable for this visit either way.
      }
    }
    petData = { state: "ready", records, coverage };
  } catch {
    petData = { state: "unavailable", records: null, coverage: null };
  }
  showPetCoverage();
  return petData;
}

/** Recheck legacy fallback inside the write lock on every writer. */
async function reconfirmLegacyWithdrawal(pref, plan, token) {
  if (plan.generation !== "legacy") return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    await assertLegacyWithdrawalStillCurrent(pref, plan, (url) => fetch(
      cacheBustingUrl(url, token + "-withdrawal"),
      { cache: "no-store", signal: controller.signal },
    ));
  } finally {
    clearTimeout(timer);
  }
}

async function reconfirmV2Offer(pref, plan, manifest, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    await assertV2OfferStillCurrent(pref, plan, manifest, (url) => fetch(
      cacheBustingUrl(url, token + "-v2-recheck"),
      { cache: "no-store", signal: controller.signal },
    ));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch one prefecture file, validate it, and only then store it in
 * Cache Storage explicitly, so offline availability does not depend on
 * whether the service worker was already controlling this first visit
 * — and so a corrupt/mismatched response can never overwrite the good
 * copy already saved on the device. Returns { data, saved }.
 */
async function fetchAndCachePrefecture(pref) {
  let cache;
  if ("caches" in window) {
    try { cache = await caches.open(DATA_CACHE); } catch { /* no storage */ }
  }
  if (cache) {
    const stored = await selectSavedPrefecture(pref, (path) => cache.match(path));
    if (stored.state === "saved") {
      return { data: { ...stored.data, code: pref.code }, saved: true };
    }
  }
  // New downloads, unlike reading a legacy saved copy, must prove
  // their region, completeness, and generation together. Prefer the
  // data/v2/ generation; only a 404 there (v2 not shipped) falls
  // back to legacy data/, and manifest + prefecture always come
  // from the same generation (see fetchValidatedPrefecture). Bypass
  // any older worker before it can cache unvalidated bytes.
  const token = Date.now().toString(36);
  const get = (file) => fetch(cacheBustingUrl(file, token), { cache: "no-store" });
  const result = await fetchValidatedPrefecture(pref, get);
  const { plan, manifest, data } = result;
  if (cache && typeof navigator.locks?.request === "function") {
    try {
      // Recheck storage before replacing an unusable or missing copy.
      return await withPrefectureCacheWrite(navigator.locks, async () => {
        const match = (path) => cache.match(path);
        const stored = await selectSavedPrefecture(pref, match);
        if (stored.state === "saved") {
          return { data: { ...stored.data, code: pref.code }, saved: true };
        }
        await reconfirmLegacyWithdrawal(pref, plan, token);
        await assertRefreshNotRolledBack(pref, { plan, data }, match, loaded,
          () => reconfirmV2Offer(pref, plan, manifest, token));
        await saveRefreshedPrefecture(cache, pref, result);
        return { data, saved: true };
      });
    } catch { /* e.g. quota/private mode; disclosed below */ }
  }
  return { data, saved: false };
}

async function loadPrefectureData() {
  const pref = selectedPrefecture();
  if (!pref) throw new Error("検索する都道府県を選択してください");
  if (loaded?.code === pref.code) {
    void updateOfflineReadiness();
    return loaded;
  }
  const generation = refreshGenerationFor(pref.code);
  setStatus(els.dataStatus, `${pref.name}のデータを読み込んでいます…`);
  const { data, saved } = await fetchAndCachePrefecture(pref);
  if (saved && els.savedPrefectures?.open) void updateSavedPrefectures();
  void updateOfflineReadiness();
  if (els.prefecture.value !== pref.code) return data;
  if (generation !== refreshGenerationFor(pref.code)) return loaded?.code === pref.code ? loaded : data;
  loaded = data;
  showLoadedFreshness(data);
  const skippedNote = data.skipped > 0 ? `（形式不正のため除外した行: ${data.skipped}件）` : "";
  const status = `${pref.name}: ${data.records.length.toLocaleString("ja-JP")}件を読み込み`;
  if (!saved) {
    setStatus(els.dataStatus, `${status}ましたが、端末への保存を確認できませんでした。${skippedNote}`, true);
    return data;
  }

  // Shell inspection is advisory. Do not block an already loaded search
  // or let its eventual status overwrite a more recent data refresh.
  const savedStatus = `${status}、端末に保存しました。`;
  const caveat = "県データだけでは、通信なしで開き直して検索できるとは限りません。";
  setStatus(els.dataStatus, `${savedStatus}アプリ本体は確認中です。${caveat}${skippedNote}`, true);
  void (async () => {
    let storage;
    try { storage = window.caches; } catch { /* blocked or unavailable */ }
    const shell = await readAppShellStorage(storage);
    if (els.prefecture.value !== pref.code ||
        generation !== refreshGenerationFor(pref.code) || loaded !== data) return;
    const shellText = describeAppShellStorage(shell);
    setStatus(
      els.dataStatus,
      `${savedStatus}${shellText.savedDataNote}${skippedNote}`,
      shellText.warn,
    );
  })();
  return loaded;
}

/** Explicit data refresh; the versioned service worker owns the app shell. */
async function onForceRefresh() {
  const generation = ++forceRefreshGeneration;
  if (!navigator.onLine) {
    setStatus(
      els.refreshStatus,
      "オフラインのため更新できません。端末に保存済みのデータはそのまま使えます。通信できる場所で再度お試しください。",
      true,
    );
    return;
  }
  const pref = selectedPrefecture();
  if (!pref) {
    setStatus(els.refreshStatus, "更新する都道府県を選択してください。", true);
    return;
  }
  const restoreRefreshFocus = disableButtonWithFocusRestore(els.refreshData);
  setStatus(els.refreshStatus, `${pref.name}のデータを更新しています…`);
  try {
    // Best-effort service-worker update check; a failure here does not
    // block refreshing the data, but it is disclosed.
    let swNote = "（アプリ本体の更新は別管理です）";
    if ("serviceWorker" in navigator) {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          await registration.update();
          if (registration.waiting) {
            swNote =
              "（アプリ本体の新しい版が待機中です。ページを再読み込みすると有効になります）";
          } else if (registration.installing) {
            // update() can resolve before the installer rejects corrupt files.
            // Do not promise that a reload activates this candidate yet.
            swNote =
              "（アプリ本体の新しい版を検証中です。検証が完了するまでは現在の版を使います）";
          }
        }
      } catch {
        swNote = "（Service Workerの更新確認は失敗しました）";
      }
    }
    // Unique query per refresh: even if an old service worker that
    // predates the cache:"reload" bypass still controls this page, it
    // cannot answer these from its stale cache (see cacheBustingUrl).
    // Responses are stored below under their canonical URLs. The raw
    // response is returned so fetchValidatedPrefecture can tell a
    // 404 (v2 generation not shipped -> legacy fallback) apart from a
    // present-but-broken v2 generation (no downgrade, saved data
    // untouched).
    const refreshToken = Date.now().toString(36);
    const fetchFresh = (url) =>
      fetch(cacheBustingUrl(url, refreshToken), { cache: "reload" });
    // Fetch and validate everything (one generation only: data/v2/
    // preferred, legacy data/ only when v2 is absent) before
    // touching any cache.
    const result = await fetchValidatedPrefecture(pref, fetchFresh);
    const { plan, manifest, data: parsedPrefecture } = result;
    const { prefecture, records, skipped, retrievedAt } = parsedPrefecture;
    // Pet overlay: refresh it too, but a failure here (e.g. an older
    // deployment without pet-status.json) must not block refreshing
    // the shelter data itself. On failure the previously saved pet
    // copy and state are kept untouched and the failure is disclosed
    // below — never presented as refreshed.
    let petRes = null;
    let petBytes = null;
    let petParsed = null;
    let petNote = "";
    if (!SHELTERS_ONLY) {
      try {
        petRes = await fetchFresh(plan.pet);
        const petMeta = readResponseMetadata(petRes);
        if (!petMeta || petMeta.redirected) {
          cancelUnreadBody(petRes);
          throw new Error(`${plan.pet} の応答が不正なため読み取れませんでした`);
        }
        if (petMeta.status !== 200) {
          cancelUnreadBody(petRes);
          throw new Error(`${plan.pet} の取得に失敗しました（HTTP ${petMeta.status}）`);
        }
        petBytes = await readBoundedResponseBytes(petRes, MAX_PET_STATUS_BYTES);
        petParsed = parsePetStatusOverlay(
          parseJsonStrict(new TextDecoder().decode(petBytes)),
        );
      } catch (e) {
        petRes = null;
        petBytes = null;
        petParsed = null;
        petNote =
          `（ペット同行データは更新できませんでした: ${e.message}。` +
          "保存済みのペット同行データは変更していません）";
      }
    }
    // No network waits between the rollback check and cache writes.
    // Do not treat a failed comparison as merely a failed cache write.
    const saved = await withPrefectureCacheWrite(navigator.locks, async () => {
      const dataCache = "caches" in window ? await caches.open(DATA_CACHE) : null;
      await reconfirmLegacyWithdrawal(pref, plan, refreshToken);
      await assertRefreshNotRolledBack(
        pref,
        { plan, data: parsedPrefecture },
        dataCache ? (path) => dataCache.match(path) : null,
        loaded,
        () => reconfirmV2Offer(pref, plan, manifest, refreshToken),
      );
      if (!dataCache || typeof navigator.locks?.request !== "function") return false;
      try {
        await saveRefreshedPrefecture(dataCache, pref, result);
        if (petBytes) {
          try { await dataCache.put(plan.pet, petResponseForCache(petBytes, petRes)); }
          catch { petNote = "（ペット同行データは端末に保存できませんでした）"; }
        }
        return true;
      } catch {
        return false; // disclosed below; the comparison did succeed
      }
    });
    // The refresh affects earlier reads of this prefecture even if another
    // prefecture is selected now. Other prefectures keep their own generation.
    dataRefreshGenerations.set(pref.code, refreshGenerationFor(pref.code) + 1);
    if (els.savedPrefectures?.open) void updateSavedPrefectures();
    if (els.prefecture.value !== pref.code) {
      // If the refreshed copy was saved, discard an old retained record for
      // that prefecture so returning to it reads the new cache entry.
      if (saved && loaded?.code === pref.code) loaded = null;
      if (saved) {
        const baseText =
          `${pref.name}のデータを更新し、端末に保存しました。現在の検索対象とは異なります。`;
        setStatus(els.refreshStatus, `${baseText}${SHELL_CHECKING_NOTE}`, true);
        appendShellNoteToRefreshStatus(generation, baseText);
      } else {
        setStatus(
          els.refreshStatus,
          `${pref.name}のデータを取得しましたが、端末に保存できませんでした。現在の検索対象は変更していません。`,
          true,
        );
      }
      return;
    }
    invalidateSearchResults();
    loaded = { code: pref.code, prefecture, records, skipped, retrievedAt, rowFormatVersion: parsedPrefecture.rowFormatVersion };
    if (petParsed) {
      petData = {
        state: "ready",
        records: petParsed.records,
        coverage: petParsed.coverage,
      };
      showPetCoverage();
    }
    ++manifestDisplayRevision;
    applyManifest(manifest);
    showLoadedFreshness(loaded);
    els.results.replaceChildren();
    clearSchematicMap();
    setStatus(els.resultsSummary, "データを更新しました。検索し直してください。");
    const when = new Date().toLocaleString("ja-JP");
    const skippedNote = skipped > 0 ? `（形式不正のため除外した行: ${skipped}件）` : "";
    setStatus(
      els.dataStatus,
      `${pref.name}: ${records.length.toLocaleString("ja-JP")}件（${when}に更新）${skippedNote}`,
    );
    if (saved) {
      const baseText =
        `${pref.name}の最新データに更新し、端末の保存も置き換えました（${when}）。` +
        `他の都道府県の保存済みデータは更新されていません。${swNote}${petNote}`;
      setStatus(els.refreshStatus, `${baseText}${SHELL_CHECKING_NOTE}`, true);
      appendShellNoteToRefreshStatus(generation, baseText);
    } else {
      setStatus(
        els.refreshStatus,
        `最新データを取得しましたが、端末への保存に失敗しました（${when}）。オフラインでは古い保存データが使われる可能性があります。${swNote}${petNote}`,
        true,
      );
    }
  } catch (e) {
    setStatus(
      els.refreshStatus,
      `更新できませんでした: ${e.message}。端末に保存済みのデータは変更していません。`,
      true,
    );
  } finally {
    restoreRefreshFocus();
    void updateOfflineReadiness();
  }
}

function renderPetLine(hit) {
  const pet = document.createElement("p");
  pet.className = "result-pet";
  const petInfo = hit.pet ?? { status: "unknown", dataAvailable: false };
  const label = petStatusLabel(petInfo.status);
  if (petInfo.status === "allowed" || petInfo.status === "not-allowed") {
    // Sourced status: always show the official source + the date it
    // was verified, plus any scope/conditions note, so the user can
    // judge freshness and applicability (e.g. 風水害時のみ).
    const scope = petScopeLabel(petInfo);
    pet.append(
      document.createTextNode(
        `ペット同行: ${label}${scope ? `（${scope}）` : ""}（出典: `,
      ),
    );
    const link = document.createElement("a");
    link.href = petInfo.source.url;
    link.rel = "noopener";
    link.textContent = petInfo.source.name;
    pet.append(link);
    pet.append(
      document.createTextNode(
        `、取得日: ${String(petInfo.source.retrievedAt).slice(0, 10)}）` +
          (petInfo.note ? ` ${petInfo.note}` : ""),
      ),
    );
  } else if (petInfo.dataAvailable) {
    pet.textContent =
      "ペット同行: 不明（公式出典のある情報が未収録です。不可という意味ではありません。自治体にご確認ください）";
  } else {
    pet.textContent =
      "ペット同行: 不明（ペット同行データを取得できませんでした。不可という意味ではありません）";
  }
  return pet;
}


const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(name, attrs, text) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (text !== undefined) el.textContent = text;
  return el;
}

/**
 * Draw the offline schematic relative-position map （模式図）.
 * Purely local SVG from logic.js projection: no external map tiles,
 * no roads/terrain/routes. Marker numbers match the result list.
 * A drawing failure must not hide the list, so it is disclosed in
 * the note area instead of throwing (fail-closed, never a guessed
 * position).
 */
function renderSchematicMap(hits, center) {
  clearSchematicMap();
  let map;
  try {
    map = projectSchematicMap(center, hits);
  } catch (e) {
    els.schematicMap.hidden = false;
    setStatus(
      els.schematicMapNote,
      `模式図を表示できませんでした: ${e.message}。上の一覧で方角・距離を確認してください。`,
      true,
    );
    return;
  }
  const size = 320;
  const mid = size / 2;
  const outer = 128;
  const svg = svgEl("svg", {
    class: "schematic-map-svg",
    viewBox: `0 0 ${size} ${size}`,
    role: "img",
    "aria-label":
      `避難場所の相対位置の模式図。中心が検索地点、上が北、` +
      `外側の円は直線距離${formatDistance(map.scaleKm)}。` +
      `番号付きマーカー${map.points.length}か所（検索結果${hits.length}件）が` +
      `上の一覧の順番に対応します。道路や地形は表示されません。` +
      `方角と距離は「模式図のテキスト表示」でも確認できます。`,
  });
  // North indicator (north is up by construction).
  svg.append(
    svgEl("text", { class: "north-label", x: mid, y: 16, "text-anchor": "middle" }, "北"),
    svgEl("path", {
      class: "axis",
      d: `M ${mid} 20 L ${mid - 5} 30 L ${mid + 5} 30 Z`,
      fill: "currentColor",
    }),
  );
  for (const ring of map.rings) {
    const r = outer * ring.radiusFraction;
    svg.append(
      svgEl("circle", { class: "ring", cx: mid, cy: mid, r }),
      svgEl(
        "text",
        { class: "ring-label", x: mid + 4, y: mid - r + 12 },
        formatDistance(ring.distanceKm),
      ),
    );
  }
  svg.append(
    svgEl("line", { class: "axis", x1: mid - outer, y1: mid, x2: mid + outer, y2: mid }),
    svgEl("line", { class: "axis", x1: mid, y1: mid - outer, x2: mid, y2: mid + outer }),
  );
  // Centre marker first, as a ring under the shelter markers: a
  // shelter at (nearly) the search point must not be covered by it,
  // and the offset label still identifies the centre.
  svg.append(
    svgEl("circle", { class: "center-marker", cx: mid, cy: mid, r: 7 }),
  );
  // Draw far-to-near so nearer markers (the ones the reader acts
  // on first) stay on top instead of being covered by far ones.
  const drawOrder = [...map.points].sort(
    (a, b) => b.distanceKm - a.distanceKm,
  );
  for (const point of drawOrder) {
    const cx = mid + point.x * outer;
    const cy = mid + point.y * outer;
    const label = point.indices.join("・");
    const radius = Math.max(11, 6 + label.length * 4);
    const title = svgEl(
      "title", {},
      `${label}. ${point.names.join("、")}（${point.directionLabel}、直線距離 ${formatDistance(point.distanceKm)}${point.clamped ? "。模式図では縁に寄せて表示" : ""}）`,
    );
    const circle = svgEl("circle", {
      class: point.clamped ? "marker clamped" : "marker",
      cx, cy, r: radius,
    });
    circle.append(title);
    svg.append(
      circle,
      svgEl(
        "text",
        {
          class: point.clamped ? "marker-label clamped" : "marker-label",
          x: cx, y: cy + 4, "text-anchor": "middle",
        },
        label,
      ),
    );
  }
  // Centre label last (offset from the ring) so it stays readable
  // even when a same-coordinate marker sits on the centre.
  svg.append(
    svgEl(
      "text",
      { class: "center-label", x: mid + 10, y: mid + 16 },
      "検索地点",
    ),
  );
  els.schematicMapSvg.append(svg);

  for (const line of formatSchematicMapText(map)) {
    const li = document.createElement("li");
    li.textContent = line.replace(/^\d+\.\s*/, "");
    els.schematicMapText.append(li);
  }
  const notes = [
    `外側の円は直線距離${formatDistance(map.scaleKm)}です。番号は上の一覧の順番に対応します。`,
  ];
  const clampedCount = map.entries.filter((e) => e.clamped).length;
  if (clampedCount > 0) {
    notes.push(
      `遠い${clampedCount}件は近くの場所を見やすくするため模式図の縁に寄せて表示しています（破線マーカー）。実際の直線距離は一覧・テキスト表示の値です。`,
    );
  }
  if (map.excluded.length > 0) {
    notes.push(
      `座標が不正な${map.excluded.length}件（番号: ${map.excluded.map((e) => e.index).join("、")}）は模式図に表示していません。一覧の情報で確認してください。`,
    );
  }
  const merged = map.points.filter((point) => point.indices.length > 1);
  if (merged.length > 0) {
    notes.push(
      `同じ座標の場所は1つのマーカーに番号を併記しています（${merged.map((point) => point.indices.join("・")).join("、")}）。`,
    );
  }
  setStatus(els.schematicMapNote, notes.join(" "));
  els.schematicMap.hidden = false;
}

function renderDesignation(li, hit, number) {
  const title = document.createElement("p");
  title.className = "result-title";
  const badge = document.createElement("span");
  badge.className = `badge ${hit.kind}`;
  badge.textContent = hit.kindLabel;
  title.append(
    document.createTextNode(number == null ? "" : `${number}. `),
    badge,
    document.createTextNode(` ${hit.name}`),
  );

  const meta = document.createElement("p");
  meta.className = "result-meta";
  const types =
    hit.kind === "emergency" && hit.disasterTypes.length > 0
      ? ` / 指定災害種別: ${hit.disasterTypes.map((t) => t.label).join("、")}`
      : "";
  const distanceLabel = Number.isFinite(hit.distanceKm)
    ? formatDistance(hit.distanceKm)
    : "距離不明（現在地からの距離は分かりません）";
  meta.textContent =
    `${distanceLabel} / ${hit.address || "住所不明"}` +
    `${hit.municipality ? `（${hit.municipality}）` : ""}${types}`;

  // Designation conditions （備考・受入対象者・その他事項） belong to
  // this designation alone and are shown on the hit itself, as plain
  // text, so a floor restriction or acceptance limit is visible
  // without opening any detail. 記載なし (blank source field) and
  // 未収録 (this data generation carried no condition columns) are
  // kept distinct; neither means "no condition" or "currently open".
  const conditions = document.createElement("p");
  conditions.className = "result-conditions";
  conditions.textContent = designationConditionsLabel(hit);
  li.append(title, meta, conditions);
  if (!SHELTERS_ONLY) li.append(renderPetLine(hit));
}

function renderResults(groups, prefName, disasterTypeId, petOnly = false, center = null) {
  clearBrowseContinuation();
  els.results.replaceChildren();
  clearSchematicMap();
  const typeLabel = DISASTER_TYPES.find((t) => t.id === disasterTypeId)?.label;
  const baseScope = typeLabel
    ? `${prefName}・${typeLabel}に指定された指定緊急避難場所`
    : `${prefName}の指定緊急避難場所・指定避難所`;
  const scope = petOnly ? `${baseScope}のうち公式出典でペット同行可と確認できた場所` : baseScope;
  if (groups.length === 0) {
    setStatus(
      els.resultsSummary,
      petOnly
        ? `${scope}は見つかりませんでした。ペット同行データの収録は公式出典のある分だけで網羅的ではないため、ペットと避難できる場所が無いという意味ではありません（不明は不可ではありません）。絞り込みを外すか、自治体の公式情報を確認してください。`
        : `${scope}で条件に合う場所は見つかりませんでした。安全な場所が無いという意味ではありません。災害種別や都道府県を変えて検索し、自治体の公式情報も確認してください。`,
      true,
    );
    window.dispatchEvent?.(new CustomEvent("basemap-results-changed", { detail: { groups } })); // full-pwa only
    return;
  }
  setStatus(
    els.resultsSummary,
    `${scope}から近い順に${groups.length}か所を表示しています（同じ施設と確認できる指定はまとめ、距離と模式図には条件に合う最も近い指定を使用。直線距離。備考・受入対象者などの条件は指定ごとに表示します。記載なし・未収録は条件がないことや開設中を意味しません。実際の避難経路・開設状況は自治体の公式情報を確認してください）。`,
  );
  groups.forEach((group, i) => {
    const li = document.createElement("li");

    if (group.members.length === 1) {
      renderDesignation(li, group.members[0], i + 1);
    } else {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      const nearest = group.members[0];
      summary.textContent = `${i + 1}. ${group.name}（条件に合う指定 ${group.members.length}件）`;
      const nearestLabel = document.createElement("span");
      nearestLabel.className = "result-nearest";
      // Stated conditions of every designation in the group stay
      // visible in the summary, not only the nearest one's: another
      // designation may carry a floor restriction or acceptance
      // limit the nearest lacks. The summary does not claim any
      // condition applies facility-wide; each text is bound to its
      // designation in the detail below.
      const groupConditions = groupConditionsSummaryLabel(group.members);
      nearestLabel.textContent =
        `住所：${group.address || nearest.address || "住所不明"}／` +
        `最寄り：${nearest.name}（${nearest.kindLabel}・${formatDistance(nearest.distanceKm)}）` +
        (groupConditions
          ? `／指定ごとの条件（どの指定の条件かは明細で確認）：${groupConditions}`
          : "");
      summary.append(nearestLabel);
      const entries = document.createElement("ul");
      for (const hit of group.members) {
        const entry = document.createElement("li");
        renderDesignation(entry, hit, null);
        entries.append(entry);
      }
      details.append(summary, entries);
      li.append(details);
    }
    els.results.append(li);
  });
  if (center) renderSchematicMap(groups.map(({ name, members }) => {
    const nearest = members[0];
    return {
      ...nearest,
      name: members.length === 1 || name === nearest.name ? nearest.name
        : `${name}（最寄りの指定：${nearest.name}）`,
    };
  }), center);
  window.dispatchEvent?.(new CustomEvent("basemap-results-changed", { detail: { groups } })); // full-pwa only
}

async function onSearch() {
  supersedePendingGeolocation();
  clearBrowseContinuation();
  const generation = ++searchGeneration;
  setStatus(els.searchStatus, "");
  const coords = parseCoordinateInput(els.lat.value, els.lon.value);
  if (!coords) {
    setStatus(
      els.searchStatus,
      "緯度・経度を正しく入力してください（「現在地を取得する」か、詳細の座標入力を使ってください）。座標は端末の外に送信されません。座標が分からないときは、下の「市区町村・施設名で一覧を見る」で選んだ都道府県のデータを閲覧できます（距離不明の一覧で、最寄り検索ではありません）。",
      true,
    );
    return;
  }
  if (!selectedPrefecture()) {
    setStatus(els.searchStatus, "検索する都道府県を選択してください。", true);
    els.prefecture.focus();
    return;
  }
  const petOnly = !SHELTERS_ONLY && !!els.petOnly?.checked;
  const inputSnapshot = [
    els.lat.value, els.lon.value, els.prefecture.value,
    els.disasterType.value, String(petOnly), els.limit.value,
  ].join("|");
  const superseded = () =>
    generation !== searchGeneration ||
    inputSnapshot !==
      [
        els.lat.value, els.lon.value, els.prefecture.value,
        els.disasterType.value, String(!SHELTERS_ONLY && !!els.petOnly?.checked), els.limit.value,
      ].join("|");
  try {
    const data = await loadPrefectureData();
    if (superseded()) return;
    if (petOnly) {
      // The pet-only filter must fail closed on a missing overlay,
      // so wait for the (timeout-bounded, deduped) load/retry.
      if (petData.state !== "ready") await loadPetData();
    } else if (!SHELTERS_ONLY && petData.state !== "ready") {
      // Without the filter the overlay must not block shelter
      // search: retry in the background (e.g. the user came back
      // online) and show 不明 for this search; the next search
      // picks up the overlay once it arrives.
      loadPetData();
    }
    if (superseded()) return;
    const hits = searchRecords(data.records, {
      lat: coords.lat,
      lon: coords.lon,
      disasterType: els.disasterType.value || undefined,
      limit: Number(els.limit.value),
      groupFacilities: true,
      groupSchoolSites: true, // support a v17 logic module during a shell update
      petAccompanied: petOnly,
      petRecords: petData.state === "ready" ? petData.records : null,
    });
    // Older cached logic may return raw hits; display them individually
    // rather than breaking search or losing a designation.
    const groups = hits.map((hit) => Array.isArray(hit.members) ? hit : { name: hit.name, members: [hit] });
    renderResults(groups, data.prefecture, els.disasterType.value, petOnly, coords);
    if (!SHELTERS_ONLY && !petOnly && petData.state !== "ready") {
      setStatus(
        els.searchStatus,
        "ペット同行データはまだ取得できていないため、各結果のペット同行は「不明」と表示しています（不可ではありません）。",
      );
    }
  } catch (e) {
    if (superseded()) return;
    setStatus(
      els.searchStatus,
      `検索できませんでした: ${e.message}。オフラインの場合は、その都道府県のデータが端末に保存されているか確認してください。`,
      true,
    );
  }
}

/**
 * Coordinate-free browsing results. Deliberately NOT the nearest
 * list: no schematic map, no distances, municipality/name order,
 * and the summary says so, so a distance-unknown list can never be
 * mistaken for "nearest shelters".
 */
function browseScopeLabel(prefName, disasterTypeId, petOnly) {
  const typeLabel = DISASTER_TYPES.find((t) => t.id === disasterTypeId)?.label;
  const baseScope = typeLabel
    ? `${prefName}・${typeLabel}に指定された指定緊急避難場所`
    : `${prefName}の指定緊急避難場所・指定避難所`;
  return petOnly ? `${baseScope}のうち公式出典でペット同行可と確認できた場所` : baseScope;
}

function browseSummaryText({ scope, query, facilityTotal, total, shownFacilities, shownDesignations, canContinue, townPartIgnored }) {
  const remainder = facilityTotal - shownFacilities;
  const remainderText = remainder > 0
    ? canContinue
      ? `残り${remainder.toLocaleString("ja-JP")}か所はまだ表示していません。下の「続きを表示」で同じ順序（市区町村・施設名の順）のまま追加表示できます。区名・施設名や災害種別で絞り込むこともできます。`
      : `残り${remainder.toLocaleString("ja-JP")}か所は表示上限のため表示していません。区名・施設名や災害種別で絞り込んでください。`
    : "一致した全ての施設を表示しています。";
  const townText = townPartIgnored
    ? "入力の郡名・町名・番地の部分は絞り込みに使っていません（都道府県・市区町村・区までで一致した一覧で、その町だけの場所ではありません）。"
    : "";
  const matchText = townPartIgnored
    ? `「${query}」の都道府県・市区町村・区までで一致した`
    : `「${query}」に一致した`;
  return `距離不明の一覧（最寄り検索ではありません）: ${scope}で${matchText}${facilityTotal.toLocaleString("ja-JP")}か所（指定${total.toLocaleString("ja-JP")}件）のうち${shownFacilities.toLocaleString("ja-JP")}か所（指定${shownDesignations.toLocaleString("ja-JP")}件）を、市区町村・施設名の順に表示しています。表示上限は施設単位で、表示した施設の指定明細は上限で切りません。${townText}${remainderText}現在地からの距離や近さの順序は分かりません。備考・受入対象者などの条件は指定ごとに表示します。記載なし・未収録は条件がないことや開設中を意味しません。実際の避難経路・開設状況は自治体の公式情報を確認してください。`;
}

function renderBrowseGroup(group, index) {
  const li = document.createElement("li");
  if (group.members.length === 1) {
    renderDesignation(li, group.members[0], index + 1);
  } else {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `${index + 1}. ${group.name}（条件に合う指定 ${group.members.length}件）`;
    const groupLabel = document.createElement("span");
    groupLabel.className = "result-nearest";
    // Same contract as the GPS list: stated conditions of every
    // designation stay visible in the heading, bound to their
    // designation only in the detail below; distance stays
    // unknown, never a nearest claim.
    const groupConditions = groupConditionsSummaryLabel(group.members);
    groupLabel.textContent =
      `住所：${group.address || group.members[0].address || "住所不明"}／距離不明（現在地からの距離は分かりません）` +
      (groupConditions
        ? `／指定ごとの条件（どの指定の条件かは明細で確認）：${groupConditions}`
        : "");
    summary.append(groupLabel);
    const entries = document.createElement("ul");
    for (const hit of group.members) {
      const entry = document.createElement("li");
      renderDesignation(entry, hit, null);
      entries.append(entry);
    }
    details.append(summary, entries);
    li.append(details);
  }
  return li;
}

export function renderBrowseResults(result, prefName, disasterTypeId, petOnly, query, continuation = null) {
  clearBrowseContinuation();
  els.results.replaceChildren();
  clearSchematicMap();
  const scope = browseScopeLabel(prefName, disasterTypeId, petOnly);
  // A mixed cache generation can return old designation-limited hits.
  if (!Array.isArray(result.groups)) {
    const remaining = Math.max(0, result.total - result.hits.length);
    const counts = result.total
      ? "一致した指定" + result.total + "件のうち" + result.hits.length + "件を表示。"
      : "一致する指定は見つかりませんでした。安全な場所が無いという意味ではありません。";
    const truncation = remaining
      ? "残り" + remaining + "指定は未表示です。同じ施設の指定や条件が一部表示されない場合があります。"
      : "";
    setStatus(els.resultsSummary,
      "距離不明の一覧（最寄り検索ではありません）: " + scope + "で「" + query + "」: " +
      counts + truncation + "旧版の検索処理のため区名照合・施設単位表示は未対応です。" +
      "本体を更新するか、市名・施設名で再検索してください。指定の記載なしは条件がないことを意味しません。" +
      "実際の開設状況・避難経路は自治体の公式情報を確認してください。",
      !result.total,
    );
    result.hits.forEach((hit, i) => {
      const li = document.createElement("li");
      renderDesignation(li, hit, i + 1);
      els.results.append(li);
    });
    return;
  }
  if (result.total === 0) {
    setStatus(
      els.resultsSummary,
      `距離不明の一覧（最寄り検索ではありません）: ${scope}で「${query}」に一致する市区町村・施設名は見つかりませんでした。安全な場所が無いという意味ではありません。表記や都道府県・災害種別を変えて確認し、自治体の公式情報も確認してください。`,
      true,
    );
    return;
  }
  const { groups, facilityTotal } = result;
  const shownDesignations = groups.reduce((sum, group) => sum + group.members.length, 0);
  // 続き表示 is offered only when the logic module proves it paged
  // from offset 0 (a mixed-generation logic that ignores offset
  // would re-show the first page) and facilities remain.
  const canContinue = Boolean(continuation && els.browseMore) &&
    result.offset === 0 && facilityTotal > groups.length;
  if (canContinue) {
    browseContinuation = {
      ...continuation,
      scope,
      total: result.total,
      facilityTotal,
      shownFacilities: groups.length,
      shownDesignations,
      townPartIgnored: result.townPartIgnored === true,
    };
  }
  setStatus(
    els.resultsSummary,
    browseSummaryText({
      scope, query, facilityTotal, total: result.total,
      shownFacilities: groups.length, shownDesignations, canContinue,
      townPartIgnored: result.townPartIgnored === true,
    }),
  );
  groups.forEach((group, i) => {
    els.results.append(renderBrowseGroup(group, i));
  });
  updateBrowseMoreButton();
}

/**
 * Append the next facility page of the current browse list. The
 * continuation snapshot (records, query, filters, generation, input
 * snapshot) must still match exactly; any drift refuses the append
 * instead of mixing generations, and the totals/offset returned by
 * the logic module are re-verified before anything is shown.
 */
function onBrowseMore() {
  const cont = browseContinuation;
  if (!cont) return;
  const currentSnapshot = [
    els.browseQuery.value.trim(), els.prefecture.value,
    els.disasterType.value, String(!SHELTERS_ONLY && !!els.petOnly?.checked), els.limit.value,
  ].join("|");
  if (cont.generation !== searchGeneration || cont.inputSnapshot !== currentSnapshot) {
    clearBrowseContinuation();
    setStatus(els.browseStatus, "入力が変わったため、続きは表示しません。一覧を見直してください。", true);
    return;
  }
  let result;
  try {
    result = browseRecords(cont.records, {
      query: cont.query,
      disasterType: cont.disasterType || undefined,
      limit: cont.pageSize,
      offset: cont.shownFacilities,
      addressAssist: true,
      countyAssist: true,
      petAccompanied: cont.petOnly,
      petRecords: cont.petRecords,
    });
  } catch (e) {
    clearBrowseContinuation();
    setStatus(els.browseStatus, `続きを表示できませんでした: ${e.message}。一覧を見直してください。`, true);
    return;
  }
  if (
    !Array.isArray(result.groups) || result.groups.length === 0 ||
    result.offset !== cont.shownFacilities ||
    result.total !== cont.total || result.facilityTotal !== cont.facilityTotal ||
    (result.townPartIgnored === true) !== cont.townPartIgnored
  ) {
    clearBrowseContinuation();
    setStatus(els.browseStatus, "続きの照合ができないため表示しません。本体を更新するか、一覧を見直してください。", true);
    return;
  }
  const appended = result.groups.map((group, i) =>
    renderBrowseGroup(group, cont.shownFacilities + i));
  els.results.append(...appended);
  cont.shownFacilities += result.groups.length;
  cont.shownDesignations += result.groups.reduce((sum, group) => sum + group.members.length, 0);
  const remainder = cont.facilityTotal - cont.shownFacilities;
  setStatus(
    els.resultsSummary,
    browseSummaryText({
      scope: cont.scope, query: cont.query, facilityTotal: cont.facilityTotal,
      total: cont.total, shownFacilities: cont.shownFacilities,
      shownDesignations: cont.shownDesignations, canContinue: remainder > 0,
      townPartIgnored: cont.townPartIgnored === true,
    }),
  );
  if (remainder <= 0) browseContinuation = null;
  updateBrowseMoreButton();
  // Move from the button back to the new content in DOM order.
  appended[0].tabIndex = -1;
  appended[0].focus();
}

/**
 * Browse the selected prefecture's (saved) data by municipality /
 * facility name without coordinates — the fallback when geolocation
 * is denied, times out, or is unavailable. Same data loading and
 * stale-result guards as onSearch; the query never leaves the
 * device and is not stored.
 */
async function onBrowse() {
  window.dispatchEvent?.(new Event("basemap-browse-started")); // full-pwa only
  supersedePendingGeolocation();
  clearBrowseContinuation();
  const generation = ++searchGeneration;
  setStatus(els.browseStatus, "");
  const query = els.browseQuery.value.trim();
  if (!query) {
    setStatus(els.browseStatus, "市区町村名または施設名を入力してください。", true);
    els.browseQuery.focus();
    return;
  }
  if (query.length > 100) {
    setStatus(els.browseStatus, "市区町村名・施設名が長すぎます（100文字まで）。", true);
    return;
  }
  if (!selectedPrefecture()) {
    setStatus(
      els.browseStatus,
      "閲覧する都道府県を選択してください（選んだ都道府県の保存データを市区町村・施設名で閲覧できます）。",
      true,
    );
    els.prefecture.focus();
    return;
  }
  const petOnly = !SHELTERS_ONLY && !!els.petOnly?.checked;
  const inputSnapshot = [
    query, els.prefecture.value,
    els.disasterType.value, String(petOnly), els.limit.value,
  ].join("|");
  const superseded = () =>
    generation !== searchGeneration ||
    inputSnapshot !==
      [
        els.browseQuery.value.trim(), els.prefecture.value,
        els.disasterType.value, String(!SHELTERS_ONLY && !!els.petOnly?.checked), els.limit.value,
      ].join("|");
  try {
    const data = await loadPrefectureData();
    if (superseded()) return;
    if (petOnly) {
      if (petData.state !== "ready") await loadPetData();
    } else if (!SHELTERS_ONLY && petData.state !== "ready") {
      loadPetData();
    }
    if (superseded()) return;
    const petRecords = petData.state === "ready" ? petData.records : null;
    const result = browseRecords(data.records, {
      query,
      disasterType: els.disasterType.value || undefined,
      limit: Number(els.limit.value),
      offset: 0,
      addressAssist: true,
      countyAssist: true,
      petAccompanied: petOnly,
      petRecords,
    });
    renderBrowseResults(result, data.prefecture, els.disasterType.value, petOnly, query, {
      records: data.records,
      query,
      disasterType: els.disasterType.value,
      petOnly,
      petRecords,
      pageSize: Number(els.limit.value),
      generation,
      inputSnapshot,
    });
    if (!SHELTERS_ONLY && !petOnly && petData.state !== "ready") {
      setStatus(
        els.browseStatus,
        "ペット同行データはまだ取得できていないため、各結果のペット同行は「不明」と表示しています（不可ではありません）。",
      );
    }
  } catch (e) {
    if (superseded()) return;
    setStatus(
      els.browseStatus,
      `閲覧できませんでした: ${e.message}。オフラインの場合は、その都道府県のデータが端末に保存されているか確認してください。`,
      true,
    );
  }
}

function supersedeAddressLookup() {
  geocodeGeneration++;
  els.geocodeCandidates?.replaceChildren();
  if (els.geocodeStatus) setStatus(els.geocodeStatus, "");
}

function supersedeGeolocation() {
  geolocationGeneration++;
  geolocationPending = false;
  setStatus(els.geoStatus, "");
}

/**
 * A manual search/browse the user started themselves wins over a
 * still-pending GPS request: its late answer must not overwrite the
 * coordinates or results the user just asked for. When no request is
 * pending the previous GPS status message is left alone.
 */
function supersedePendingGeolocation() {
  if (geolocationPending) supersedeGeolocation();
}

function onGeolocate() {
  supersedeAddressLookup();
  const generation = ++geolocationGeneration;
  // Re-acquiring starts from unknown, never from the previous fix:
  // clear the old coordinates, displayed results and any in-flight
  // search up front, so a denial / timeout / unavailable fix cannot
  // silently fall back to where the user was before. The chosen
  // prefecture and its saved data stay, so the coordinate-free
  // browse fallback remains available either way.
  els.lat.value = "";
  els.lon.value = "";
  window.dispatchEvent?.(new Event("basemap-coordinates-changed")); // full-pwa only
  window.dispatchEvent?.(new CustomEvent("basemap-location-changed", { detail: { location: null } })); // full-pwa only
  invalidateSearchResults();
  invalidateHazardResults();
  // Empty results and pending requests can still leave old location
  // context in status text, even when there are no result rows.
  setStatus(els.resultsSummary, "");
  setStatus(els.browseStatus, "");
  setStatus(els.hazardStatus, "");
  if (!("geolocation" in navigator)) {
    geolocationPending = false;
    setStatus(els.geoStatus, "このブラウザは現在地取得に対応していません。前の座標と検索結果は消しました（古い現在地には戻しません）。必要なら詳細から緯度・経度を手入力してください。座標が分からなくても、下の「市区町村・施設名で一覧を見る」で、選んだ都道府県の保存データを閲覧できます（距離不明の一覧で、最寄り検索ではありません）。", true);
    return;
  }
  geolocationPending = true;
  setStatus(els.geoStatus, "現在地を取得しています…前の座標と検索結果は消しました（端末の外には送信されません）。");
  navigator.geolocation.getCurrentPosition(
    (position) => {
      if (generation !== geolocationGeneration) return;
      geolocationPending = false;
      els.lat.value = position.coords.latitude.toFixed(6);
      els.lon.value = position.coords.longitude.toFixed(6);
      window.dispatchEvent?.(new Event("basemap-coordinates-changed")); // full-pwa only
      const location = { lat: Number(els.lat.value), lon: Number(els.lon.value), accuracyMeters: position.coords.accuracy };
      window.dispatchEvent?.(new CustomEvent("basemap-location-changed", { detail: { location } })); // full-pwa only
      // Coordinates alone do not identify a prefecture. Never apply an old
      // manual choice to a new GPS position without confirmation.
      els.prefecture.value = "";
      loaded = null;
      showPrefectureFreshnessForSelection();
      setStatus(els.dataStatus, "都道府県を選択してください。保存済みデータはそのまま使えます。");
      setStatus(els.refreshStatus, "");
      void updateOfflineReadiness();
      invalidateSearchResults();
      invalidateHazardResults();
      const accuracy = Number.isFinite(position.coords.accuracy)
        ? `（精度 約${Math.round(position.coords.accuracy)}m）`
        : "";
      setStatus(
        els.geoStatus,
        `現在地を入力しました${accuracy}。次に、検索する都道府県を確認してから「近くの避難場所を検索」を押してください。前回選んだ都道府県は自動で適用していません（保存済みデータはそのまま使えます）。`,
      );
      els.prefecture.focus();
    },
    (error) => {
      if (generation !== geolocationGeneration) return;
      geolocationPending = false;
      const browseGuide =
        "前の座標と検索結果は消したままで、古い現在地には戻していません。座標が分からなくても、下の「市区町村・施設名で一覧を見る」で、選んだ都道府県の保存データを市区町村・施設名で閲覧できます（距離不明の一覧で、最寄り検索ではありません）。";
      const reasons = {
        1: `位置情報の許可がありません。ブラウザの設定で許可するか、必要なら詳細から緯度・経度を手入力してください。${browseGuide}`,
        2: `現在地を取得できませんでした。必要なら詳細から緯度・経度を手入力してください。${browseGuide}`,
        3: `現在地取得がタイムアウトしました。もう一度試すか、必要なら詳細から緯度・経度を手入力してください。${browseGuide}`,
      };
      setStatus(els.geoStatus, reasons[error.code] ?? `現在地を取得できませんでした。必要なら詳細から緯度・経度を手入力してください。${browseGuide}`, true);
    },
    // maximumAge 0: a re-acquire must measure again, not silently
    // reuse a cached fix from before the user moved.
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
  );
}


/** Fill lat/lon from a chosen geocode candidate and disclose the match. */
function applyGeocodeCandidate(candidate, retrievedAt, generation) {
  if (generation !== geocodeGeneration) return;
  els.lat.value = candidate.lat.toFixed(6);
  els.lon.value = candidate.lon.toFixed(6);
  window.dispatchEvent?.(new Event("basemap-coordinates-changed")); // full-pwa only
  invalidateSearchResults();
  invalidateHazardResults();
  els.geocodeCandidates.replaceChildren();
  // Switch the dataset to the matched prefecture when the title names
  // it, so the search does not silently run against the wrong
  // prefecture's data; disclose the switch either way.
  const pref = prefectureForTitle(candidate.title);
  let prefNote;
  if (pref && els.prefecture.value !== pref.code) {
    els.prefecture.value = pref.code;
    setStatus(els.refreshStatus, "");
    void updateOfflineReadiness();
    // Deliberately NOT persisted: this prefecture was derived from
    // the typed address, and the UI promises address/results are
    // not saved. Only a prefecture the user picks themselves is
    // remembered (see the change listener in init).
    prefNote =
      `検索対象の都道府県を${pref.name}に切り替えました` +
      "（住所から推定したため、この切り替えは端末に保存しません）。";
    showPrefectureFreshnessForSelection();
    if (loaded && loaded.code !== pref.code) {
      setStatus(els.dataStatus, `${pref.name}のデータはまだ読み込まれていません。`);
    }
  } else if (pref) {
    prefNote = `検索対象は${pref.name}です。`;
  } else {
    prefNote = "都道府県が候補名から分からないため、検索対象の都道府県が合っているか確認してください。";
  }
  setStatus(
    els.geocodeStatus,
    `「${candidate.title}」の検索地点に設定しました。${prefNote}` +
    `出典: ${CSIS_GEOCODING_SOURCE_NAME} https://geocode.csis.u-tokyo.ac.jp/ / 取得時刻: ${retrievedAt}。` +
    "住所や結果は端末に保存していません。検索ボタンを押してください。",
  );
}

/**
 * Address geocoding: one of the PWA's two external requests (the
 * other is the hazard-tile fetch), sent only on this explicit
 * button press (online only), with cache:"no-store" so the address
 * query is not kept in the browser HTTP cache. Ambiguous candidates
 * are shown for the user to pick — never auto-adopted (logic.js
 * mirrors core's fail-closed selection). Failures keep the
 * existing lat/lon.
 */
async function onGeocode() {
  const query = els.address.value.trim();
  els.geocodeCandidates.replaceChildren();
  if (!query) {
    setStatus(els.geocodeStatus, "住所を入力してください（都道府県から詳しく指定すると候補が絞れます）。", true);
    return;
  }
  if (query.length > 200) {
    setStatus(els.geocodeStatus, "住所が長すぎます（200文字まで）。", true);
    return;
  }
  if (!navigator.onLine) {
    setStatus(
      els.geocodeStatus,
      "オフラインのため住所検索は使えません。現在地取得か緯度・経度の手入力を使ってください（どちらも端末の外に送信されません）。",
      true,
    );
    return;
  }
  supersedeGeolocation();
  const generation = ++geocodeGeneration;
  const restoreGeocodeFocus = disableButtonWithFocusRestore(els.geocode);
  setStatus(els.geocodeStatus, "住所を検索しています…（入力した住所文字列を東京大学CSISへ送信します。CSISシンプルジオコーディング実験を利用）");
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let bytes;
    try {
      const res = await fetch(
        `${CSIS_GEOCODING_URL}?addr=${encodeURIComponent(query)}&charset=UTF8`,
        { ...EXTERNAL_FETCH_OPTIONS, signal: controller.signal },
      );
      const geoMeta = readResponseMetadata(res);
      if (!geoMeta) {
        cancelUnreadBody(res);
        throw new Error("住所検索の応答が不正です");
      }
      if (!geoMeta.ok) {
        cancelUnreadBody(res);
        throw new Error(`住所検索が失敗しました（HTTP ${geoMeta.status}）`);
      }
      bytes = await readBoundedResponseBytes(res, MAX_GEOCODE_BYTES);
    } finally {
      clearTimeout(timer);
    }
    if (generation !== geocodeGeneration || els.address.value.trim() !== query) return;
    const retrievedAt = new Date().toISOString();
    const { candidates, selection, caution } = parseGeocodeResponseBytes(bytes, query);
    if (selection.kind !== "ambiguous") {
      applyGeocodeCandidate(selection.candidate, retrievedAt, generation);
      return;
    }
    // Ambiguous: show candidates (capped) for an explicit user pick.
    const shown = candidates.slice(0, 10);
    setStatus(
      els.geocodeStatus,
      `候補が${candidates.length}件あり一意に決まらないため、勝手に選ばず表示します。` +
      (caution ? `${caution} ` : "") +
      `当てはまる候補を選んでください${candidates.length > shown.length ? `（先頭${shown.length}件のみ表示。都道府県から詳しく指定すると絞れます）` : ""}。` +
      `出典: ${CSIS_GEOCODING_SOURCE_NAME} https://geocode.csis.u-tokyo.ac.jp/ / 取得時刻: ${retrievedAt}`,
      true,
    );
    for (const candidate of shown) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `${candidate.title}（${candidate.lat.toFixed(6)}, ${candidate.lon.toFixed(6)}）`;
      button.addEventListener("click", () =>
        applyGeocodeCandidate(candidate, retrievedAt, generation),
      );
      els.geocodeCandidates.append(button);
    }
  } catch (e) {
    if (generation !== geocodeGeneration) return;
    setStatus(
      els.geocodeStatus,
      `住所検索できませんでした: ${e.name === "AbortError" ? "タイムアウトしました（10秒）" : e.message}。` +
      "緯度・経度の入力は変更していません。現在地取得か手入力も使えます。",
      true,
    );
  } finally {
    restoreGeocodeFocus();
  }
}

/**
 * Read one pixel from a hazard tile PNG via canvas. The tile must be
 * exactly 256x256 (core parity: never rescale or read at wrong
 * coordinates). Canvas may alter RGB of semi-transparent pixels
 * (premultiplied alpha), so — as in core — legend interpretation is
 * only applied to opaque pixels, whose color canvas preserves
 * exactly; semi-transparent pixels only count as "colored".
 */
async function hazardLayerResult(layer, tile) {
  const url = hazardTileUrl(layer, tile);
  if (!url) return { layer, status: "error" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      ...EXTERNAL_FETCH_OPTIONS,
      signal: controller.signal,
    });
    const tileMeta = readResponseMetadata(res);
    if (!tileMeta) {
      cancelUnreadBody(res);
      return { layer, status: "error" };
    }
    if (tileMeta.status === 404 && !tileMeta.redirected) {
      cancelUnreadBody(res);
      return { layer, status: "no-tile" };
    }
    if (!tileMeta.ok) {
      cancelUnreadBody(res);
      return { layer, status: "error" };
    }
    const tileBytes = await readBoundedResponseBytes(res, MAX_HAZARD_TILE_BYTES);
    const bitmap = await createImageBitmap(
      new Blob([tileBytes], { type: "image/png" }),
    );
    try {
      if (bitmap.width !== HAZARD_TILE_SIZE_PX ||
          bitmap.height !== HAZARD_TILE_SIZE_PX) {
        return { layer, status: "error" };
      }
      const canvas = document.createElement("canvas");
      canvas.width = HAZARD_TILE_SIZE_PX;
      canvas.height = HAZARD_TILE_SIZE_PX;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return { layer, status: "error" };
      ctx.drawImage(bitmap, 0, 0);
      const [r, g, b, a] = ctx.getImageData(tile.pixelX, tile.pixelY, 1, 1).data;
      if (a === 0) return { layer, status: "not-colored" };
      const rgba = { r, g, b, a };
      return {
        layer,
        status: "colored",
        rgba,
        depthBand: inundationDepthBandForPixel(layer.id, rgba),
        landslideZone: landslideZoneForPixel(layer.id, rgba),
      };
    } finally {
      bitmap.close?.();
    }
  } catch {
    return { layer, status: "error" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hazard coloring for the entered coordinate: online only, explicit
 * button press only. Sends tile z/x/y (approximate area) to the
 * Hazard Map Portal; the exact coordinate/pixel stays on device and
 * nothing is stored. Every layer reports independently and
 * fail-closed — no layer is ever presented as "safe".
 */
async function onHazard() {
  els.hazardResults.replaceChildren();
  const coords = parseCoordinateInput(els.lat.value, els.lon.value);
  if (!coords) {
    setStatus(
      els.hazardStatus,
      "緯度・経度を正しく入力してください（「現在地を取得する」や住所検索でも入力できます）。",
      true,
    );
    return;
  }
  if (!navigator.onLine) {
    setStatus(
      els.hazardStatus,
      "オフラインのためハザード着色は確認できません（不明です。安全を意味しません）。避難場所検索は保存済みデータで使えます。",
      true,
    );
    return;
  }
  const tile = hazardTilePixelForLatLon(coords.lat, coords.lon);
  if (!tile) {
    setStatus(els.hazardStatus, "この座標はハザードタイルの範囲外です（不明です）。", true);
    return;
  }
  const generation = hazardGeneration;
  const targetNote =
    `対象座標: ${coords.lat.toFixed(6)}, ${coords.lon.toFixed(6)}` +
    `（タイル z${tile.zoom}/${tile.tileX}/${tile.tileY}）`;
  const restoreHazardFocus = disableButtonWithFocusRestore(els.hazard);
  setStatus(
    els.hazardStatus,
    `ハザード着色を確認しています…（タイル座標をおおよその位置として国土地理院のハザードマップポータルへ送信します）${targetNote}`,
  );
  try {
    const includeLandslide = els.includeLandslide.checked === true;
    const includeInlandFlood = els.includeInlandFlood?.checked === true;
    const results = await Promise.all(
      hazardLayersFor(includeLandslide, includeInlandFlood).map((layer) =>
        hazardLayerResult(layer, tile),
      ),
    );
    if (generation !== hazardGeneration) {
      els.hazardResults.replaceChildren();
      setStatus(
        els.hazardStatus,
        "座標または判定するレイヤーが変わったため、前の条件でのハザード着色結果は表示しません。確認し直してください。",
        true,
      );
      return;
    }
    const retrievedAt = new Date().toISOString();
    for (const result of results) {
      const li = document.createElement("li");
      li.textContent = `${result.layer.labelJa}: ${hazardResultLabel(result)}`;
      els.hazardResults.append(li);
    }
    const failed = results.filter((r) => r.status === "error").length;
    setStatus(
      els.hazardStatus,
      `${targetNote}。出典: ${HAZARD_SOURCE_NAME} / 取得時刻: ${retrievedAt}。${HAZARD_DISCLAIMER}` +
      landslideNoticeForLayers(results.map((r) => r.layer.id), includeLandslide) +
      inlandFloodNoticeForLayers(results.map((r) => r.layer.id)) +
      (failed > 0 ? ` ${failed}件のレイヤーは取得に失敗しました（不明です）。` : "") +
      "結果は端末に保存していません。",
      failed === results.length,
    );
  } finally {
    restoreHazardFocus();
  }
}

function init() {
  for (const pref of PREFECTURES) {
    const option = document.createElement("option");
    option.value = pref.code;
    option.textContent = pref.name;
    els.prefecture.append(option);
  }
  for (const type of DISASTER_TYPES) {
    const option = document.createElement("option");
    option.value = type.id;
    option.textContent = `${type.label}に指定された指定緊急避難場所のみ`;
    els.disasterType.append(option);
  }

  // Remember only the prefecture / disaster-type choice, never coordinates.
  try {
    const savedPref = localStorage.getItem(PREF_KEY);
    if (PREFECTURES.some((p) => p.code === savedPref)) els.prefecture.value = savedPref;
    const savedType = localStorage.getItem(TYPE_KEY);
    if (DISASTER_TYPES.some((t) => t.id === savedType)) els.disasterType.value = savedType;
  } catch {
    // Storage unavailable (private mode etc.) — the app still works.
  }

  els.prefecture.addEventListener("change", () => {
    setStatus(els.refreshStatus, "");
    // Only a prefecture the user picks themselves is remembered;
    // the geocode-derived switch in applyGeocodeCandidate is not.
    const pref = selectedPrefecture();
    try {
      if (pref) localStorage.setItem(PREF_KEY, pref.code);
      else localStorage.removeItem(PREF_KEY);
    } catch { /* ignore */ }
    invalidateSearchResults();
    void updateOfflineReadiness();
    showPrefectureFreshnessForSelection();
    if (!pref || loaded?.code !== pref.code) {
      setStatus(els.dataStatus, pref ? `${pref.name}のデータを読み込めます。` : "都道府県を選択してください。");
    }
  });
  els.disasterType.addEventListener("change", () => {
    try { localStorage.setItem(TYPE_KEY, els.disasterType.value); } catch { /* ignore */ }
    invalidateSearchResults();
  });
  els.petOnly?.addEventListener("change", invalidateSearchResults);
  els.limit.addEventListener("change", invalidateSearchResults);
  els.limit.addEventListener("input", invalidateSearchResults);
  for (const coordInput of [els.lat, els.lon]) {
    coordInput.addEventListener("input", () => {
      supersedeGeolocation();
      supersedeAddressLookup();
      invalidateSearchResults();
      invalidateHazardResults();
    });
  }
  els.address?.addEventListener("input", invalidateGeocodeCandidates);
  els.loadData.addEventListener("click", async () => {
    const code = els.prefecture.value;
    const generation = refreshGenerationFor(code);
    try {
      await loadPrefectureData();
    } catch (e) {
      if (generation !== refreshGenerationFor(code) || code !== els.prefecture.value) return;
      setStatus(els.dataStatus, `データを読み込めませんでした: ${e.message}`, true);
    }
  });
  els.refreshData.addEventListener("click", onForceRefresh);
  els.savedPrefectures?.addEventListener("toggle", updateSavedPrefectures);
  els.geolocate.addEventListener("click", onGeolocate);
  els.geocode?.addEventListener("click", onGeocode);
  els.hazard?.addEventListener("click", onHazard);
  els.includeLandslide?.addEventListener("change", invalidateHazardResults);
  els.includeInlandFlood?.addEventListener("change", invalidateHazardResults);
  els.search.addEventListener("click", onSearch);
  els.browse.addEventListener("click", onBrowse);
  els.browseMore?.addEventListener("click", onBrowseMore);
  els.browseQuery.addEventListener("input", () => {
    invalidateSearchResults();
    setStatus(els.browseStatus, "");
  });

  window.addEventListener("online", updateNetStatus);
  window.addEventListener("offline", updateNetStatus);
  updateNetStatus();
  loadManifest();
  if (!SHELTERS_ONLY) loadPetData();

  void updateOfflineReadiness();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("service-worker.js").catch(() => {
      setStatus(
        els.netStatus,
        "オフライン用Service Workerを登録できませんでした（HTTPSまたはlocalhostで開いてください）。オンライン検索は使えます。",
        true,
      );
      void updateOfflineReadiness();
    });
    // The shell cache is filled by the installing worker; re-check
    // once it is active so a first visit does not stay "incomplete".
    navigator.serviceWorker.ready
      .then(() => updateOfflineReadiness())
      .catch(() => {});
  }
}

init();
