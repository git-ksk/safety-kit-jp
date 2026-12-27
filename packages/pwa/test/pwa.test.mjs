import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CACHE_PREFIX,
  DATA_CACHE,
  HAZARD_LAYERS,
  PREFECTURES,
  SHELL_CACHE,
  SHELL_FILES,
  bearingDirectionLabel,
  browseRecords,
  cacheBustingUrl,
  dataFreshness,
  designationConditionsLabel,
  formatDistance,
  formatSchematicMapText,
  groupConditionsSummaryLabel,
  haversineKm,
  hazardLayersFor,
  hazardResultLabel,
  hazardTilePixelForLatLon,
  hazardTileUrl,
  inlandFloodNoticeForLayers,
  inundationDepthBandForPixel,
  landslideNoticeForLayers,
  landslideZoneForPixel,
  isOwnCacheName,
  normalizeAddressForMatch,
  parseCoordinateInput,
  parseGeocodeResponse,
  parseGeocodeResponseBytes,
  parsePetStatusOverlay,
  parsePrefectureData,
  parseRow,
  petScopeLabel,
  petStatusForShelter,
  petStatusLabel,
  projectSchematicMap,
  prefectureForTitle,
  refreshPlan,
  searchRecords,
  selectGeocodeCandidate,
  staleOwnCacheNames,
  validatePrefectureAgainstManifest,
  validatePrefectureRefresh,
} from "../public/logic.js";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(packageDir, "public");
const readPublic = (name) => readFileSync(join(publicDir, name), "utf8");

// Rows: [kind, name, address, lat, lon, mask, municipality, commonId]
// mask: tsunami=16, earthquake=8, flood=1
const rows = [
  [0, "近い津波避難場所", "横浜市西区1-1", 35.466, 139.623, 16 | 8, "横浜市", "E1"],
  [0, "遠い洪水避難場所", "横浜市港北区2-2", 35.53, 139.63, 1, "横浜市", "E2"],
  [1, "中間の指定避難所", "横浜市中区3-3", 35.44, 139.64, 0, "横浜市", "S1"],
];
const records = rows.map((r) => parseRow(r, "神奈川県"));

test("haversineKm matches @safety-kit-jp/shelters semantics", () => {
  const d = haversineKm(35.4657, 139.6223, 35.6812, 139.7671); // Yokohama -> Tokyo
  assert.ok(d > 25 && d < 30, `got ${d}`);
  assert.equal(haversineKm(35.4657, 139.6223, 35.4657, 139.6223), 0);
});

test("parseRow decodes kind and disaster mask", () => {
  assert.equal(records[0].kind, "emergency");
  assert.equal(records[0].kindLabel, "指定緊急避難場所");
  assert.deepEqual(
    records[0].disasterTypes.map((t) => t.id),
    ["earthquake", "tsunami"],
  );
  assert.equal(records[2].kind, "shelter");
  assert.deepEqual(records[2].disasterTypes, []);
});

test("parseRow rejects malformed rows instead of guessing", () => {
  assert.equal(parseRow([2, "x", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x", "y", 999, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x", "y", 35, 139, 256, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x", "y", 35, 139, 1.5, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow("nope", "神奈川県"), null);
  // Control characters in row text are malformed (Q-09 slice 54);
  // tab/newline condition text stays valid.
  assert.equal(parseRow([0, "x\u001b[2K", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  // C1 controls are malformed too (slice 62); U+00A0 is not.
  assert.equal(parseRow([0, "x\u0085", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x\u202e", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x\u061c", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x\u2060", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(parseRow([0, "x\ufeff", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.notEqual(parseRow([0, "x\u00a0y", "y", 35, 139, 0, "m", "id"], "神奈川県"), null);
  assert.equal(
    parseRow([1, "x", "y", 35, 139, 0, "m", "id", "備考\t別館\r\n2階", "", ""], "神奈川県")
      .conditions.remarks.text,
    "備考\t別館\r\n2階",
  );
});

test("parseRow carries designation conditions, v1 rows are not-collected", () => {
  // v1 (legacy 8 columns): conditions unknown （未収録）, never 記載なし;
  // the 指定避難所-only fields are not-applicable for emergency sites.
  assert.deepEqual(records[0].conditions, {
    remarks: { status: "not-collected" },
    acceptedPersons: { status: "not-applicable" },
    mayorNotes: { status: "not-applicable" },
  });
  assert.deepEqual(records[2].conditions, {
    remarks: { status: "not-collected" },
    acceptedPersons: { status: "not-collected" },
    mayorNotes: { status: "not-collected" },
  });
  // v2 (11 columns): stated text verbatim, "" is 記載なし, null is
  // not-applicable. Fixed examples mirror the ROADMAP acceptance rows.
  const muroran = parseRow(
    [0, "室蘭市防災センター", "室蘭市東町4-29-1", 42.34, 141.0, 16, "室蘭市", "E9", "津波時3階以上", null, null],
    "北海道",
  );
  assert.deepEqual(muroran.conditions.remarks, {
    status: "stated",
    text: "津波時3階以上",
  });
  const welfare = parseRow(
    [1, "旭川市立北光小学校保健室", "旭川市北門町15", 43.79, 142.36, 0, "旭川市", "S9", "", "要配慮者", "  "],
    "北海道",
  );
  assert.deepEqual(welfare.conditions, {
    remarks: { status: "not-stated" },
    acceptedPersons: { status: "stated", text: "要配慮者" },
    mayorNotes: { status: "not-stated" },
  });
  // Condition columns contradicting the kind are malformed: a null
  // where the field applies could hide an acceptance limit, and a
  // string where the schema has no column invents a field.
  assert.equal(
    parseRow([1, "x", "y", 35, 139, 0, "m", "id", "", null, ""], "神奈川県"),
    null,
  );
  assert.equal(
    parseRow([0, "x", "y", 35, 139, 0, "m", "id", "", "全員", null], "神奈川県"),
    null,
  );
  assert.equal(
    parseRow([0, "x", "y", 35, 139, 0, "m", "id", 3, null, null], "神奈川県"),
    null,
  );
  // Unknown row lengths are not guessed at.
  assert.equal(
    parseRow([0, "x", "y", 35, 139, 0, "m", "id", "備考"], "神奈川県"),
    null,
  );
  assert.equal(
    parseRow([0, "x", "y", 35, 139, 0, "m", "id", "", null, null, "余分"], "神奈川県"),
    null,
  );
});

test("designationConditionsLabel keeps stated / 記載なし / 未収録 distinct", () => {
  assert.equal(
    designationConditionsLabel(records[0]),
    "備考: 未収録（このデータ版では条件欄を収録していません）",
  );
  assert.equal(
    designationConditionsLabel(records[2]),
    "備考: 未収録（このデータ版では条件欄を収録していません）／" +
      "受入対象者: 未収録（このデータ版では条件欄を収録していません）／" +
      "その他市町村長が必要と認める事項: 未収録（このデータ版では条件欄を収録していません）",
  );
  const stated = parseRow(
    [1, "帯広市北高校", "帯広市西17条北2-1", 42.93, 143.18, 0, "帯広市", "S8", "洪水時2階以上", "", ""],
    "北海道",
  );
  assert.equal(
    designationConditionsLabel(stated),
    "備考: 洪水時2階以上／受入対象者: 記載なし／その他市町村長が必要と認める事項: 記載なし",
  );
  assert.equal(
    designationConditionsLabel(stated, { statedOnly: true }),
    "備考: 洪水時2階以上",
  );
  assert.equal(designationConditionsLabel(records[0], { statedOnly: true }), "");
  // Absent or malformed conditions (older cached logic) read as
  // 未収録, never as 記載なし or an unconditional claim.
  assert.equal(
    designationConditionsLabel({ kind: "shelter" }),
    designationConditionsLabel(records[2]),
  );
  assert.equal(
    designationConditionsLabel({
      kind: "emergency",
      conditions: {
        remarks: { status: "stated", text: "  " },
        acceptedPersons: { status: "not-applicable" },
        mayorNotes: { status: "not-applicable" },
      },
    }),
    "備考: 未収録（このデータ版では条件欄を収録していません）",
  );
});

test("groupConditionsSummaryLabel surfaces every designation's stated conditions", () => {
  const blank = parseRow(
    [0, "最寄り指定", "住所1", 35.4, 139.6, 16, "横浜市", "G1", "", null, null],
    "神奈川県",
  );
  const floor = parseRow(
    [0, "津波指定", "住所1", 35.4, 139.6, 16, "横浜市", "G2", "津波災害は３階以上", null, null],
    "神奈川県",
  );
  const floorAgain = parseRow(
    [0, "別棟指定", "住所1", 35.4, 139.6, 8, "横浜市", "G3", "津波災害は３階以上", null, null],
    "神奈川県",
  );
  const welfare = parseRow(
    [1, "福祉指定", "住所1", 35.4, 139.6, 0, "横浜市", "G4", "", "要配慮者", ""],
    "神奈川県",
  );
  // The nearest designation stating nothing must not hide another
  // designation's floor restriction behind the detail toggle.
  assert.equal(
    groupConditionsSummaryLabel([blank, floor]),
    "備考: 津波災害は３階以上",
  );
  // Identical field+text pairs collapse to one entry with the count
  // of designations carrying them; distinct fields stay distinct.
  assert.equal(
    groupConditionsSummaryLabel([floor, welfare, floorAgain]),
    "備考: 津波災害は３階以上（2件の指定）／受入対象者: 要配慮者",
  );
  // Not-collected designations are counted as unknown, never dropped
  // silently next to stated conditions.
  assert.equal(
    groupConditionsSummaryLabel([records[0], floor, records[2]]),
    "備考: 津波災害は３階以上／条件欄未収録の指定 2件（条件は不明）",
  );
  // Malformed/absent conditions resolve to not-collected, as in the
  // per-designation label.
  assert.equal(
    groupConditionsSummaryLabel([{ kind: "shelter" }]),
    "条件欄未収録の指定 1件（条件は不明）",
  );
  // All applicable fields blank: nothing for the heading (the detail
  // still shows 記載なし per designation).
  assert.equal(groupConditionsSummaryLabel([blank]), "");
  assert.equal(groupConditionsSummaryLabel([]), "");
  assert.equal(groupConditionsSummaryLabel(null), "");
});

test("parsePrefectureData rejects mixed row-format generations", () => {
  const v2 = [0, "新しい行", "住所", 35.4, 139.6, 16, "横浜市", "E7", "津波時3階以上", null, null];
  // v1 + v2 in one file: a partial update mixed generations; reading
  // it could present 未収録 as 記載なし, so it fails closed.
  assert.throws(() =>
    parsePrefectureData({ prefecture: "神奈川県", code: "14", rows: [...rows, v2] }),
  );
  // A declared version contradicting the rows is likewise rejected,
  // including an unknown declared version.
  assert.throws(() =>
    parsePrefectureData({
      prefecture: "神奈川県", code: "14", rowFormatVersion: 2, rows,
    }),
  );
  assert.throws(() =>
    parsePrefectureData({
      prefecture: "神奈川県", code: "14", rowFormatVersion: 3, rows: [v2],
    }),
  );
  const parsed = parsePrefectureData({
    prefecture: "神奈川県", code: "14", rowFormatVersion: 2, rows: [v2],
  });
  assert.equal(parsed.records[0].conditions.remarks.text, "津波時3階以上");
});

test("app renders designation conditions as plain text per designation", () => {
  const app = readPublic("app.js");
  assert.match(app, /designationConditionsLabel\(hit\)/);
  // The group heading summarises all members' conditions, not only
  // the nearest designation's, and points at the detail for which
  // designation each condition belongs to.
  assert.match(app, /groupConditionsSummaryLabel\(group\.members\)/);
  assert.match(app, /どの指定の条件かは明細で確認/);
  assert.match(app, /conditions\.textContent = designationConditionsLabel/);
  assert.match(app, /記載なし・未収録は条件がないことや開設中を意味しません/);
  // Stated source text must never be injected as HTML.
  assert.doesNotMatch(app, /innerHTML[^\n]*[Cc]ondition/);
});

test("parsePrefectureData fails closed on structure, counts skipped rows", () => {
  assert.throws(() => parsePrefectureData(null));
  assert.throws(() => parsePrefectureData({ rows: [] }));
  assert.throws(() => parsePrefectureData({ prefecture: "神奈川県", rows: {} }));
  const parsed = parsePrefectureData({
    prefecture: "神奈川県",
    code: "14",
    rows: [...rows, [9, "壊れた行", "", 0, 0, 0, "", ""]],
  });
  assert.equal(parsed.records.length, 3);
  assert.equal(parsed.skipped, 1);
});

test("parsePrefectureData rejects empty data instead of overwriting saved shelters", () => {
  // Well-formed but empty: every prefecture has designated shelters,
  // so this is corruption, not "no shelters". It must throw so the
  // caller keeps the previously saved copy.
  assert.throws(() =>
    parsePrefectureData({ prefecture: "神奈川県", code: "14", rows: [] }),
  );
  // All rows malformed is the same failure.
  assert.throws(() =>
    parsePrefectureData({
      prefecture: "神奈川県",
      code: "14",
      rows: [[9, "壊れた行", "", 0, 0, 0, "", ""]],
    }),
  );
});

test("validatePrefectureAgainstManifest cross-checks counts before replacing saved data", () => {
  const manifest = { prefectureCounts: { "神奈川県": 4 } };
  const parsed = parsePrefectureData({
    prefecture: "神奈川県",
    code: "14",
    rows: [...rows, [9, "壊れた行", "", 0, 0, 0, "", ""]],
  });
  // records (3) + skipped (1) === manifest count (4): ok.
  assert.equal(
    validatePrefectureAgainstManifest(
      manifest,
      "神奈川県",
      parsed.records,
      parsed.skipped,
    ),
    4,
  );
  // Truncated/partial data (count mismatch) must not replace saved data.
  assert.throws(() =>
    validatePrefectureAgainstManifest(manifest, "神奈川県", parsed.records, 0),
  );
  assert.throws(() =>
    validatePrefectureAgainstManifest(manifest, "神奈川県", [], 0),
  );
  // Missing manifest count cannot be verified: fail closed.
  assert.throws(() =>
    validatePrefectureAgainstManifest({}, "神奈川県", parsed.records, 1),
  );
  assert.throws(() =>
    validatePrefectureAgainstManifest(null, "神奈川県", parsed.records, 1),
  );
  assert.throws(() =>
    validatePrefectureAgainstManifest(
      { prefectureCounts: { "神奈川県": 0 } },
      "神奈川県",
      [],
      0,
    ),
  );
});

const refreshPref = { name: "神奈川県", code: "14" };
const refreshTime = "2026-10-01T00:00:00.000Z";
const refreshManifest = {
  source: { attribution: "fixture" },
  retrievedAt: refreshTime,
  prefectureCounts: { [refreshPref.name]: rows.length },
};
const refreshData = (overrides = {}) => parsePrefectureData({
  prefecture: refreshPref.name,
  code: refreshPref.code,
  retrievedAt: refreshTime,
  rows,
  ...overrides,
});

test("PWA refresh accepts only the verified count and compares the generation timestamp by instant", () => {
  assert.equal(
    validatePrefectureRefresh(refreshManifest, refreshPref, refreshData()),
    rows.length,
  );
  assert.equal(
    validatePrefectureRefresh(
      refreshManifest, refreshPref, refreshData({ retrievedAt: "2026-10-01T09:00:00+09:00" }),
    ),
    rows.length,
  );
});

test("PWA refresh rejects malformed rows even when the wire row count still matches", () => {
  const broken = refreshData({ rows: [null, ...rows.slice(1)] });
  assert.equal(broken.skipped, 1);
  assert.equal(broken.records.length + broken.skipped, rows.length);
  assert.throws(() => validatePrefectureRefresh(refreshManifest, refreshPref, broken));
});

test("PWA refresh rejects an incorrect prefecture name or code independently", () => {
  for (const data of [
    refreshData({ prefecture: "東京都" }),
    refreshData({ code: "13" }),
    refreshData({ code: undefined }),
  ]) {
    assert.throws(() => validatePrefectureRefresh(refreshManifest, refreshPref, data));
  }
});

test("PWA refresh rejects missing, invalid or mixed-generation retrieval dates", () => {
  for (const date of [undefined, "", "invalid", "2026-09-01T00:00:00.000Z"]) {
    assert.throws(() =>
      validatePrefectureRefresh(refreshManifest, refreshPref, refreshData({ retrievedAt: date })),
    );
  }
  for (const date of [undefined, "", "invalid", "2026-10-02T00:00:00.000Z"]) {
    assert.throws(() =>
      validatePrefectureRefresh({ ...refreshManifest, retrievedAt: date }, refreshPref, refreshData()),
    );
  }
});

test("PWA refresh rejects a truncated file or missing verified count", () => {
  assert.throws(() =>
    validatePrefectureRefresh(refreshManifest, refreshPref, refreshData({ rows: rows.slice(1) })),
  );
  assert.throws(() =>
    validatePrefectureRefresh({ ...refreshManifest, prefectureCounts: {} }, refreshPref, refreshData()),
  );
});

test("PWA refresh rejects row-format generation mismatch with the manifest", () => {
  const v2Rows = rows.map((r) =>
    r[0] === 0 ? [...r, "備考", null, null] : [...r, "", "要配慮者", ""],
  );
  const v2Data = refreshData({ rows: v2Rows });
  assert.equal(refreshData().rowFormatVersion, 1);
  assert.equal(v2Data.rowFormatVersion, 2);
  // A matching v2 generation passes with the same date and count.
  assert.equal(
    validatePrefectureRefresh(
      { ...refreshManifest, rowFormatVersion: 2 }, refreshPref, v2Data,
    ),
    rows.length,
  );
  // v1 rows under a v2 manifest would downgrade stated conditions
  // to 未収録; v2 rows under a legacy (absent) or explicit v1
  // manifest cannot be described by that manifest. Same retrieval
  // date and row count must not let either replace the saved copy.
  assert.throws(
    () => validatePrefectureRefresh(
      { ...refreshManifest, rowFormatVersion: 2 }, refreshPref, refreshData(),
    ),
    /行形式/,
  );
  assert.throws(
    () => validatePrefectureRefresh(refreshManifest, refreshPref, v2Data),
    /行形式/,
  );
  assert.throws(
    () => validatePrefectureRefresh(
      { ...refreshManifest, rowFormatVersion: 1 }, refreshPref, v2Data,
    ),
    /行形式/,
  );
  // An unknown manifest version is never guessed at.
  for (const version of [3, "2", null]) {
    assert.throws(
      () => validatePrefectureRefresh(
        { ...refreshManifest, rowFormatVersion: version }, refreshPref, refreshData(),
      ),
      /rowFormatVersion/,
    );
  }
});

test("legacy saved PWA data keeps its tolerant read path without gaining refresh eligibility", () => {
  const legacy = refreshData({ retrievedAt: undefined, rows: [...rows, null] });
  assert.equal(legacy.retrievedAt, null);
  assert.equal(legacy.skipped, 1);
  assert.equal(legacy.records.length, rows.length);
  assert.throws(() => validatePrefectureRefresh(refreshManifest, refreshPref, legacy));
});

test("cacheBustingUrl makes refresh fetches miss even an old service worker cache", () => {
  assert.equal(
    cacheBustingUrl("data/14.json", "abc"),
    "data/14.json?safety-kit-refresh=abc",
  );
  assert.equal(
    cacheBustingUrl("index.html?x=1", "a b"),
    "index.html?x=1&safety-kit-refresh=a%20b",
  );
  assert.throws(() => cacheBustingUrl("data/14.json", ""));
  assert.throws(() => cacheBustingUrl("", "abc"));
});

test("searchRecords sorts nearest first and respects limit/radius", () => {
  const hits = searchRecords(records, { lat: 35.4657, lon: 139.6223 });
  assert.equal(hits[0].name, "近い津波避難場所");
  const distances = hits.map((h) => h.distanceKm);
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b));
  assert.equal(
    searchRecords(records, { lat: 35.4657, lon: 139.6223, limit: 1 }).length,
    1,
  );
  assert.equal(
    searchRecords(records, { lat: 35.4657, lon: 139.6223, radiusKm: 1 }).length,
    1,
  );
});

test("disaster-type filter returns only designated emergency sites", () => {
  const hits = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, disasterType: "tsunami",
  });
  assert.deepEqual(hits.map((h) => h.name), ["近い津波避難場所"]);
  // The 指定避難所 is closer than the flood site but must never match a
  // type filter: it is not designated per disaster type.
  const flood = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, disasterType: "flood",
  });
  assert.deepEqual(flood.map((h) => h.name), ["遠い洪水避難場所"]);
});

test("searchRecords fails closed on invalid input", () => {
  assert.throws(() => searchRecords(records, { lat: 999, lon: 0 }));
  assert.throws(() => searchRecords(records, { lat: 35, lon: 139, disasterType: "meteor" }));
  assert.throws(() => searchRecords(records, { lat: 35, lon: 139, radiusKm: -1 }));
});

test("browseRecords matches municipality/facility name without coordinates, distance unknown", () => {
  const browseRows = [
    [1, "横浜市立カタカナ小学校", "横浜市西区1-1", 35.466, 139.623, 0, "横浜市", "B1"],
    [0, "川崎の津波避難場所", "川崎市川崎区2-2", 35.53, 139.70, 16, "川崎市", "B2"],
    [1, "横浜市立あおぞら中学校", "横浜市中区3-3", 35.44, 139.64, 0, "横浜市", "B3"],
  ];
  const browseData = browseRows.map((r) => parseRow(r, "神奈川県"));
  // Municipality match: both Yokohama rows, name order, no distance.
  const byCity = browseRecords(browseData, { query: "横浜市" });
  assert.equal(byCity.total, 2);
  assert.deepEqual(byCity.hits.map((h) => h.name),
    ["横浜市立あおぞら中学校", "横浜市立カタカナ小学校"]);
  assert.ok(byCity.hits.every((h) => h.distanceKm === null),
    "browse hits must never carry a fabricated distance");
  // Facility-name match, incl. halfwidth-kana query via NFKC.
  assert.equal(browseRecords(browseData, { query: "ｶﾀｶﾅ小学校" }).total, 1);
  // Multiple terms must all match (municipality + facility name).
  assert.equal(browseRecords(browseData, { query: "横浜市 中学校" }).total, 1);
  assert.equal(browseRecords(browseData, { query: "川崎市 中学校" }).total, 0);
  // Order is municipality/name, never nearest-first: the Kawasaki
  // row sorts before Yokohama rows regardless of any position.
  const all = browseRecords(browseData, { query: "市" });
  assert.equal(all.hits[0].municipality, "川崎市");
  // Truncation is disclosed through total vs hits.
  const limited = browseRecords(browseData, { query: "市", limit: 2 });
  assert.equal(limited.total, 3);
  assert.equal(limited.hits.length, 2);
  // No match is an empty list, not an error and not "safe".
  assert.deepEqual(browseRecords(browseData, { query: "存在しない市" }),
    { total: 0, facilityTotal: 0, groups: [], hits: [], offset: 0, townPartIgnored: false });
});

test("browseRecords keeps disaster/pet filters fail-closed", () => {
  // Disaster-type filter: only designated emergency sites, as search.
  const tsunami = browseRecords(records, { query: "横浜市", disasterType: "tsunami" });
  assert.deepEqual(tsunami.hits.map((h) => h.name), ["近い津波避難場所"]);
  assert.throws(() => browseRecords(records, { query: "" }));
  assert.throws(() => browseRecords(records, { query: "  " }));
  assert.throws(() => browseRecords(records, { query: "横浜市", disasterType: "meteor" }));
  assert.throws(() => browseRecords(records, { query: "横浜市", petAccompanied: true, petRecords: null }));
  const hits = browseRecords(records, { query: "横浜市", petRecords: null });
  assert.ok(hits.hits.every((h) => h.pet.status === "unknown" && h.pet.dataAvailable === false));
});

test("parseCoordinateInput rejects empty/non-numeric text", () => {
  assert.deepEqual(parseCoordinateInput("35.4657", "139.6223"), {
    lat: 35.4657, lon: 139.6223,
  });
  assert.equal(parseCoordinateInput("", "139.6223"), null);
  assert.equal(parseCoordinateInput("35.4657", "  "), null);
  assert.equal(parseCoordinateInput("abc", "139.6223"), null);
  assert.equal(parseCoordinateInput("91", "139.6223"), null);
});

test("formatDistance uses metres under 1km", () => {
  assert.equal(formatDistance(0.42), "約420m");
  assert.equal(formatDistance(1.24), "約1.2km");
  assert.equal(formatDistance(Number.NaN), "距離不明");
});

test("manifest.webmanifest is valid and its icons exist", () => {
  const manifest = JSON.parse(readPublic("manifest.webmanifest"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.lang, "ja");
  assert.ok(manifest.name && manifest.short_name && manifest.start_url);
  const sizes = manifest.icons.map((i) => i.sizes);
  assert.ok(sizes.includes("192x192") && sizes.includes("512x512"));
  for (const icon of manifest.icons) {
    assert.ok(existsSync(join(publicDir, icon.src)), `missing icon ${icon.src}`);
  }
});

test("service worker precaches only the shell, never prefecture data", () => {
  const sw = readPublic("service-worker.js");
  const shellBlock = sw.match(/SHELL_FILES = \[([\s\S]*?)\]/)[1];
  for (const file of ["index.html", "app.js", "logic.js", "style.css", "manifest.webmanifest"]) {
    assert.ok(shellBlock.includes(`"${file}"`), `shell precache misses ${file}`);
    assert.ok(existsSync(join(publicDir, file)), `missing shell file ${file}`);
  }
  assert.ok(!shellBlock.includes("data/"), "prefecture data must not be precached");
  assert.ok(!sw.includes("staleWhileRevalidate"), "worker does not overwrite validated data");
  // The service worker duplicates logic.js cache constants (classic
  // script, no imports); they must agree exactly.
  assert.equal(sw.match(/CACHE_PREFIX = "([^"]+)"/)[1], CACHE_PREFIX);
  assert.equal(sw.match(/SHELL_CACHE = "([^"]+)"/)[1], SHELL_CACHE);
  assert.equal(SHELL_CACHE, "safety-kit-jp-shell-v100");
  assert.equal(sw.match(/DATA_CACHE = "([^"]+)"/)[1], DATA_CACHE);
  const swShellFiles = [...shellBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(swShellFiles, SHELL_FILES);
  assert.equal(swShellFiles.length, 15);
  assert.ok(swShellFiles.includes("about.html"), "details page is precached for offline use");
  assert.deepEqual(swShellFiles.filter((name) => name.startsWith("basemap")), [
    "basemap.js", "basemap-ui.js", "basemap.css",
  ]);
  assert.ok(SHELL_CACHE.startsWith(CACHE_PREFIX));
  assert.ok(DATA_CACHE.startsWith(CACHE_PREFIX));
});

test("cache cleanup is scoped to this app's prefix, never other apps", () => {
  const names = [
    SHELL_CACHE,
    DATA_CACHE,
    "safety-kit-jp-shell-v1", // own stale shell: deletable
    "safety-kit-jp-data-v0", // own stale data: deletable
    "safety-kit-jp-shell-v9999", // noncurrent shell: deletable even on rollback
    "safety-kit-jp-data-v9999", // newer version (rollback): keep
    "other-app-shell-v3", // another app on the same origin: keep
    "workbox-precache-v2-https://example.com/", // keep
    "safety-kit-jp", // no trailing dash: not ours by the prefix rule
    "xsafety-kit-jp-shell-v1", // prefix must anchor at the start
    "",
  ];
  assert.deepEqual(staleOwnCacheNames(names), [
    "safety-kit-jp-shell-v1",
    "safety-kit-jp-data-v0",
    "safety-kit-jp-shell-v9999",
  ]);
  assert.equal(isOwnCacheName(SHELL_CACHE), true);
  assert.equal(isOwnCacheName("other-app-shell-v3"), false);
  assert.equal(isOwnCacheName(undefined), false);
  assert.deepEqual(staleOwnCacheNames("not-an-array"), []);
  // The service worker's activate handler must apply the same scoping
  // (regression: it used to delete every cache on the origin).
  const sw = readPublic("service-worker.js");
  const activate = sw.slice(sw.indexOf('"activate"'), sw.indexOf('"fetch"'));
  assert.ok(activate.includes("key.startsWith(CACHE_PREFIX)"));
  assert.ok(activate.includes("key !== SHELL_CACHE"));
  assert.ok(activate.includes("key !== DATA_CACHE"));
  assert.ok(activate.includes("!isNewerOwnDataCacheName(key)"));
});

test("refreshPlan contains only data, never the app shell", () => {
  // Default generation is v2 (data/v2/); legacy is the explicit
  // fallback generation. Manifest and prefecture always share one
  // generation path; the pet overlay never moves into data/v2/.
  const plan = refreshPlan("14");
  assert.equal(plan.shell, undefined);
  assert.equal(plan.generation, "v2");
  assert.equal(plan.manifest, "data/v2/manifest.json");
  assert.equal(plan.pet, "data/pet-status.json");
  assert.equal(plan.prefecture, "data/v2/14.json");
  const legacy = refreshPlan("14", "legacy");
  assert.equal(legacy.generation, "legacy");
  assert.equal(legacy.manifest, "data/manifest.json");
  assert.equal(legacy.pet, "data/pet-status.json");
  assert.equal(legacy.prefecture, "data/14.json");
  assert.throws(() => refreshPlan("99"));
  assert.throws(() => refreshPlan(""));
  assert.throws(() => refreshPlan(undefined));
  assert.throws(() => refreshPlan("14", "v3"));
});

test("forced refresh bypasses caches, validates before replacing saved data", () => {
  const sw = readPublic("service-worker.js");
  // reload/no-store non-navigation requests go network-only in the SW,
  // so a refresh can never silently serve the stale copy as "updated".
  assert.ok(sw.includes('request.cache === "reload"'));
  assert.ok(sw.includes('request.cache === "no-store"'));

  const html = readPublic("index.html");
  assert.ok(html.includes('id="refresh-data"'), "refresh button exists");
  assert.ok(html.includes('id="refresh-status"'), "refresh status exists");
  assert.ok(html.includes("他の都道府県の保存済みデータは更新されません"));

  const app = readPublic("app.js");
  assert.ok(app.includes('cache: "reload"'), "refresh re-fetches bypassing caches");
  // Cache-busting URLs too: an old service worker that predates the
  // reload bypass must not answer a refresh from its stale cache and
  // have it rewritten as "updated".
  assert.ok(app.includes("cacheBustingUrl(url, refreshToken)"));
  // A pending new service worker is disclosed, not claimed as latest.
  assert.ok(app.includes("registration.waiting"));
  assert.ok(app.includes("再読み込みすると有効になります"));
  assert.ok(app.includes("検証が完了するまでは現在の版を使います"));
  assert.ok(app.includes("オフラインのため更新できません"), "offline is honest");
  assert.ok(app.includes("保存済みのデータは変更していません"), "failure keeps saved data");
  // Validation must happen before any cache write in the refresh path.
  // fetchValidatedPrefecture (logic.js) fetches one generation only
  // and runs the strict manifest/prefecture validation; the refresh
  // path must complete it before touching any cache.
  const refresh = app.slice(app.indexOf("async function onForceRefresh"));
  const strictValidation = refresh.indexOf("fetchValidatedPrefecture(");
  const firstCacheAccess = refresh.indexOf("caches.open");
  assert.ok(
    strictValidation >= 0 && firstCacheAccess > strictValidation,
    "strict validation must run before caches are touched",
  );
  const logic = readPublic("logic.js");
  const fetchValidated = logic.slice(
    logic.indexOf("export async function fetchValidatedPrefecture"),
    logic.indexOf("export async function fetchDataManifest"),
  );
  assert.ok(fetchValidated.includes("validatePrefectureRefresh(manifest, pref, data)"));
  assert.ok(fetchValidated.includes("!meta.redirected && meta.status === 404"));
  // Same for the normal load path: a corrupt response must not
  // overwrite the good on-device copy, and saved copies of both
  // generations are read before any download.
  const load = app.slice(
    app.indexOf("async function fetchAndCachePrefecture"),
    app.indexOf("async function loadPrefectureData"),
  );
  assert.ok(load.indexOf("selectSavedPrefecture(") < load.indexOf("fetchValidatedPrefecture("));
  assert.ok(load.indexOf("fetchValidatedPrefecture(") < load.indexOf("saveRefreshedPrefecture("));
  assert.ok(load.includes("selectSavedPrefecture(pref, (path) => cache.match(path))"));
});

test("UI shows attribution/disclaimer; address/hazard use explicit buttons and basemap discloses before search", () => {
  const html = readPublic("index.html");
  assert.ok(html.includes("出典：国土地理院"));
  assert.ok(html.includes("公式の緊急速報"));
  assert.ok(html.includes("県境"), "prefecture-border limitation is disclosed");
  assert.ok(html.includes('id="manifest-date"'), "manifest date is shown separately");
  assert.ok(html.includes('id="prefecture-data-date"'), "loaded prefecture date is shown separately");
  const app = readPublic("app.js");
  // External requests are only the user-pressed CSIS address search and
  // hazard tile fetches, built from logic.js constants — no other
  // external fetch, and address/coords/results are never persisted.
  assert.ok(!/fetch\(\s*["'`]https?:/.test(app), "no hardcoded external fetch");
  assert.ok(app.includes("CSIS_GEOCODING_URL"), "geocode endpoint from logic.js");
  assert.ok(html.includes('id="address"'), "address input exists");
  assert.ok(html.includes("住所文字列が東京大学CSIS"), "address sending is disclosed");
  assert.ok(html.includes("CSISシンプルジオコーディング実験を利用"), "CSIS notice shown");
  assert.ok(html.includes('href="https://geocode.csis.u-tokyo.ac.jp/"'), "CSIS link shown");
  assert.ok(app.includes("hazardTileUrl"), "hazard tile URL from logic.js");
  assert.ok(html.includes('id="hazard"'), "hazard button exists");
  assert.ok(html.includes('id="include-landslide"'), "landslide opt-in checkbox exists");
  assert.ok(html.includes("神奈川・京都・和歌山・広島・長崎・鳥取"), "conditional prefectures disclosed");
  assert.ok(html.includes("土砂災害は未判定です"), "landslide 未判定 disclosed");
  assert.ok(html.includes("タイルの座標"), "tile-coordinate sending is disclosed");
  assert.ok(html.includes("着色なし・タイルなしは安全を意味しません"));
  assert.ok(html.includes("出典：ハザードマップポータルサイト（国土地理院）"));
  assert.ok(!app.includes("localStorage.setItem(PREF_KEY, els.address"), "address not persisted");
  assert.ok(!app.includes("localStorage.setItem(PREF_KEY, els.lat"), "coords not persisted");
  // PWA-UX-1: the geolocation button only fills coordinates, so its
  // label must not promise a search; after a fix the user confirms
  // the prefecture (the previous choice is never auto-applied), and
  // without coordinates the saved prefecture data stays browsable by
  // municipality / facility name as a distance-unknown list.
  assert.ok(html.includes('id="geolocate" type="button" aria-describedby="basemap-disclosure">現在地を取得する</button>'));
  assert.ok(!html.includes("現在地を取得して探す"));
  assert.ok(html.includes("都道府県を確認してから"));
  assert.ok(html.includes("前回選んだ都道府県は"));
  assert.ok(html.includes('id="browse-query"'), "browse query input exists");
  assert.ok(html.includes('id="browse" type="button">市区町村・施設名で一覧を見る</button>'));
  assert.ok(html.includes("最寄り検索ではなく"), "browse list distinguished from nearest search");
  assert.ok(app.includes("browseRecords"), "browse uses on-device logic");
  assert.ok(app.includes("前回選んだ都道府県は自動で適用していません"));
  assert.ok(app.includes("距離不明の一覧（最寄り検索ではありません）"));
  assert.equal(PREFECTURES.length, 47);
  assert.equal(PREFECTURES[13].name, "神奈川県");
});

test("build script assembles a complete dist/ with validated data", () => {
  const out = mkdtempSync(join(tmpdir(), "skj-pwa-test-"));
  try {
    execFileSync(
      process.execPath,
      [join(packageDir, "scripts", "build.mjs"), "--out", out],
      { stdio: "pipe" },
    );
    for (const file of [
      "index.html", "app.js", "logic.js", "style.css",
      "manifest.webmanifest", "service-worker.js",
      "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png",
      "data/manifest.json", "data/pet-status.json",
    ]) {
      assert.ok(existsSync(join(out, file)), `dist misses ${file}`);
    }
    for (const pref of PREFECTURES) {
      assert.ok(
        existsSync(join(out, "data", `${pref.code}.json`)),
        `dist misses data/${pref.code}.json`,
      );
    }
    const manifest = JSON.parse(readFileSync(join(out, "data", "manifest.json"), "utf8"));
    assert.ok(manifest.source.attribution.includes("国土地理院"));
    assert.ok(manifest.retrievedAt);
    // The pet overlay shipped in dist/ must pass the same validation
    // the app applies at runtime, with sourced records only.
    const pet = parsePetStatusOverlay(
      JSON.parse(readFileSync(join(out, "data", "pet-status.json"), "utf8")),
    );
    assert.equal(
      pet.coverage.records,
      pet.coverage.allowed + pet.coverage.notAllowed,
    );
    for (const record of pet.records) {
      assert.ok(record.source.name && record.source.url && record.source.retrievedAt);
    }
    // Every file the service worker precaches exists in dist/.
    const sw = readFileSync(join(out, "service-worker.js"), "utf8");
    const shellBlock = sw.match(/SHELL_FILES = \[([\s\S]*?)\]/)[1];
    for (const [, file] of shellBlock.matchAll(/"([^"]+)"/g)) {
      if (file === "./") continue;
      assert.ok(existsSync(join(out, file)), `precached file missing in dist: ${file}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("build refuses duplicate JSON keys in bundled data (Q-09 slice 49)", () => {
  const root = mkdtempSync(join(tmpdir(), "skj-pwa-build-dup-"));
  try {
    mkdirSync(join(root, "pwa", "scripts"), { recursive: true });
    mkdirSync(join(root, "pwa", "public"), { recursive: true });
    mkdirSync(join(root, "data", "data"), { recursive: true });
    copyFileSync(join(packageDir, "scripts", "build.mjs"), join(root, "pwa", "scripts", "build.mjs"));
    copyFileSync(join(packageDir, "scripts", "update-check-merge.mjs"), join(root, "pwa", "scripts", "update-check-merge.mjs"));
    copyFileSync(join(packageDir, "public", "logic.js"), join(root, "pwa", "public", "logic.js"));
    writeFileSync(join(root, "pwa", "package.json"), '{"type":"module"}');
    const manifestPath = join(root, "data", "data", "manifest.json");
    const out = join(root, "out");
    const run = () => spawnSync(
      process.execPath,
      [join(root, "pwa", "scripts", "build.mjs"), "--out", out],
      { encoding: "utf8" },
    );
    // A second retrievedAt must not conceal the first generation.
    writeFileSync(manifestPath,
      '{"retrievedAt":"2026-01-01T00:00:00Z","retrievedAt":"2026-01-02T00:00:00Z","source":{"attribution":"x"}}');
    const dup = run();
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /data manifest is not valid JSON.*duplicate JSON object key/);
    assert.equal(existsSync(out), false, "no dist is produced from ambiguous data");
    // Sibling objects may still reuse a key; the build then fails on
    // the next real validation, proving rejection left no stale state.
    writeFileSync(manifestPath,
      '{"a":{"retrievedAt":1},"b":{"retrievedAt":2},"source":{}}');
    const sibling = run();
    assert.notEqual(sibling.status, 0);
    assert.match(sibling.stderr, /lacks source\.attribution or retrievedAt/);
    assert.doesNotMatch(sibling.stderr, /duplicate JSON object key/);
    // Control characters in the manifest attribution refuse the build
    // without echoing the value (Q-09 slice 56).
    writeFileSync(manifestPath, JSON.stringify({
      retrievedAt: "2026-01-01T00:00:00Z",
      source: { attribution: "fixture\u001b[2K" },
    }));
    const ctrl = run();
    assert.notEqual(ctrl.status, 0);
    assert.match(ctrl.stderr, /contains a control character/);
    assert.ok(!ctrl.stderr.includes("\u001b"), "diagnostic echoes no ESC");
    assert.equal(existsSync(out), false, "no dist is produced from malformed data");
    writeFileSync(manifestPath, JSON.stringify({
      retrievedAt: "2026-01-01T00:00:00Z",
      source: { attribution: ["not primitive attribution"] },
    }));
    const nonString = run();
    assert.notEqual(nonString.status, 0);
    assert.match(nonString.stderr, /metadata field is not a string/);
    assert.doesNotMatch(nonString.stderr, /not primitive attribution/);
    assert.equal(existsSync(out), false, "no dist is produced from malformed metadata");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shelters-only build includes only basemap and omits other excluded controls and overlay", () => {
  const out = mkdtempSync(join(tmpdir(), "skj-pwa-shelters-release-"));
  try {
    execFileSync(process.execPath, [
      join(packageDir, "scripts", "build.mjs"), "--shelters-only", "--out", out,
    ], { stdio: "pipe" });
    const html = readFileSync(join(out, "index.html"), "utf8");
    assert.match(html, /data-profile="shelters-only"/);
    assert.match(html, /Content-Security-Policy.*connect-src 'self'/);
    assert.equal((html.match(/Content-Security-Policy/g) ?? []).length, 1);
    assert.match(html, /name="referrer" content="no-referrer"/);
    assert.match(html, /id="search"/);
    assert.match(html, /id="refresh-data"/);
    // The coordinate-free browse fallback is part of shelter search,
    // so the shelters-only build keeps it (and the honest GPS label).
    assert.match(html, /id="geolocate" type="button" aria-describedby="basemap-disclosure">現在地を取得する<\/button>/);
    assert.match(html, /id="browse-query"/);
    assert.match(html, /id="browse" type="button">市区町村・施設名で一覧を見る<\/button>/);
    assert.match(html, /最寄り検索ではなく/);
    // Long explanations live on the precached details page; the link
    // from the first screen must not be broken in the public build,
    // and the details page ships no script or excluded feature.
    assert.match(html, /<a href="about\.html">詳しく見る<\/a>/);
    const about = readFileSync(join(out, "about.html"), "utf8");
    assert.match(about, /<h1 id="about-heading">詳しい説明<\/h1>/);
    assert.match(about, /<a href="index\.html">避難場所検索へ戻る<\/a>/);
    assert.match(about, /機内モードで開き直して/);
    assert.doesNotMatch(about, /<script|CSIS|ペット同行|geocode[.]csis|disaportaldata/);
    assert.match(html, /hinanmap[.]gsi[.]go[.]jp/);
    assert.match(html, /取得日|自治体/);
    assert.doesNotMatch(html, /id="(?:pet-only|geocode|hazard|address|include-landslide|include-inland-flood)"/);
    assert.doesNotMatch(html, /CSIS|ペット同行|地図タイルを国土地理院へ送信/);
    assert.ok(!existsSync(join(out, "data", "pet-status.json")));
    // Public basemap: UI, modules, Leaflet assets, disclosure, and
    // attribution ship; address/hazard/pet controls remain excluded.
    for (const file of [
      "basemap.js", "basemap-ui.js", "basemap.css",
      "vendor/leaflet-1.9.4/leaflet.js",
      "vendor/leaflet-1.9.4/leaflet.css",
      "vendor/leaflet-1.9.4/LICENSE",
    ]) assert.ok(existsSync(join(out, file)), file);
    assert.match(html, /id="basemap-show"[^>]*>地図を表示<\/button>/);
    assert.match(html, /id="basemap-view"/);
    assert.match(html, /外部送信機能は、検索後の標準表示（設定で停止可）・明示操作の背景地図だけです/);
    assert.match(html, /出典：<a href="https:\/\/maps\.gsi\.go\.jp\/development\/ichiran\.html">国土地理院（地理院タイル）<\/a>/);
    assert.doesNotMatch(html, /地図を表示（開発版）|住所検索は入力した住所文字列|ハザード着色確認と背景地図/);
    const publicBasemapUi = readFileSync(join(out, "basemap-ui.js"), "utf8");
    assert.match(publicBasemapUi, /背景地図を表示しています。地図の見え方は安全性を示しません/);
    assert.doesNotMatch(publicBasemapUi, /背景地図を表示しています（開発版）/);
    const csp = html.match(/Content-Security-Policy" content="([^"]*)"/)?.[1];
    assert.equal(csp,
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https://cyberjapandata.gsi.go.jp; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'");
    const limitedWorker = readFileSync(join(out, "service-worker.js"), "utf8");
    assert.equal(limitedWorker.match(/const SHELL_CACHE = "([^"]+)"/)?.[1],
      "safety-kit-shelters-shell-v93");
    const limitedShellFiles = limitedWorker.match(/SHELL_FILES = \[([\s\S]*?)\]/)?.[1];
    assert.deepEqual([...limitedShellFiles.matchAll(/"([^"]+)"/g)].map((m) => m[1]), [
      "./", "index.html", "about.html", "app.js", "logic.js", "style.css",
      "basemap.js", "basemap-ui.js", "basemap.css",
      "vendor/leaflet-1.9.4/leaflet.js", "vendor/leaflet-1.9.4/leaflet.css",
      "manifest.webmanifest",
      "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png",
    ]);
    for (const pref of PREFECTURES) assert.ok(existsSync(join(out, "data", pref.code + ".json")));
    for (const file of ["service-worker.js", "logic.js"]) {
      const js = readFileSync(join(out, file), "utf8");
      assert.match(js, /safety-kit-shelters-shell-/);
      assert.match(js, /safety-kit-shelters-data-v1/);
      assert.doesNotMatch(js, /safety-kit-jp-(?:shell|data)-/);
    }
    // Basemap notification hooks survive into the public build and
    // no full-build marker remains in the shipped shell.
    const publicApp = readFileSync(join(out, "app.js"), "utf8");
    assert.equal((publicApp.match(/basemap-(?:coordinates-changed|browse-started|results-changed)/g) ?? []).length, 7);
    const publicLogic = readFileSync(join(out, "logic.js"), "utf8");
    for (const asset of ["basemap.js", "basemap-ui.js", "basemap.css",
      "vendor/leaflet-1.9.4/leaflet.js", "vendor/leaflet-1.9.4/leaflet.css"]) {
      assert.ok(publicLogic.includes(`"${asset}"`), asset);
    }
    assert.doesNotMatch(publicApp + publicLogic + limitedWorker, /full-pwa only/);
    // Absent optional-feature elements (hazard-status etc.) must not
    // break geolocation in the public shell.
    assert.match(publicApp, /function setStatus\(el, text, isError = false\) \{[\s\S]*?if \(!el\) return;/);
    // No excluded-service endpoint ships in any text asset, even in
    // runtime-gated code paths copied from the full build.
    for (const file of ["index.html", "about.html", "app.js", "logic.js", "service-worker.js", "style.css", "manifest.webmanifest", "basemap.js", "basemap-ui.js", "basemap.css"]) {
      const text = readFileSync(join(out, file), "utf8");
      assert.doesNotMatch(text, /geocode[.]csis|disaportaldata/, file);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("dataFreshness flags bundled data older than 30 days, null when unknown", () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  assert.deepEqual(dataFreshness("2026-12-08T00:00:00.000Z", now), { ageDays: 1, stale: false });
  assert.deepEqual(dataFreshness("2026-10-01T00:00:00.000Z", now), { ageDays: 69, stale: true });
  for (const bad of [undefined, null, "", "not-a-date", 42]) {
    assert.equal(dataFreshness(bad, now), null, JSON.stringify(bad));
  }
  // Future retrievedAt is indeterminate, never fresh.
  assert.equal(dataFreshness("2027-01-01T00:00:00.000Z", now), null);
  assert.equal(dataFreshness("2999-01-01T00:00:00.000Z", now), null);
});

test("parsePrefectureData carries the file generation date, null when absent", () => {
  const row = [0, "避難場所", "住所", 35.4, 139.6, 1, "市", "E1"];
  const dated = parsePrefectureData({
    prefecture: "神奈川県", code: "14",
    retrievedAt: "2026-10-01T00:00:00.000Z", rows: [row],
  });
  assert.equal(dated.retrievedAt, "2026-10-01T00:00:00.000Z");
  // Old saved copy without a date: unknown, never borrowed/fresh.
  const undated = parsePrefectureData({ prefecture: "神奈川県", code: "14", rows: [row] });
  assert.equal(undated.retrievedAt, null);
  const garbage = parsePrefectureData({
    prefecture: "神奈川県", code: "14", retrievedAt: "garbage", rows: [row],
  });
  assert.equal(garbage.retrievedAt, null);
});

// Pet-accompaniment overlay fixtures (sourced records only).
const petSource = {
  name: "松戸市「風水害時の避難所開設基準について」",
  url: "https://www.city.matsudo.chiba.jp/kurashi/anzen_anshin/sonae/hinanbasho/saigai_hinanjo.html",
  retrievedAt: "2026-12-09",
};
const petRecords = [
  {
    commonId: "E1", name: "近い津波避難場所", status: "allowed",
    note: "風水害時のみ", source: petSource,
  },
  {
    commonId: "E2", name: "遠い洪水避難場所", status: "not-allowed",
    source: petSource,
  },
];

test("parsePetStatusOverlay validates sourced records and counts coverage", () => {
  const parsed = parsePetStatusOverlay({ version: 1, records: petRecords });
  assert.deepEqual(parsed.coverage, { records: 2, allowed: 1, notAllowed: 1 });
  assert.deepEqual(
    parsePetStatusOverlay({ version: 1, records: [] }).coverage,
    { records: 0, allowed: 0, notAllowed: 0 },
  );
});

test("parsePetStatusOverlay fails closed on unsourced or malformed records", () => {
  const bad = (records) => () => parsePetStatusOverlay({ version: 1, records });
  assert.throws(() => parsePetStatusOverlay(null));
  assert.throws(() => parsePetStatusOverlay({ version: 2, records: [] }));
  assert.throws(() => parsePetStatusOverlay({ version: 1, records: {} }));
  // unknown is derived, never stored.
  assert.throws(bad([{ ...petRecords[0], status: "unknown" }]));
  // Source name / URL / verification date are all required.
  assert.throws(bad([{ ...petRecords[0], source: { ...petSource, name: "" } }]));
  assert.throws(bad([{ ...petRecords[0], source: { ...petSource, url: "ftp://x" } }]));
  assert.throws(bad([{ ...petRecords[0], source: { ...petSource, retrievedAt: "nope" } }]));
  assert.throws(bad([{ name: "x", status: "allowed", source: petSource }]),
    "needs commonId or coordinates");
  assert.throws(bad([petRecords[0], petRecords[0]]), "duplicate commonId");
  // Control characters in overlay text fail closed (Q-09 slice 55).
  assert.throws(bad([{ ...petRecords[0], name: "近い津波避難場所\u001b[2K" }]));
  assert.throws(bad([{ ...petRecords[0], note: "風水害時のみ\u0000" }]));
});

test("pet direct lookup uses the same overlay text guard as parsing", () => {
  const good = { ...petRecords[0], note: "備考\r\n対象\t小型犬" };
  assert.equal(petStatusForShelter(records[0], [good]).note, good.note);
  for (const bad of [
    { ...good, name: "避難所\u0000" },
    { ...good, note: "備考\u007f" },
    { ...good, source: { ...petSource, updatedAt: "2026-12\u0000" } },
  ]) {
    assert.deepEqual(petStatusForShelter(records[0], [good, bad]), { status: "unknown" });
  }
});

test("petStatusForShelter: sourced status, unknown when unmatched or conflicting", () => {
  assert.equal(petStatusForShelter(records[0], petRecords).status, "allowed");
  assert.equal(petStatusForShelter(records[0], petRecords).source.name, petSource.name);
  assert.equal(petStatusForShelter(records[0], petRecords).note, "風水害時のみ");
  assert.equal(petStatusForShelter(records[1], petRecords).status, "not-allowed");
  // No matching record: unknown, never not-allowed.
  assert.deepEqual(petStatusForShelter(records[2], petRecords), { status: "unknown" });
  assert.deepEqual(petStatusForShelter(records[0], []), { status: "unknown" });
  // Name + coordinates fallback (no commonId on the record).
  const byName = [{
    name: "中間の指定避難所", lat: 35.4401, lon: 139.6401,
    status: "allowed", source: petSource,
  }];
  assert.equal(petStatusForShelter(records[2], byName).status, "allowed");
  const farAway = [{ ...byName[0], lat: 36.5, lon: 140.5 }];
  assert.equal(petStatusForShelter(records[2], farAway).status, "unknown");
  // Disagreeing matches: unknown, not a guess.
  const conflicting = [
    { name: "中間の指定避難所", lat: 35.44, lon: 139.64, status: "allowed", source: petSource },
    { name: "中間の指定避難所", lat: 35.44, lon: 139.64, status: "not-allowed", source: petSource },
  ];
  assert.equal(petStatusForShelter(records[2], conflicting).status, "unknown");
  // A malformed record that would have matched poisons to unknown.
  const malformed = [{ commonId: "E1", name: "近い津波避難場所", status: "allowed" }];
  assert.equal(petStatusForShelter(records[0], malformed).status, "unknown");
  assert.equal(petStatusLabel("allowed"), "可");
  assert.equal(petStatusLabel("not-allowed"), "不可");
  assert.equal(petStatusLabel("unknown"), "不明");
  assert.equal(petStatusLabel(undefined), "不明");
});

test("searchRecords attaches pet status; pet-only filter passes sourced allowed only", () => {
  const hits = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, petRecords,
  });
  const byName = Object.fromEntries(hits.map((h) => [h.name, h.pet]));
  assert.equal(byName["近い津波避難場所"].status, "allowed");
  assert.equal(byName["遠い洪水避難場所"].status, "not-allowed");
  assert.equal(byName["中間の指定避難所"].status, "unknown");
  assert.ok(hits.every((h) => h.pet.dataAvailable === true));

  const petOnly = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, petAccompanied: true, petRecords,
  });
  assert.deepEqual(petOnly.map((h) => h.name), ["近い津波避難場所"]);
});

test("searchRecords pet handling fails closed when overlay is unavailable", () => {
  // No overlay loaded: search still works, pet is unknown/取得失敗 —
  // never a guessed allowed or not-allowed.
  for (const petRecordsArg of [undefined, null]) {
    const hits = searchRecords(records, {
      lat: 35.4657, lon: 139.6223, petRecords: petRecordsArg,
    });
    assert.equal(hits.length, 3);
    assert.ok(hits.every(
      (h) => h.pet.status === "unknown" && h.pet.dataAvailable === false,
    ));
  }
  // The pet-only filter must not silently return unfiltered hits.
  assert.throws(() => searchRecords(records, {
    lat: 35.4657, lon: 139.6223, petAccompanied: true, petRecords: null,
  }));
  assert.throws(() => searchRecords(records, {
    lat: 35.4657, lon: 139.6223, petAccompanied: "yes", petRecords,
  }));
  assert.throws(() => searchRecords(records, {
    lat: 35.4657, lon: 139.6223, petRecords: "nope",
  }));
});

test("UI exposes pet display/filter with unknown-is-not-not-allowed wording", () => {
  const html = readPublic("index.html");
  assert.ok(html.includes('id="pet-only"'), "pet-only toggle exists");
  assert.ok(html.includes('id="pet-status"'), "pet coverage status exists");
  assert.ok(html.includes("不明は同行不可という意味ではありません"));
  assert.ok(html.includes("ペット同行可のみ"));
  const app = readPublic("app.js");
  assert.ok(app.includes('fetch("data/pet-status.json", { signal: controller.signal })'), "overlay is fetched same-origin with a timeout");
  assert.ok(app.includes("parsePetStatusOverlay"), "overlay is validated before use/save");
  // Validate-before-save for the pet overlay, same as prefecture data.
  const loadPet = app.slice(
    app.indexOf("async function loadPetData"),
    app.indexOf("async function fetchAndCachePrefecture"),
  );
  assert.ok(loadPet.indexOf("parsePetStatusOverlay") < loadPet.indexOf("cache.put"));
  assert.ok(app.includes("ペット同行データを取得できませんでした"), "fetch failure is disclosed");
  assert.ok(app.includes("取得日:"), "sourced hits show the source retrievedAt date");
  // Service worker data-cache handling covers data/*.json and the
  // v2 generation data/v2/*.json but never precaches either;
  // pet-status.json is excluded from SWR overwrite (validate-before-save,
  // covered by its own test below).
  const sw = readPublic("service-worker.js");
  assert.ok(sw.includes("\\/data\\/(?:v2\\/)?[^/]+\\.json$"), "data runtime cache covers pet overlay and v2 generation");
  const shellBlock = sw.match(/SHELL_FILES = \[([\s\S]*?)\]/)[1];
  assert.ok(!shellBlock.includes("pet-status"), "pet overlay is not precached");
});

test("geocode: parse + fail-closed selection mirrors core semantics", () => {
  const candidate = (address, lat, lon, iLvl = 5) => ({ address, lat, lon, iLvl });
  const body = (candidates, iConf = 5) =>
    `<results><query>q</query><geodetic>wgs1984</geodetic><iConf>${iConf}</iConf>` +
    candidates.map((c) =>
      `<candidate><address>${c.address}</address><longitude>${c.lon}</longitude>` +
      `<latitude>${c.lat}</latitude><iLvl>${c.iLvl}</iLvl></candidate>`,
    ).join("") + "</results>";
  // Exact match wins among fuzzy candidates; slashes are stripped.
  let res = parseGeocodeResponse(body([
    candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223),
    candidate("神奈川県/横浜市/西区/高島台", 35.47, 139.63),
  ]), "神奈川県横浜市西区高島");
  assert.equal(res.selection.kind, "exact");
  assert.equal(res.selection.candidate.title, "神奈川県横浜市西区高島");
  assert.equal(res.selection.candidate.lat, 35.4657);
  assert.equal(res.confidence, 5);
  // Query adds only 番地 detail beyond the title: safe containment.
  res = parseGeocodeResponse(body([
    candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223),
    candidate("東京都/港区/高輪", 35.63, 139.74),
  ]), "神奈川県横浜市西区高島2丁目16-1");
  assert.equal(res.selection.kind, "normalized-match");
  // iConf=4 (same-name ambiguity) never auto-adopts the first hit.
  res = parseGeocodeResponse(body([
    candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223),
    candidate("青森県/上北郡/横浜町", 41.08, 141.24, 3),
  ], 4), "神奈川県横浜市西区高島");
  assert.equal(res.selection.kind, "ambiguous");
  assert.match(res.caution, /同名/);
  // iConf=3 (coarse match only) is ambiguous with an explicit caution.
  res = parseGeocodeResponse(body([
    candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223),
  ], 3), "神奈川県横浜市西区高島");
  assert.equal(res.selection.kind, "ambiguous");
  assert.match(res.caution, /一致していない可能性/);
  // City-level title inside a detailed query is NOT auto-adopted.
  res = parseGeocodeResponse(body([
    candidate("神奈川県/横浜市", 35.44, 139.64, 2),
  ]), "神奈川県横浜市西区高島2丁目");
  assert.equal(res.selection.kind, "ambiguous");
  // Lone unrelated candidate is ambiguous, never the first hit.
  res = parseGeocodeResponse(body([
    candidate("大阪府/大阪市/北区/梅田", 34.7, 135.49),
  ]), "神奈川県横浜市西区高島");
  assert.equal(res.selection.kind, "ambiguous");
  // Kanji numerals normalize for matching, and 丁目・番・号 notation
  // unifies with hyphen notation (綱島西4-12-18 = 綱島西四丁目12番18号).
  assert.equal(normalizeAddressForMatch("高島二丁目"), "高島2");
  assert.equal(
    normalizeAddressForMatch("綱島西4-12-18"),
    normalizeAddressForMatch("綱島西四丁目12番18号"),
  );
  assert.equal(
    selectGeocodeCandidate("横浜市西区高島", [
      { title: "神奈川県横浜市西区高島", lat: 35.4657, lon: 139.6223 },
    ]).kind,
    "single",
  );
  // Digit-boundary / suffix-type guards (core parity, PR #13 review):
  // a coarse title ending in a bare digit must not prefix-match
  // through a number, and 2丁目 must not adopt a 2番 candidate.
  for (const [query, title] of [
    ["神奈川県横浜市港北区綱島西12-3-4", "神奈川県横浜市港北区綱島西一丁目"],
    ["神奈川県横浜市港北区綱島西4-12-18", "神奈川県横浜市港北区綱島西四丁目1番"],
    ["神奈川県横浜市西区高島2丁目", "神奈川県横浜市西区高島2番"],
    ["神奈川県横浜市西区高島2番16号", "神奈川県横浜市西区高島二丁目"],
  ]) {
    assert.equal(
      selectGeocodeCandidate(query, [{ title, lat: 35.46, lon: 139.62 }]).kind,
      "ambiguous",
      query,
    );
  }
  assert.equal(
    selectGeocodeCandidate("神奈川県横浜市港北区綱島西4-12-18", [
      { title: "神奈川県横浜市港北区綱島西四丁目", lat: 35.54, lon: 139.63 },
    ]).kind,
    "single",
  );
  // Malformed / empty / unusable responses throw, never fabricate.
  assert.throws(() => parseGeocodeResponse("not xml", "x"), /読み取れません/);
  assert.throws(() => parseGeocodeResponse("<results></results>", "x"), /形式が不正/);
  assert.throws(() => parseGeocodeResponse(body([], 3), "x"), /候補が見つかりません/);
  assert.throws(
    () => parseGeocodeResponse(body([candidate("", 35, 139), candidate("壊れた候補", -99999.9, -99999.9, 1)]), "x"),
    /使える候補がありません/,
  );
  // Invalid character references fail closed anywhere in the
  // document (core parity, Q-09 slice 51): undeclared entities and
  // bare ampersands in the address, out-of-range references in an
  // unread element or an attribute.
  for (const bad of [
    body([candidate("神奈川県/横浜市/西区/高島&foo;", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島 & 島", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223)])
      .replace("</results>", "<note>&#x0;</note></results>"),
    body([candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223)])
      .replace("<results>", '<results data-note="&#xD800;">'),
    // Raw control characters are invalid XML anywhere (slice 52),
    // including inside CDATA.
    body([candidate("神奈川県/横浜市/西区/高島\u001b[2K", 35.4657, 139.6223)]),
    body([candidate("<![CDATA[神奈川県/横浜市/西区/高島\u001b]]>", 35.4657, 139.6223)]),
    // DEL and C1 controls (slice 61), raw and as references.
    body([candidate("神奈川県/横浜市/西区/高島\u007f", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島&#x85;", 35.4657, 139.6223)]),
    // Bidi controls (slice 65), raw and as references.
    body([candidate("神奈川県/横浜市/西区/高島\u202e", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島&#x200f;", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島\u061c", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島&#x61c;", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島\u2064", 35.4657, 139.6223)]),
    body([candidate("神奈川県/横浜市/西区/高島&#xfeff;", 35.4657, 139.6223)]),
  ]) {
    assert.throws(() => parseGeocodeResponse(bad, "x"), /文字参照|制御文字/);
  }
  // XML-legal metadata outside the legacy extractor's fields is inert.
  // Inside a field, it may still be read literally and is still checked.
  const good = body([candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223)]);
  const query = "神奈川県横浜市西区高島";
  const expected = parseGeocodeResponse(good, query);
  // A single leading BOM still parses exactly as before.
  const bytes = (prefix) => new TextEncoder().encode(prefix + good);
  assert.deepEqual(parseGeocodeResponseBytes(bytes(""), query), expected);
  assert.deepEqual(parseGeocodeResponseBytes(bytes("\ufeff"), query), expected);
  assert.throws(() => parseGeocodeResponseBytes(bytes("\ufeff\ufeff"), query), /制御文字/);
  // Unicode StandardizedVariants.txt specifies this Mongolian sequence.
  for (const variant of ["\u1820\u180b", "&#x1820;&#x180B;"]) {
    const result = parseGeocodeResponse(good.replace("高島", "高島" + variant), query);
    assert.equal(result.candidates[0].title, "神奈川県横浜市西区高島\u1820\u180b");
  }
  // A valid astral character in displayed text still parses.
  assert.equal(parseGeocodeResponse(good.replace("高島", "高島\u{20BB7}"), query)
    .candidates[0].title, "神奈川県横浜市西区高島\u{20BB7}");
  for (const control of ["\u0085", "\u00ad", "\u034f", "\u115f", "\u1160", "\u17b4", "\u17b5", "\u180e", "\u200e", "\u2800", "\u3164", "\u061c", "\u2060", "\u206a", "\uffa0", "\ufff9", "\u{1BCA0}", "\u{1D173}", "\u{E0041}", "\ufeff", "\u0600", "\u06dd", "\u070f", "\u0890", "\u08e2", "\u{110BD}", "\u{13430}", "\u2065", "\ufff0", "\u{E0000}", "\u{E0080}", "\u{E01F0}", "\ufdd0", "\u{1FFFE}", "\u{10FFFF}", "\u2028", "\u2029", "\ufffc", "\ufffd"]) {
    for (const metadata of ["<!-- 注記" + control + " -->", "<?metadata note=\"注記" + control + "\"?>"]) {
      assert.deepEqual(parseGeocodeResponse(metadata + good, query), expected);
      assert.deepEqual(parseGeocodeResponse(good.replace("<candidate>", metadata + "<candidate>"), query), expected);
      const inline = good.replace("<address>", "<address>" + metadata);
      assert.throws(() => parseGeocodeResponse(inline, query), /制御文字/);
    }
    const literal = good.replace("高島", "<![CDATA[高" + control + "島]]>");
    assert.throws(() => parseGeocodeResponse(literal, query), /制御文字/);
  }
  assert.throws(() => parseGeocodeResponse("<!-- 注記\u0000 -->" + good, query), /制御文字/);
  for (const invalidChar of ["\ufffe", "\uffff", "\ud800", "\udc00"]) {
    assert.throws(() => parseGeocodeResponse("<!-- 注記" + invalidChar + " -->" + good, query), /制御文字/);
    assert.throws(() => parseGeocodeResponse('<?metadata note="注記' + invalidChar + '"?>' + good, query), /制御文字/);
    assert.throws(() => parseGeocodeResponse(good.replace("高島", "<![CDATA[高" + invalidChar + "島]]>"), query), /制御文字/);
  }
  assert.deepEqual(parseGeocodeResponse("<!-- 注記\u{20BB7} &#xD800; -->" + good, query), expected);
  assert.deepEqual(parseGeocodeResponse('<?metadata note="注記\u{20BB7} &#xD800;"?>' + good, query), expected);
  // Literal text stays literal: CDATA and comments may contain
  // reference-looking text, valid numeric references still decode,
  // and a normal response after a rejection parses as before.
  res = parseGeocodeResponse(
    body([candidate("<![CDATA[神奈川県/横浜市/西区/高島&foo;]]>", 35.4657, 139.6223)])
      .replace("</results>", "<!-- &foo; &#x0; --></results>"),
    "x",
  );
  assert.equal(res.candidates[0].title, "神奈川県横浜市西区高島&foo;");
  res = parseGeocodeResponse(
    body([candidate("神奈川県/横浜市/西区/&#x9ad8;島", 35.4657, 139.6223)]),
    "神奈川県横浜市西区高島",
  );
  assert.equal(res.selection.kind, "exact");
  // Duplicates are removed.
  res = parseGeocodeResponse(body([
    candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223),
    candidate("神奈川県/横浜市/西区/高島", 35.4657, 139.6223),
  ]), "神奈川県横浜市西区高島");
  assert.equal(res.candidates.length, 1);
  // Prefecture detection for dataset switching.
  assert.equal(prefectureForTitle("神奈川県横浜市西区高島").code, "14");
  assert.equal(prefectureForTitle("横浜市西区高島"), null);
  assert.equal(prefectureForTitle(null), null);
});


test("hazard: tile pixel + URL mirror core semantics", () => {
  // Yokohama station area; same slippy-map math as core tilePixelForLatLon.
  const tile = hazardTilePixelForLatLon(35.4657, 139.6223);
  assert.equal(tile.zoom, 17);
  assert.ok(tile.tileX > 0 && tile.tileY > 0);
  assert.ok(tile.pixelX >= 0 && tile.pixelX < 256);
  assert.ok(tile.pixelY >= 0 && tile.pixelY < 256);
  assert.equal(HAZARD_LAYERS.length, 7);
  // Landslide and inland-flood are opt-in: default 3, each opt-in
  // adds only its own layers, both opt-ins judge all 7.
  assert.equal(hazardLayersFor(false).length, 3);
  assert.ok(hazardLayersFor(false).every((l) => !l.id.startsWith("landslide-")));
  assert.ok(hazardLayersFor(false).every((l) => l.id !== "inland-flood"));
  assert.equal(hazardLayersFor(true).length, 6);
  assert.ok(hazardLayersFor(true).every((l) => l.id !== "inland-flood"));
  assert.equal(hazardLayersFor(false, true).length, 4);
  assert.ok(hazardLayersFor(false, true).some((l) => l.id === "inland-flood"));
  assert.equal(hazardLayersFor(true, true).length, 7);
  assert.equal(hazardLayersFor(undefined).length, 3);
  const inland = HAZARD_LAYERS.find((l) => l.id === "inland-flood");
  assert.equal(inland.labelJa, "内水（雨水出水）浸水想定区域");
  assert.equal(
    hazardTileUrl(inland, tile),
    `https://disaportaldata.gsi.go.jp/raster/02_naisui_data/17/${tile.tileX}/${tile.tileY}.png`,
  );
  const url = hazardTileUrl(HAZARD_LAYERS[0], tile);
  assert.equal(
    url,
    `https://disaportaldata.gsi.go.jp/raster/01_flood_l2_shinsuishin_data/17/${tile.tileX}/${tile.tileY}.png`,
  );
  // Invalid input fails closed instead of guessing a tile.
  assert.equal(hazardTilePixelForLatLon(999, 139), null);
  assert.equal(hazardTilePixelForLatLon(35, 999), null);
  assert.equal(hazardTilePixelForLatLon(Number.NaN, 139), null);
  assert.equal(hazardTilePixelForLatLon(35, 139, 18), null);
  assert.equal(hazardTileUrl({ id: "nope", urlTemplate: "https://x/{z}/{x}/{y}.png" }, tile), null);
  assert.equal(hazardTileUrl(HAZARD_LAYERS[0], null), null);
  assert.equal(hazardTileUrl(HAZARD_LAYERS[0], { zoom: 17, tileX: -1, tileY: 0 }), null);
});

test("hazard: legend interpretation is exact-match only (core parity)", () => {
  const opaque = (r, g, b) => ({ r, g, b, a: 255 });
  // Two colors differ between standard/detailed legends: flood and
  // storm-surge report the wider band, tsunami the exact detailed one.
  assert.equal(
    inundationDepthBandForPixel("flood-l2", opaque(247, 245, 169)).labelJa,
    "0.5m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("tsunami", opaque(247, 245, 169)).labelJa,
    "0.3m以上0.5m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("storm-surge-l2", opaque(255, 216, 192)).labelJa,
    "0.5m以上3.0m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("flood-l2", opaque(220, 122, 220)).maxMeters,
    null,
  );
  // Inland-flood has its own legend: same RGB, different low bands
  // (0-0.1m is not drawn). Never read with the flood bands.
  assert.equal(
    inundationDepthBandForPixel("inland-flood", opaque(247, 245, 169)).labelJa,
    "0.1m以上0.5m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("inland-flood", opaque(255, 255, 179)).labelJa,
    "0.1m以上0.3m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("inland-flood", opaque(255, 216, 192)).labelJa,
    "0.5m以上3.0m未満",
  );
  assert.equal(
    inundationDepthBandForPixel("inland-flood", { r: 247, g: 245, b: 169, a: 128 }),
    undefined,
  );
  // Semi-transparent, unknown color, wrong layer, malformed: no guess.
  assert.equal(
    inundationDepthBandForPixel("flood-l2", { r: 247, g: 245, b: 169, a: 128 }),
    undefined,
  );
  assert.equal(inundationDepthBandForPixel("flood-l2", opaque(1, 2, 3)), undefined);
  assert.equal(
    inundationDepthBandForPixel("landslide-debris-flow", opaque(247, 245, 169)),
    undefined,
  );
  assert.equal(inundationDepthBandForPixel("flood-l2", null), undefined);
  // Landslide palettes are per-layer; another layer's color is not read.
  assert.equal(
    landslideZoneForPixel("landslide-debris-flow", opaque(165, 0, 33)).labelJa,
    "土砂災害特別警戒区域（指定済）",
  );
  assert.equal(
    landslideZoneForPixel("landslide-steep-slope", opaque(165, 0, 33)),
    undefined,
  );
  assert.equal(
    landslideZoneForPixel("landslide-landslide", { r: 255, g: 153, b: 0, a: 10 }),
    undefined,
  );
});

test("hazard: result labels never say safe", () => {
  assert.match(
    hazardResultLabel({ status: "colored", depthBand: { labelJa: "3.0m以上5.0m未満" } }),
    /着色あり（浸水深 3\.0m以上5\.0m未満）/,
  );
  assert.match(hazardResultLabel({ status: "colored" }), /区分は不明/);
  for (const status of ["not-colored", "no-tile", "error", "bogus", undefined]) {
    const label = hazardResultLabel({ status });
    assert.ok(!label.startsWith("安全"), `${status}: ${label}`);
  }
  assert.match(hazardResultLabel({ status: "not-colored" }), /安全を意味しません/);
  assert.match(hazardResultLabel({ status: "no-tile" }), /不明/);
  assert.match(hazardResultLabel(null), /取得失敗（不明）/);
});

test("external fetches are no-store/no-referrer/omit; geocode pref not persisted", () => {
  const app = readPublic("app.js");
  assert.ok(app.includes('cache: "no-store"'));
  assert.ok(app.includes('referrerPolicy: "no-referrer"'));
  assert.ok(app.includes('credentials: "omit"'));
  assert.equal(app.match(/\.\.\.EXTERNAL_FETCH_OPTIONS/g).length, 2);
  const apply = app.slice(
    app.indexOf("function applyGeocodeCandidate"),
    app.indexOf("async function onGeocode"),
  );
  assert.ok(!apply.includes("localStorage.setItem"), "derived prefecture not saved");
  assert.ok(apply.includes("保存しません"));
});

test("stale results are invalidated on input change and races are guarded", () => {
  const app = readPublic("app.js");
  for (const marker of [
    "invalidateSearchResults",
    "invalidateHazardResults",
    "invalidateGeocodeCandidates",
    'els.address?.addEventListener("input", invalidateGeocodeCandidates)',
    "generation !== hazardGeneration",
    "generation !== geocodeGeneration",
    "対象座標:",
    "タイル z${tile.zoom}/${tile.tileX}/${tile.tileY}",
  ]) {
    assert.ok(app.includes(marker), `missing ${marker}`);
  }
});

test("pet overlay load is timeout-bounded, deduped, non-blocking without filter", () => {
  const app = readPublic("app.js");
  assert.ok(app.includes("petLoadPromise"), "in-flight load is deduped");
  const load = app.slice(
    app.indexOf("async function loadPetDataOnce"),
    app.indexOf("async function fetchAndCachePrefecture"),
  );
  assert.ok(load.includes("AbortController"), "overlay fetch has a timeout");
  assert.ok(load.includes("controller.abort()"));
  const search = app.slice(
    app.indexOf("async function onSearch"),
    app.indexOf("function onGeolocate"),
  );
  assert.ok(search.includes("if (petOnly)"));
  assert.ok(search.includes("await loadPetData()"));
  assert.ok(/else if \(!SHELTERS_ONLY && petData\.state !== "ready"\) \{\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*loadPetData\(\);/.test(search),
    "non-filtered search retries overlay in background");
});

test("force refresh cannot write to the versioned shell cache", () => {
  const app = readPublic("app.js");
  const refresh = app.slice(app.indexOf("async function onForceRefresh"), app.indexOf("function renderPetLine"));
  assert.ok(!refresh.includes("SHELL_CACHE"));
  assert.ok(!refresh.includes("plan.shell"));
  assert.ok(refresh.includes("アプリ本体の更新は別管理です"));
});

test("schematic map projects north/east with north up and numbered points", () => {
  const center = { lat: 35.4657, lon: 139.6223 };
  const map = projectSchematicMap(center, [
    { name: "北の場所", lat: 35.4757, lon: 139.6223 },
    { name: "東の場所", lat: 35.4657, lon: 139.6323 },
    { name: "中心の場所", lat: 35.4657, lon: 139.6223 },
  ]);
  assert.equal(map.points.length, 3);
  const [north, east, atCenter] = map.points;
  assert.deepEqual(north.indices, [1]);
  assert.ok(Math.abs(north.x) < 1e-9 && north.y < 0, "north is up (negative y)");
  assert.equal(north.directionLabel, "北");
  assert.ok(east.x > 0 && Math.abs(east.y) < 1e-9, "east is right");
  assert.equal(east.directionLabel, "東");
  assert.equal(atCenter.atCenter, true);
  assert.equal(atCenter.bearingDeg, null);
  assert.equal(atCenter.directionLabel, "検索地点と同じ位置");
  // Rings are increasing, labelled by distance, outer ring = scale.
  assert.ok(map.rings.length >= 2 && map.rings.length <= 4);
  assert.equal(map.rings[map.rings.length - 1].distanceKm, map.scaleKm);
  assert.equal(map.rings[map.rings.length - 1].radiusFraction, 1);
  for (const point of map.points) {
    assert.ok(Math.hypot(point.x, point.y) <= 1 + 1e-9);
    assert.equal(point.clamped, false);
  }
  assert.equal(bearingDirectionLabel(0), "北");
  assert.equal(bearingDirectionLabel(45), "北東");
  assert.equal(bearingDirectionLabel(359), "北");
  assert.equal(bearingDirectionLabel(Number.NaN), "方角不明");
});

test("schematic map merges identical coords and excludes invalid coords disclosed", () => {
  const center = { lat: 35.4657, lon: 139.6223 };
  const map = projectSchematicMap(center, [
    { name: "同じ場所A", lat: 35.4757, lon: 139.6223 },
    { name: "座標不正", lat: 999, lon: 139.6223 },
    { name: "同じ場所B", lat: 35.4757, lon: 139.6223 },
    { name: "座標なし" },
  ]);
  // Identical coordinates share one marker with both list numbers;
  // they are never nudged to a false position.
  assert.equal(map.points.length, 1);
  assert.deepEqual(map.points[0].indices, [1, 3]);
  assert.deepEqual(map.points[0].names, ["同じ場所A", "同じ場所B"]);
  assert.deepEqual(map.excluded.map((e) => e.index), [2, 4]);
  const text = formatSchematicMapText(map);
  assert.equal(text.length, 4, "text alternative covers every list entry");
  assert.ok(text[0].startsWith("1. 同じ場所A: 検索地点から北の方向"));
  assert.ok(text[1].includes("座標が不正なため模式図に表示できません"));
  assert.ok(text[3].includes("座標が不正なため模式図に表示できません"));
});

test("schematic map caps scale for far outliers and explicit radius, disclosing clamping", () => {
  const center = { lat: 35.4657, lon: 139.6223 };
  const near = [0.001, 0.002, 0.003, 0.004].map((d, i) => ({
    name: `近い${i + 1}`, lat: center.lat + d, lon: center.lon,
  }));
  const far = { name: "遠い場所", lat: center.lat + 1, lon: center.lon }; // ~111km
  const map = projectSchematicMap(center, [...near, far]);
  assert.equal(map.cappedByOutlier, true);
  assert.ok(map.scaleKm < 5, `outlier must not set the scale, got ${map.scaleKm}`);
  const farPoint = map.points.find((point) => point.indices.includes(5));
  assert.equal(farPoint.clamped, true);
  assert.ok(Math.abs(Math.hypot(farPoint.x, farPoint.y) - 1) < 1e-9, "clamped to rim");
  assert.ok(farPoint.distanceKm > 100, "true distance is preserved");
  assert.ok(formatSchematicMapText(map)[4].includes("縁に寄せて表示"));

  const capped = projectSchematicMap(center, [...near, far], { maxRadiusKm: 2 });
  assert.equal(capped.cappedByRadius, true);
  assert.ok(capped.scaleKm <= 2);
  assert.equal(capped.points.find((point) => point.indices.includes(5)).clamped, true);
});

test("schematic map handles no results and fails closed on invalid input", () => {
  const empty = projectSchematicMap({ lat: 35.4657, lon: 139.6223 }, []);
  assert.deepEqual(empty.points, []);
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(formatSchematicMapText(empty), []);
  assert.ok(empty.scaleKm > 0 && empty.rings.length >= 2);
  assert.throws(() => projectSchematicMap({ lat: 999, lon: 0 }, []));
  assert.throws(() => projectSchematicMap(null, []));
  assert.throws(() => projectSchematicMap({ lat: 35, lon: 139 }, "nope"));
  assert.throws(
    () => projectSchematicMap({ lat: 35, lon: 139 }, [], { maxRadiusKm: 0 }),
  );
  assert.throws(
    () => projectSchematicMap({ lat: 35, lon: 139 }, [], { maxRadiusKm: Number.NaN }),
  );
});

test("UI schematic map is local-only: no external tiles, labelled as 模式図", () => {
  const html = readPublic("index.html");
  assert.ok(html.includes('id="schematic-map"'));
  assert.ok(html.includes("相対位置の模式図"));
  assert.ok(html.includes("地図ではありません"));
  assert.ok(html.includes("道路・地形・建物・"));
  assert.ok(html.includes("外部の地図タイルは取得せず"));
  assert.ok(html.includes("模式図のテキスト表示（方角と直線距離）"));
  const app = readPublic("app.js");
  assert.ok(app.includes("projectSchematicMap"));
  assert.ok(app.includes("formatSchematicMapText"));
  assert.ok(app.includes("createElementNS"), "drawn as local SVG");
  assert.ok(app.includes("clearSchematicMap"), "stale map is cleared with results");
  assert.ok(app.includes('"aria-label"'), "svg has a text alternative label");
  // Markers draw far-to-near (near numbers stay on top) and the
  // centre is a ring under the markers, not a disc covering a
  // same-coordinate shelter.
  assert.ok(app.includes("b.distanceKm - a.distanceKm"), "far-to-near draw order");
  assert.ok(
    app.indexOf('"center-marker"') < app.indexOf("for (const point of drawOrder)"),
    "centre ring drawn under markers",
  );
  const css = readPublic("style.css");
  assert.match(css, /\.center-marker \{ fill: none;/);
  // Result list: explicit numbers match map markers, so the <ol>
  // numbering is suppressed (no double numbering).
  assert.match(css, /\.results \{ list-style: none;/);
  // No tile/CDN endpoints anywhere in the shell for the map.
  for (const file of ["index.html", "app.js", "logic.js", "style.css"]) {
    const text = readPublic(file);
    assert.ok(!/https?:\/\/[^\s"']*(tile|cdn)/i.test(text),
      `${file} must not reference external map tile/CDN URLs`);
    assert.ok(!text.includes("openstreetmap"), `${file} must not use OSM tiles`);
  }
});

test("pet scope: flood search never shows earthquake-only facility as allowed", () => {
  const scoped = [{
    commonId: "E2", name: "遠い洪水避難場所", status: "allowed",
    disasterTypes: ["earthquake"],
    notAllowedDisasterTypes: ["flood", "inland-flood"],
    appliesTo: "emergency", source: petSource,
  }];
  const floodPet = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, disasterType: "flood",
    petAccompanied: true, petRecords: scoped,
  });
  assert.equal(floodPet.length, 0);
  const flood = searchRecords(records, {
    lat: 35.4657, lon: 139.6223, disasterType: "flood", petRecords: scoped,
  });
  assert.equal(flood[0].pet.status, "not-allowed");
  assert.match(petScopeLabel(flood[0].pet), /地震時のみ/);
  assert.match(petScopeLabel(flood[0].pet), /洪水・内水氾濫時は不可/);
  assert.match(petScopeLabel(flood[0].pet), /指定緊急避難場所のみ/);
  assert.equal(petScopeLabel({ status: "allowed" }), "");
  // Parser rejects malformed scope and fabricated dates.
  assert.throws(() => parsePetStatusOverlay({
    version: 1, records: [{ ...scoped[0], disasterTypes: ["meteor"] }],
  }));
  assert.throws(() => parsePetStatusOverlay({
    version: 1,
    records: [{ ...scoped[0], source: { ...petSource, updatedAt: "2025-11-31" } }],
  }));
  assert.doesNotThrow(() => parsePetStatusOverlay({
    version: 1,
    records: [{ ...scoped[0], source: { ...petSource, updatedAt: "2025-11" } }],
  }));
});

test("geocode: empty/hex/out-of-Japan coordinates and bad char refs fail closed", () => {
  const body = (candidates, iConf = 5) =>
    `<results><query>q</query><geodetic>wgs1984</geodetic><iConf>${iConf}</iConf>` +
    candidates.map((c) =>
      `<candidate><address>${c.address}</address><longitude>${c.lon}</longitude>` +
      `<latitude>${c.lat}</latitude><iLvl>5</iLvl></candidate>`,
    ).join("") + "</results>";
  // Number("") === 0 / hex / explicit 0,0 / outside Japan: no usable
  // candidate, never an exact adoption at 0,0.
  for (const bad of [
    { address: "神奈川県/横浜市", lon: 139.62, lat: "" },
    { address: "神奈川県/横浜市", lon: " ", lat: 35.46 },
    { address: "神奈川県/横浜市", lon: "0x8b", lat: "0x23" },
    { address: "神奈川県/横浜市", lon: 0, lat: 0 },
    { address: "神奈川県/横浜市", lon: 139.62, lat: 51.5 },
  ]) {
    assert.throws(
      () => parseGeocodeResponse(body([bad]), "神奈川県横浜市"),
      /使える候補がありません/,
      JSON.stringify(bad),
    );
  }
  // Out-of-range numeric character reference: user-facing parse
  // error, not a raw RangeError.
  assert.throws(
    () => parseGeocodeResponse(
      body([{ address: "神奈川県/横浜市&#999999999;", lon: 139.62, lat: 35.46 }]),
      "神奈川県横浜市",
    ),
    /文字参照が範囲外/,
  );
  // No double decode: &#38;lt; stays the literal text &lt;.
  const res = parseGeocodeResponse(
    body([{ address: "神奈川県/横浜市&#38;lt;", lon: 139.62, lat: 35.46 }]),
    "神奈川県横浜市",
  );
  assert.equal(res.candidates[0].title, "神奈川県横浜市&lt;");
});

test("hazard: landslide notice matches judged layers (partial / opt-in unused)", () => {
  const all = landslideNoticeForLayers(
    HAZARD_LAYERS.map((l) => l.id), true,
  );
  assert.match(all, /土砂災害3レイヤーを含みます/);
  const partial = landslideNoticeForLayers(
    ["flood-l2", "landslide-debris-flow"], true,
  );
  assert.match(partial, /判定したのは「土砂災害警戒区域（土石流）」のみ/);
  assert.match(partial, /残りの「土砂災害警戒区域（急傾斜地の崩壊）」・「土砂災害警戒区域（地すべり）」は未判定/);
  assert.ok(!partial.includes("土砂災害3レイヤーを含みます"));
  const noneJudged = landslideNoticeForLayers(["flood-l2"], true);
  assert.match(noneJudged, /土砂災害3レイヤーは未判定/);
  assert.match(noneJudged, /含まれていないため判定していません/);
  const excluded = landslideNoticeForLayers(
    hazardLayersFor(false).map((l) => l.id), false,
  );
  assert.match(excluded, /土砂災害3レイヤーは未判定/);
  assert.match(excluded, /既定では無効/);
});

test("hazard: inland-flood notice matches judged layers", () => {
  const excluded = inlandFloodNoticeForLayers(
    hazardLayersFor(false).map((l) => l.id),
  );
  assert.match(excluded, /内水（雨水出水）浸水想定レイヤーは未判定です（不明。安全を意味しません）/);
  assert.match(excluded, /掲載は65市町村のみ/);
  const included = inlandFloodNoticeForLayers(["flood-l2", "inland-flood"]);
  assert.match(included, /内水（雨水出水）浸水想定レイヤーを含みます。掲載は65市町村のみ/);
  assert.match(included, /浸水深0m〜0\.1mの範囲は表示されず/);
  assert.match(included, /河川の氾濫・高潮等による浸水は考慮されていません/);
  // Malformed input fails closed to the unjudged notice.
  assert.equal(inlandFloodNoticeForLayers(undefined), excluded);
  assert.equal(inlandFloodNoticeForLayers(null), excluded);
  // The UI checkbox and its narrow-coverage note are present.
  const html = readPublic("index.html");
  assert.ok(html.includes('<input id="include-inland-flood" type="checkbox" autocomplete="off">'));
  assert.match(html, /内水（雨水出水）浸水想定は掲載が65市町村のみ/);
  const app = readPublic("app.js");
  assert.ok(app.includes("inlandFloodNoticeForLayers(results.map"));
  assert.match(app, /els[.]includeInlandFlood[?][.]addEventListener[(]"change", invalidateHazardResults[)]/);
  assert.match(app, /座標または判定するレイヤーが変わったため、前の条件/);
});

test("school groups preserve designations, apply the limit after grouping, and reject ambiguous matches", () => {
  const row = (kind, name, lat, mask, id, address = "同じ住所", city = "横浜市") =>
    parseRow([kind, name, address, lat, 139.62, mask, city, id], "神奈川県");
  const anchor = row(1, "新田中学校", 35.5412, 0, "A");
  const high = row(0, "新田中学校　校舎６（３階以上）", 35.5413, 1, "B");
  const whole = row(0, "新田中学校　校舎６", 35.5411, 5, "C");
  const gym = row(0, "新田中学校　体育館３０－１", 35.5409, 4, "D");
  const other = row(1, "別の中学校", 35.54, 0, "E");
  const opts = { lat: 35.5415, lon: 139.62, limit: 2 };
  const data = [anchor, high, whole, gym, other];
  const sites = searchRecords(data, { ...opts, groupFacilities: true });
  assert.deepEqual(sites.map((g) => g.name), ["新田中学校", "別の中学校"]);
  assert.deepEqual(sites[0].members.map((x) => [x.commonId, x.disasterMask]), [["B", 1], ["A", 0], ["C", 5], ["D", 4]]);
  assert.deepEqual(searchRecords(data, opts).map((r) => r.commonId), ["B", "A"]);
  const flood = searchRecords(data, { ...opts, groupFacilities: true, disasterType: "flood" });
  assert.deepEqual(flood.map((g) => g.members.map((r) => r.commonId)), [["B", "C"]]);
  for (const separate of [
    row(0, "新田中学校 校舎7", 35.55, 1, "F"),
    row(0, "新田中学校 校舎8", 35.5411, 1, "G", "別住所"),
    row(0, "新田中学校 校舎9", 35.5411, 1, "H", "同じ住所", "川崎市"),
    row(0, "新田中学校 本校とは別の施設", 35.5411, 1, "I"),
  ]) assert.equal(searchRecords([anchor, separate], { ...opts, groupFacilities: true }).length, 2);
  const duplicateAnchor = row(1, "新田中学校", 35.5414, 0, "J");
  assert.equal(searchRecords([anchor, duplicateAnchor, high], { ...opts, limit: 10, groupFacilities: true }).length, 2);
});

test("search emphasizes current location and keeps coordinate entry closed by default", () => {
  const html = readPublic("index.html");
  assert.ok(html.indexOf('id="geolocate"') < html.indexOf('id="address"'));
  assert.ok(html.indexOf('id="address"') < html.indexOf('id="prefecture"'));
  assert.match(html, /<details class="search-details">\s*<summary>[^<]+<\/summary>[\s\S]*?id="lat"[\s\S]*?id="lon"[\s\S]*?<\/details>/);
  const tmp = mkdtempSync(join(tmpdir(), "safetykit-pwa-search-entry-"));
  try {
    const out = join(tmp, "dist");
    execFileSync(process.execPath, [join(packageDir, "scripts/build.mjs"), "--shelters-only", "--out", out]);
    const limited = readFileSync(join(out, "index.html"), "utf8");
    assert.match(limited, /id="geolocate"/);
    assert.match(limited, /<details class="search-details">/);
    assert.doesNotMatch(limited, /id="address"|id="geocode"|geocode\.csis|郵便番号/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Kitatsunashima school groups all eight bundled designations without hiding flood notes", () => {
  // December 8 bundled snapshot. Keep the fixture stable across weekly data updates.
  const names = "横浜市立北綱島小学校";
  const address = "神奈川県横浜市港北区綱島西5-14-40";
  const place = (name, lat, lon, mask, id, kind = 0) =>
    [kind, name, address, lat, lon, mask, "横浜市", id];
  const rows = [
    place(names + "　校舎１（２階以上）（※洪水は計画規模）", 35.543853, 139.630763, 11, "E1410000202206"),
    place(names + "　校舎１（３階以上）（※洪水は最大規模）", 35.543691, 139.630704, 11, "E1410000202205"),
    place(names + "　校舎１", 35.544014, 139.630817, 15, "E1410000202207"),
    place(names + "　体育館２", 35.543787, 139.630345, 14, "E1410000202201"),
    place(names + "　校舎１５", 35.544189, 139.630613, 15, "E1410000202202"),
    place(names + "　校舎７（３階以上）", 35.543744, 139.631074, 11, "E1410000202203"),
    place(names + "　校舎７", 35.54391, 139.631133, 15, "E1410000202204"),
    place(names, 35.543833, 139.630787, 0, "E1410000202111", 1),
  ];
  const records = rows.map((row) => parseRow(row, "神奈川県"));
  const sites = searchRecords(records, { lat: 35.544, lon: 139.631, groupFacilities: true });
  assert.equal(sites.length, 1);
  assert.equal(sites[0].name, "横浜市立北綱島小学校");
  assert.equal(sites[0].members.length, 8);
  assert.equal(sites[0].members.filter((m) => m.kind === "shelter").length, 1);
  assert.ok(sites[0].members.some((m) => m.name.includes("２階以上）（※洪水は計画規模）")));
  assert.ok(sites[0].members.some((m) => m.name.includes("３階以上）（※洪水は最大規模）")));
  const id = "E1410000202203";
  const recovered = sites[0].members.find((m) => m.commonId === id);
  assert.equal(recovered.name, "横浜市立北綱島小学校　校舎７（３階以上）");
  const raw = rows.find((r) => r[7] === id);
  assert.equal(recovered.disasterMask, raw[5]);
  const flood = searchRecords(records, { lat: 35.544, lon: 139.631, groupFacilities: true, disasterType: "flood" });
  assert.equal(flood.length, 1);
  assert.ok(flood[0].members.every((m) => m.kind === "emergency" && (m.disasterMask & 1)));
});

test("facilities: same-name non-school roles group, conflicting or chained sites stay separate", () => {
  const row = (kind, name, lat, id, address = "共通住所", city = "札幌市") =>
    parseRow([kind, name, address, lat, 141.48, kind ? 0 : 1, city, id], "北海道");
  const gym = row(0, "厚別区体育館", 43.04, "E0110000017201");
  const shelter = row(1, "厚別区体育館", 43.04007, "E0110000017111");
  const next = row(1, "隣の公民館", 43.041, "E0110000099111");
  const opts = { lat: 43.04, lon: 141.48, limit: 2, groupFacilities: true };
  const res = searchRecords([gym, shelter, next], opts);
  assert.deepEqual(res.map(r => r.name), ["厚別区体育館", "隣の公民館"]);
  assert.deepEqual(res[0].members.map(r => r.kind), ["emergency", "shelter"]);
  assert.equal(searchRecords([gym,shelter], { ...opts, disasterType: "flood" })[0].members.length, 1);
  const b = row(0, "厚別区体育館", 43.04065, "E0110000017202");
  const c = row(1, "厚別区体育館", 43.04130, "E0110000017111");
  assert.equal(searchRecords([b,gym,c],{...opts,limit:4}).length,3);
  for (const different of [
    row(1, gym.name, 43.04001, "E0110000099111"),
    row(1, gym.name, 43.04001, shelter.commonId, "別住所"),
    row(1, gym.name, 43.04001, shelter.commonId, "", ""),
  ]) assert.equal(searchRecords([gym,different],opts).length,2);
});

test("facilities: narrow parts require corroboration and keep original hazard detail", () => {
  const row = (kind,name,lat,id,street="５番地") => parseRow([kind,name,street,35.53,139.60+lat,kind?0:8,"横浜市",id],"神奈川県");
  const anchor=row(1,"青葉市民センター",0,"E1410000010111");
  const part=row(0,"青葉市民センター（駐車場）",0.0003,"E1410000010201","5番地");
  const other=row(0,"青葉市民センター（旧施設）",0.00031,"E1410000010202");
  const wrongId=row(0,"青葉市民センター（屋上）",0.00028,"E1410000020201");
  const weird=row(0,"青葉市民センター（運動場",0.00027,"E1410000010203");
  const opts={lat:35.53,lon:139.60,groupFacilities:true,limit:10};
  const res=searchRecords([other,wrongId,anchor,weird,part],opts);
  assert.equal(res.length,4);
  const group=res.find(g=>g.name===anchor.name);
  assert.deepEqual(group.members.map(e=>e.name),[anchor.name,part.name]);
  assert.equal(group.members[1].disasterMask,8);
  const filter=searchRecords([anchor,part],{...opts,disasterType:"earthquake"});
  assert.equal(filter[0].name,anchor.name);
  assert.equal(filter[0].members[0].name,part.name);
  assert.equal(filter[0].members[0].lon,part.lon);
});

test("expanded school part beyond 100m requires matching valid GSI address codes", () => {
  const row=(kind,name,lat,id)=>parseRow([kind,name,"同住所",lat,139.62,kind?0:1,"横浜市",id],"神奈川県");
  const a=row(1,"北小学校",35.54,"");
  const far=row(0,"北小学校（駐車場）",35.542,"");
  const opts={lat:35.54,lon:139.62,groupFacilities:true,limit:10};
  assert.equal(searchRecords([a,far],opts).length,2);
  const withId=[row(1,a.name,a.lat,"E1410000120111"),row(0,far.name,far.lat,"E1410000120201")];
  assert.equal(searchRecords(withId,opts)[0].members.length,2);
  assert.deepEqual(searchRecords(withId,{...opts,groupFacilities:false,groupSchoolSites:true}),searchRecords(withId,opts));
  assert.match(readPublic("app.js"),/groupFacilities: true,\s*groupSchoolSites: true/);
  assert.match(readPublic("app.js"),/Array\.isArray\(hit\.members\)/);
  assert.match(readPublic("index.html"),/id="results-summary" class="status" role="status"/);
});

test("unseparated parts need a literal approved suffix, valid matching IDs and a <=100m anchor", () => {
  const row=(kind,name,lat,id,address="花園町1")=>parseRow([kind,name,address,lat,140,kind?0:1,"小樽市",id],"北海道");
  const anchor=row(1,"市民センター",43.20,"E0120300100111");
  const intended=row(0,"市民センター駐車場",43.2003,"E012030010020B");
  const opts={lat:43.2,lon:140,groupFacilities:true,limit:10};
  assert.equal(searchRecords([intended,anchor],opts)[0].members.length,2);
  for(const row2 of [
    {...intended, commonId:"E0120300100991"},
    {...intended, commonId:"E0120300200201"},
    {...intended, lat:43.202},
    {...intended, name:"市民センター駐車場管理会社"},
    {...intended, address:"花園町2"},
  ]) assert.equal(searchRecords([anchor,row2],opts).length,2);
  // Same valid IDs, fresh designation rows after an address update.
  assert.equal(searchRecords([anchor,{...intended,address:"花園町2"}],opts)[0].members.length,1);
  const large=Array.from({length:129},()=>({...anchor}));
  const safe=searchRecords(large,{...opts,limit:100});
  assert.equal(safe.length,100);
  assert.ok(safe.every(g=>g.members.length===1));
});

test("Tsunashima-higashi school groups self-annotated address rows, keeping details", () => {
  // Bundled snapshot: three designations carry the facility's own name
  // as a parenthetical annotation on the same numbered address (one
  // missing its closing parenthesis) and a different GSI site code.
  // They are the same school, so all 13 designations form one group;
  // each member keeps its original name, address and disaster mask.
  const name = "横浜市立綱島東小学校";
  const address = "神奈川県横浜市港北区綱島東3-1-30";
  const rows = [
    [0, name + "　校舎３（２階以上）（※洪水は計画規模）", address, 35.537707, 139.640447, 11, "横浜市", "E1410000203207"],
    [0, name + "　校舎５", address, 35.537825, 139.640683, 15, "横浜市", "E1410000203209"],
    [0, name + "　校舎３（３階以上）（※洪水は最大規模）", address, 35.537773, 139.640581, 11, "横浜市", "E1410000203208"],
    [0, name + "　校舎２", address, 35.537446, 139.640372, 15, "横浜市", "E1410000203201"],
    [0, name + "　校舎２（２階以上）（※洪水は計画規模）", address, 35.537319, 139.640463, 11, "横浜市", "E1410000203202"],
    [0, name + "　校舎２（３階以上）（※洪水は最大規模）", address, 35.537219, 139.640544, 11, "横浜市", "E1410000203203"],
    [0, name + "　校舎２０", address, 35.537358, 139.640571, 15, "横浜市", "E1410000203204"],
    [0, name + "　校舎２０（２階以上）（※洪水は計画規模）", address, 35.53728, 139.640619, 11, "横浜市", "E1410000203205"],
    [0, name + "　校舎３", address, 35.537655, 139.640318, 15, "横浜市", "E1410000203206"],
    [0, name + "　校舎５（２階以上）（※洪水は計画規模）", "神奈川県横浜市港北区綱島東３－１－３０（横浜市立綱島東小学校　校舎５（２階以上））", 35.537878, 139.640796, 11, "横浜市", "E1410000597201"],
    [0, name + "　校舎５（３階以上）（※洪水は最大規模）", "神奈川県横浜市港北区綱島東３－１－３０（横浜市立綱島東小学校　校舎５（３階以上）", 35.53793, 139.640908, 11, "横浜市", "E1410000598201"],
    [0, name + "　体育館４", "神奈川県横浜市港北区綱島東３－１－３０（横浜市立綱島東小学校　体育館４）", 35.537118, 139.640774, 10, "横浜市", "E1410000599201"],
    [1, name, address, 35.53776, 139.64049, 0, "横浜市", "E1410000203111"],
  ];
  const records = rows.map((row) => parseRow(row, "神奈川県"));
  const sites = searchRecords(records, { lat: 35.5378, lon: 139.6405, groupFacilities: true });
  assert.equal(sites.length, 1);
  assert.equal(sites[0].name, name);
  assert.equal(sites[0].address, address);
  assert.equal(sites[0].members.length, 13);
  const gym = sites[0].members.find((m) => m.commonId === "E1410000599201");
  assert.equal(gym.name, name + "　体育館４");
  assert.ok(gym.address.includes("（横浜市立綱島東小学校　体育館４）"));
  assert.equal(gym.disasterMask, 10);
  const flood = searchRecords(records, { lat: 35.5378, lon: 139.6405, groupFacilities: true, disasterType: "flood" });
  assert.equal(flood.length, 1);
  assert.equal(flood[0].members.length, 11);
  assert.ok(flood[0].members.every((m) => m.kind === "emergency" && (m.disasterMask & 1)));
});

test("self-annotated addresses do not merge distinct or ambiguous facilities", () => {
  const row = (kind, name, address, lat, id) =>
    parseRow([kind, name, address, lat, 139.6405, kind ? 0 : 11, "横浜市", id], "神奈川県");
  const anchor = row(1, "横浜市立綱島東小学校", "神奈川県横浜市港北区綱島東3-1-30", 35.53776, "E1410000203111");
  const opts = { lat: 35.5378, lon: 139.6405, limit: 10, groupFacilities: true };
  for (const separate of [
    // Annotation names a different school: not this row's own name.
    row(0, "横浜市立綱島東小学校　校舎９", "神奈川県横浜市港北区綱島東3-1-30（横浜市立別の小学校　校舎９）", 35.5378, "E1410000597201"),
    // Self-annotated but far from the school anchor.
    row(0, "横浜市立綱島東小学校　校舎９", "神奈川県横浜市港北区綱島東3-1-30（横浜市立綱島東小学校　校舎９）", 35.5478, "E1410000597201"),
    // Distinct nearby facility at the same address.
    row(1, "横浜市立綱島東保育園", "神奈川県横浜市港北区綱島東3-1-30", 35.5378, "E1410000204111"),
    // Non-school part with a self-annotated address and a different
    // site code: no corroboration, stays separate.
    row(0, "綱島地区センター（駐車場）", "神奈川県横浜市港北区綱島東3-1-30（綱島地区センター（駐車場））", 35.5378, "E1410000597201"),
  ]) assert.equal(searchRecords([anchor, separate], opts).length, 2, separate.name);
  // A coarse locality (no street number) is not a specific address,
  // even when the annotation repeats the row's own school-part name.
  const coarseAnchor = row(1, "横浜市立綱島東小学校", "神奈川県横浜市港北区綱島東", 35.53776, "E1410000203111");
  const coarsePart = row(0, "横浜市立綱島東小学校　校舎９", "神奈川県横浜市港北区綱島東（横浜市立綱島東小学校　校舎９）", 35.5378, "E1410000597201");
  assert.equal(searchRecords([coarseAnchor, coarsePart], opts).length, 2);
});

test("facility list with name and address comes before the schematic map", () => {
  const html = readPublic("index.html");
  assert.ok(html.indexOf('id="results"') < html.indexOf('id="schematic-map"'));
  assert.ok(html.includes("番号は上の一覧の順番に対応します"));
  assert.ok(html.includes("地図ではありません"));
  assert.ok(html.includes("避難経路は表示されません"));
  const app = readPublic("app.js");
  assert.match(app, /住所：\$\{group\.address/);
  assert.ok(!app.includes("下の一覧"));
});

test("v2 facility summary keeps a non-nearest restriction after hazard filtering and a one-facility limit", () => {
  const row = (kind, name, lat, mask, id, remarks, accepted = null) =>
    parseRow([
      kind, name, "同じ住所", lat, 139.62, mask, "横浜市", id,
      remarks, accepted, kind === 0 ? null : "",
    ], "神奈川県");
  const records = [
    row(1, "新田中学校", 35.5412, 0, "A", "", "要配慮者"),
    row(0, "新田中学校 校舎６", 35.5413, 1, "B", ""),
    row(0, "新田中学校 校舎６（３階以上）", 35.5411, 5, "C", "洪水は３階以上"),
    row(0, "新田中学校 体育館３０－１", 35.5409, 4, "D", "高潮時は体育館の指定のみ"),
  ];
  const options = { lat: 35.5415, lon: 139.62, limit: 1, groupFacilities: true };
  const [flood] = searchRecords(records, { ...options, disasterType: "flood" });
  assert.deepEqual(flood.members.map((r) => r.commonId), ["B", "C"]);
  assert.equal(groupConditionsSummaryLabel(flood.members), "備考: 洪水は３階以上");

  const [all] = searchRecords(records, options);
  assert.deepEqual(all.members.map((r) => r.commonId).sort(), ["A", "B", "C", "D"]);
  const summary = groupConditionsSummaryLabel(all.members);
  for (const label of ["洪水は３階以上", "高潮時は体育館の指定のみ", "要配慮者"]) {
    assert.ok(summary.includes(label), label);
  }
});

test("PWA shelter rows match the bundled disaster-mask contract", () => {
  for (const facts of [[], ["", "", ""]]) {
    const shelter = (mask) => [1, "指定避難所", "住所", 35, 139, mask, "市", "id", ...facts];
    assert.ok(parseRow(shelter(0), "神奈川県"));
    assert.equal(parseRow(shelter(16), "神奈川県"), null);
  }
  const badRow = [1, "指定避難所", "住所", 35, 139, 16, "市", "id"];
  const refreshed = refreshData({ rows: [badRow, ...rows.slice(1)] });
  assert.equal(refreshed.skipped, 1);
  assert.throws(() => validatePrefectureRefresh(refreshManifest, refreshPref, refreshed));
});

test("PWA current scripts inventory direct storage writes (Q-09)", () => {
  // This is a source check for the current scripts and direct API
  // syntax, not a comprehensive browser storage or data-flow audit.
  // Cache Storage (shell/data bundles) is a separate route.
  const writes = [];
  for (const name of ["app.js", "logic.js", "service-worker.js"]) {
    const src = readPublic(name);
    assert.ok(!src.includes("sessionStorage"), `${name}: sessionStorage`);
    assert.ok(!src.includes("indexedDB"), `${name}: indexedDB`);
    assert.ok(!src.includes("document.cookie"), `${name}: document.cookie`);
    for (const m of src.matchAll(/localStorage\.setItem\(\s*([A-Za-z_$][\w$]*)/g)) {
      writes.push(`${name}:${m[1]}`);
    }
  }
  assert.deepEqual(writes.sort(), ["app.js:PREF_KEY", "app.js:TYPE_KEY"]);
  const app = readPublic("app.js");
  assert.match(app, /localStorage\.setItem\(PREF_KEY,\s*pref\.code\)/);
  assert.match(app, /localStorage\.setItem\(TYPE_KEY,\s*els\.disasterType\.value\)/);
});

test("app fetch paths validate response metadata before trusting it (Q-09 slice 35)", () => {
  const app = readPublic("app.js");
  // Pet overlay (same-origin): contradictory/redirected is refused.
  assert.ok(app.includes("readResponseMetadata(res)"));
  assert.ok(app.includes("!petMeta || petMeta.redirected"));
  // Geocode (external): contradictory metadata is an error, not results.
  assert.ok(app.includes("readResponseMetadata(res);\n      if (!geoMeta)"));
  // Hazard tile: only a genuine unredirected 404 means no-tile;
  // contradictory metadata is a layer error, never "not colored".
  assert.ok(app.includes("tileMeta.status === 404 && !tileMeta.redirected"));
  assert.ok(!app.includes("res.status === 404"));
});

test("pet/geocode/hazard bodies are read with byte caps (Q-09 slice 38)", () => {
  const app = readPublic("app.js");
  assert.ok(app.includes("readBoundedResponseBytes(res, MAX_PET_STATUS_BYTES)"));
  assert.ok(app.includes("readBoundedResponseBytes(petRes, MAX_PET_STATUS_BYTES)"));
  assert.ok(app.includes("readBoundedResponseBytes(res, MAX_GEOCODE_BYTES)"));
  assert.ok(app.includes("readBoundedResponseBytes(res, MAX_HAZARD_TILE_BYTES)"));
  assert.ok(!app.includes("res.blob()"));
});

test("only a complete pet response can generate a Cache.put candidate", () => {
  const app = readPublic("app.js");
  for (const [start, end] of [
    ["async function loadPetDataOnce(", "async function reconfirmLegacyWithdrawal("],
    ["async function onForceRefresh(", "async function onGeocode("],
  ]) {
    const path = app.slice(app.indexOf(start), app.indexOf(end));
    assert.match(path, /petMeta.status !== 200/);
    assert.ok(path.indexOf("petMeta.status !== 200") < path.indexOf("readBoundedResponseBytes("));
    assert.ok(path.indexOf("parsePetStatusOverlay(") < path.indexOf("petResponseForCache("));
  }
  const helper = app.slice(app.indexOf("function petResponseForCache("),app.indexOf("async function loadPetDataOnce("));
  assert.match(helper, /get\?\.\("vary"\)/);
  assert.match(helper, /headers.set\("vary", vary\)/);
  assert.doesNotMatch(helper, /headers\.(?:set|append)\("content-(?:length|encoding)"/i);
});
