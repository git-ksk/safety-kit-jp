/**
 * Pure search logic for the safety-kit-jp offline PWA.
 *
 * Dependency-free and DOM-free so the same module runs in the browser
 * (app.js) and under `node --test` (test/pwa.test.mjs).
 *
 * Semantics intentionally match @safety-kit-jp/shelters:
 * - Distance is haversine with R = 6371.0088 km.
 * - A disaster-type filter returns only 指定緊急避難場所 (kind 0)
 *   designated for that type. 指定避難所 (kind 1) are not designated
 *   per disaster type, so they are excluded when a type is given —
 *   a generic shelter may not be safe for e.g. tsunami.
 * - Invalid coordinates / unknown disaster types fail closed (throw)
 *   instead of silently searching somewhere else.
 */

/** JIS prefecture codes 01..47, same order as @safety-kit-jp/data. */
export const PREFECTURES = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
  "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県",
  "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
  "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県",
  "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
  "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
].map((name, i) => ({ code: String(i + 1).padStart(2, "0"), name }));

/**
 * Disaster types in bundled-mask bit order. This order must match
 * `disasterMaskOrder` in the data manifest and DISASTER_TYPES in
 * @safety-kit-jp/core; the build script verifies it against the manifest.
 */
export const DISASTER_TYPES = [
  { id: "flood", label: "洪水", bit: 1 << 0 },
  { id: "landslide", label: "崖崩れ・土石流・地滑り", bit: 1 << 1 },
  { id: "storm-surge", label: "高潮", bit: 1 << 2 },
  { id: "earthquake", label: "地震", bit: 1 << 3 },
  { id: "tsunami", label: "津波", bit: 1 << 4 },
  { id: "fire", label: "大規模な火事", bit: 1 << 5 },
  { id: "inland-flood", label: "内水氾濫", bit: 1 << 6 },
  { id: "volcano", label: "火山現象", bit: 1 << 7 },
];

export function disasterTypesFromMask(mask) {
  return DISASTER_TYPES.filter((t) => (mask & t.bit) !== 0);
}

export function isValidCoordinates(lat, lon) {
  return (
    typeof lat === "number" && typeof lon === "number" &&
    Number.isFinite(lat) && Number.isFinite(lon) &&
    lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
  );
}

/**
 * Parse manual lat/lon text input. Empty strings are invalid
 * (Number("") === 0 would silently search the Gulf of Guinea).
 * Returns { lat, lon } or null.
 */
export function parseCoordinateInput(latText, lonText) {
  if (typeof latText !== "string" || typeof lonText !== "string") return null;
  const latTrimmed = latText.trim();
  const lonTrimmed = lonText.trim();
  if (latTrimmed === "" || lonTrimmed === "") return null;
  const lat = Number(latTrimmed);
  const lon = Number(lonTrimmed);
  return isValidCoordinates(lat, lon) ? { lat, lon } : null;
}

/** Haversine distance in km, same formula/constant as @safety-kit-jp/shelters. */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0088;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Parse one bundled row:
 * [kind(0=指定緊急避難場所,1=指定避難所), name, address, lat, lon,
 *  disasterMask, municipality, commonId]
 * Returns a record, or null for a malformed row (counted as skipped by
 * parsePrefectureData so the UI can disclose it instead of hiding it).
 */
export function parseRow(row, prefecture) {
  if (!Array.isArray(row) || row.length < 8) return null;
  const [kind, name, address, lat, lon, mask, municipality, commonId] = row;
  if (kind !== 0 && kind !== 1) return null;
  if (typeof name !== "string" || name === "") return null;
  if (typeof address !== "string") return null;
  if (!isValidCoordinates(lat, lon)) return null;
  if (!Number.isInteger(mask) || mask < 0 || mask > 0xff) return null;
  return {
    kind: kind === 0 ? "emergency" : "shelter",
    kindLabel: kind === 0 ? "指定緊急避難場所" : "指定避難所",
    name,
    address,
    lat,
    lon,
    disasterMask: mask,
    disasterTypes: disasterTypesFromMask(mask),
    prefecture: typeof prefecture === "string" ? prefecture : "",
    municipality: typeof municipality === "string" ? municipality : "",
    commonId: typeof commonId === "string" ? commonId : "",
  };
}

/**
 * Parse a per-prefecture data file ({ prefecture, code, rows }).
 * Structural defects throw (fail-closed: never present a broken file as
 * "no shelters nearby"); individually malformed rows are skipped and
 * counted so the caller can disclose the count.
 */
export function parsePrefectureData(parsed) {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("避難所データの形式が不正です（オブジェクトではありません）");
  }
  if (typeof parsed.prefecture !== "string" || parsed.prefecture === "") {
    throw new Error("避難所データの形式が不正です（都道府県名がありません）");
  }
  if (!Array.isArray(parsed.rows)) {
    throw new Error("避難所データの形式が不正です（rows が配列ではありません）");
  }
  const records = [];
  let skipped = 0;
  for (const row of parsed.rows) {
    const record = parseRow(row, parsed.prefecture);
    if (record) records.push(record);
    else skipped += 1;
  }
  if (records.length === 0) {
    // Every prefecture has designated shelters, so an empty (or
    // all-malformed) file is corrupt, not "no shelters". Throwing here
    // keeps callers from replacing the good on-device copy with an
    // empty dataset that silently returns zero hits offline.
    throw new Error(
      "避難所データが空です（件数0のため破損と判断し、保存済みデータは置き換えません）",
    );
  }
  // Generation date of THIS file (embedded by the data update /
  // PWA build). Freshness must be judged from the data actually
  // searched, never from a separately cached manifest. Absent or
  // invalid -> null (unknown, never fresh).
  const retrievedAt =
    typeof parsed.retrievedAt === "string" &&
    !Number.isNaN(Date.parse(parsed.retrievedAt))
      ? parsed.retrievedAt
      : null;
  return { prefecture: parsed.prefecture, code: parsed.code, records, skipped, retrievedAt };
}

/**
 * Nearest-first search over already-loaded records (one prefecture in
 * this PWA — see README for the prefecture-border limitation).
 * Options: { lat, lon, disasterType?, limit?, radiusKm? }.
 * Throws on invalid coordinates or an unknown disaster type.
 */
export function searchRecords(records, options) {
  const { lat, lon, disasterType, radiusKm } = options ?? {};
  if (!isValidCoordinates(lat, lon)) {
    throw new Error(`座標が不正です: lat=${lat} lon=${lon}`);
  }
  let typeBit = 0;
  if (disasterType !== undefined && disasterType !== null && disasterType !== "") {
    const type = DISASTER_TYPES.find((t) => t.id === disasterType);
    if (!type) throw new Error(`不明な災害種別です: ${disasterType}`);
    typeBit = type.bit;
  }
  if (
    radiusKm !== undefined &&
    !(typeof radiusKm === "number" && Number.isFinite(radiusKm) && radiusKm > 0)
  ) {
    throw new Error(`検索半径が不正です: ${radiusKm}`);
  }
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);

  const hits = [];
  for (const record of records) {
    if (typeBit !== 0) {
      // Same semantics as @safety-kit-jp/shelters: 指定避難所 are not
      // designated per disaster type, so they never match a type filter.
      if (record.kind !== "emergency") continue;
      if ((record.disasterMask & typeBit) === 0) continue;
    }
    const distanceKm = haversineKm(lat, lon, record.lat, record.lon);
    if (radiusKm !== undefined && distanceKm > radiusKm) continue;
    hits.push({ ...record, distanceKm });
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  return hits.slice(0, limit);
}

/**
 * Cache Storage naming. Every cache this app creates starts with
 * CACHE_PREFIX, and cleanup must only ever delete names with that
 * prefix: Cache Storage is shared per origin, so deleting every cache
 * would wipe other apps hosted on the same origin. service-worker.js
 * duplicates these constants (it is a classic script and cannot import
 * this module); a test asserts the two stay in sync.
 */
export const CACHE_PREFIX = "safety-kit-jp-";
export const SHELL_CACHE = "safety-kit-jp-shell-v2";
export const DATA_CACHE = "safety-kit-jp-data-v1";

/** App-shell files precached by the service worker (never data files). */
export const SHELL_FILES = [
  "./",
  "index.html",
  "app.js",
  "logic.js",
  "style.css",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

export function isOwnCacheName(name) {
  return typeof name === "string" && name.startsWith(CACHE_PREFIX);
}

/**
 * Cache names that activation cleanup may delete: this app's own
 * (prefix-matched) caches other than the current shell/data caches.
 * Other apps' caches on the same origin are never returned.
 */
export function staleOwnCacheNames(names, keep = [SHELL_CACHE, DATA_CACHE]) {
  if (!Array.isArray(names)) return [];
  return names.filter((name) => isOwnCacheName(name) && !keep.includes(name));
}

/**
 * Cross-check a freshly fetched prefecture file against the manifest
 * fetched with it: the manifest's per-prefecture count must exist and
 * equal records + skipped (every row in the file). A mismatch means
 * the manifest and the data file come from different generations (or
 * one is corrupt/truncated), so the caller must keep the previously
 * saved copy instead of replacing it. Throws on any mismatch;
 * returns the expected count on success.
 */
export function validatePrefectureAgainstManifest(
  manifest,
  prefectureName,
  records,
  skipped,
) {
  const expected = manifest?.prefectureCounts?.[prefectureName];
  if (!Number.isInteger(expected) || expected <= 0) {
    throw new Error(
      `manifest.json に${prefectureName}の件数がありません（検証できないため保存済みデータは置き換えません）`,
    );
  }
  const total = (Array.isArray(records) ? records.length : 0) + (skipped ?? 0);
  if (total !== expected) {
    throw new Error(
      `避難所データの件数が manifest と一致しません（manifest: ${expected}件 / 取得データ: ${total}件）。保存済みデータは置き換えません`,
    );
  }
  return expected;
}

/**
 * Cache-busting URL for forced-refresh fetches. cache:"reload" alone
 * is not enough: if an OLD service worker (from before the reload
 * bypass existed) still controls the page, it can answer the refresh
 * fetch from its stale cache, and the page would validate and rewrite
 * that stale copy while claiming "updated". A unique query string
 * misses every cache keyed by URL (Cache Storage matching ignores
 * nothing by default), so even an old worker must go to the network.
 * The response is still stored under the canonical URL by the caller.
 * Throws on an empty token instead of silently returning a
 * cacheable URL.
 */
export function cacheBustingUrl(url, token) {
  if (typeof url !== "string" || url === "") {
    throw new Error(`URLが不正です: ${url}`);
  }
  if (typeof token !== "string" || token === "") {
    throw new Error("キャッシュ回避用トークンが空です");
  }
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}safety-kit-refresh=${encodeURIComponent(token)}`;
}

/**
 * What an explicit forced refresh re-fetches: the whole app shell, the
 * data manifest (attribution + retrievedAt), and the selected
 * prefecture's data file. Other prefectures already cached on-device
 * are intentionally not refreshed (they update when selected and
 * refreshed, or via stale-while-revalidate on a later visit).
 * Throws on an unknown prefecture code instead of guessing a URL.
 */
export function refreshPlan(prefectureCode) {
  const pref = PREFECTURES.find((p) => p.code === prefectureCode);
  if (!pref) throw new Error(`不明な都道府県コードです: ${prefectureCode}`);
  return {
    shell: [...SHELL_FILES],
    manifest: "data/manifest.json",
    prefecture: `data/${pref.code}.json`,
  };
}

/** Days after which bundled data is flagged stale (mirrors @safety-kit-jp/data). */
export const DATA_STALE_AFTER_DAYS = 30;

/**
 * Freshness of the bundled dataset from its manifest retrievedAt.
 * Returns null when it cannot be determined: callers must show the
 * date as unknown, never as fresh.
 */
export function dataFreshness(retrievedAt, now = new Date()) {
  if (typeof retrievedAt !== "string" || retrievedAt === "") return null;
  const retrievedMs = Date.parse(retrievedAt);
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (Number.isNaN(retrievedMs) || Number.isNaN(nowMs)) return null;
  // Future date = indeterminate, never fresh age 0 (would suppress
  // the stale warning forever on corrupt/mis-dated data).
  if (retrievedMs > nowMs) return null;
  const ageDays = Math.floor((nowMs - retrievedMs) / 86_400_000);
  return { ageDays, stale: ageDays > DATA_STALE_AFTER_DAYS };
}

/** Human-readable distance: metres under 1 km, else km with 1 decimal. */
export function formatDistance(distanceKm) {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return "距離不明";
  if (distanceKm < 0.995) return `約${Math.round(distanceKm * 1000)}m`;
  return `約${distanceKm.toFixed(1)}km`;
}
