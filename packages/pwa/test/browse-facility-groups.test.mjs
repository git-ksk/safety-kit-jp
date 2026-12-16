// C3 (ROADMAP): GPS-less browse must match the ward in the address
// （港北区 / 横浜市港北区 / 横浜市 港北区）, group designations into
// facilities only after disaster filtering, and apply the display
// limit per facility so a shown facility never loses designations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { browseRecords, parsePrefectureData, parseRow } from "../public/logic.js";

const here = dirname(fileURLToPath(import.meta.url));

// Rows: [kind, name, address, lat, lon, mask, municipality, commonId]
// mask: flood=1, tsunami=16. Municipality names only the city; the
// ward exists only in the address, as in the bundled data.
const rows = [
  [1, "横浜市立綱島東小学校", "神奈川県横浜市港北区綱島東3-1-30", 35.53776, 139.64049, 0, "横浜市", "S1"],
  [0, "横浜市立綱島東小学校　校舎２", "神奈川県横浜市港北区綱島東3-1-30", 35.537446, 139.640372, 15, "横浜市", "E1"],
  [0, "横浜市立綱島東小学校　校舎５", "神奈川県横浜市港北区綱島東3-1-30", 35.537825, 139.640683, 15, "横浜市", "E2"],
  // Same facility name in another ward: a different facility.
  [1, "横浜市立綱島東小学校", "神奈川県横浜市西区綱島東9-9-9", 35.466, 139.623, 0, "横浜市", "S2"],
  [1, "横浜市立西小学校", "神奈川県横浜市西区1-1", 35.466, 139.623, 0, "横浜市", "S3"],
];
const records = rows.map((r) => parseRow(r, "神奈川県"));

test("browse matches the ward part of the address, not other wards", () => {
  for (const query of ["港北区", "横浜市港北区", "横浜市 港北区"]) {
    const result = browseRecords(records, { query, limit: 10 });
    assert.equal(result.total, 3, query);
    assert.equal(result.facilityTotal, 1, query);
    assert.equal(result.groups.length, 1, query);
    assert.equal(result.groups[0].members.length, 3, query);
    assert.ok(result.hits.every((h) => h.distanceKm === null), query);
  }
  const west = browseRecords(records, { query: "西区", limit: 10 });
  assert.equal(west.total, 2);
  assert.equal(west.facilityTotal, 2, "same-named facility in another ward stays separate");
  // Town/block part of the address is not a browse key.
  assert.equal(browseRecords(records, { query: "綱島東3" }).total, 0);
});

test("browse limit counts facilities and never cuts a shown facility", () => {
  const result = browseRecords(records, { query: "横浜市", limit: 1 });
  assert.equal(result.facilityTotal, 3);
  assert.equal(result.groups.length, 1);
  assert.equal(result.hits.length, result.groups[0].members.length);
  assert.ok(result.hits.length > 1, "all designations of the shown facility are kept");
});

test("browse groups after the disaster filter, keeping every survivor", () => {
  const flood = browseRecords(records, { query: "港北区", disasterType: "flood", limit: 10 });
  assert.equal(flood.total, 2, "shelter designation never matches a disaster filter");
  assert.equal(flood.facilityTotal, 1);
  assert.deepEqual(flood.groups[0].members.map((m) => m.commonId).sort(), ["E1", "E2"]);
});

test("bundled Kanagawa data: 綱島東小 13 and 北綱島小 8 are one facility each", () => {
  const file = JSON.parse(
    readFileSync(join(here, "../../data/data/14.json"), "utf8"),
  );
  const { records: bundled, skipped } = parsePrefectureData(file);
  assert.equal(skipped, 0);
  for (const [query, expected] of [["綱島東小学校", 13], ["北綱島小学校", 8]]) {
    const result = browseRecords(bundled, { query, limit: 10 });
    assert.equal(result.total, expected, query);
    assert.equal(result.facilityTotal, 1, query);
    assert.equal(result.groups.length, 1, query);
    assert.equal(result.groups[0].members.length, expected, query);
    assert.equal(result.hits.length, expected, "limit 10 must not cut designations");
  }
  // The ward query itself finds the ward's designations (and only
  // those): every hit's address locality is 横浜市港北区.
  const ward = browseRecords(bundled, { query: "港北区", limit: 100 });
  assert.ok(ward.total > 100, `expected the whole ward, got ${ward.total}`);
  assert.ok(ward.hits.every((h) => h.address.includes("横浜市港北区")));
  const wardSpaced = browseRecords(bundled, { query: "横浜市 港北区", limit: 100 });
  assert.equal(wardSpaced.total, ward.total);
  assert.equal(wardSpaced.facilityTotal, ward.facilityTotal);
});

test("administrative wards match exactly with or without spaces in bundled data", () => {
  for (const [code, city, ward, expectedId, wrongId] of [
    ["14", "横浜市", "南区", "E1410000506201", "E1410000158201"],
    ["23", "名古屋市", "中村区", "E2310000899201", null],
  ]) {
    const { records } = parsePrefectureData(JSON.parse(
      readFileSync(join(here, "../../data/data/" + code + ".json"), "utf8"),
    ));
    const expected = records.filter((r) => r.address
      .replace(/\s+/gu, "").startsWith(r.prefecture + city + ward));
    const ids = (x) => x.map((r) => r.commonId).sort();
    assert.ok(expected.length > 100);
    assert.ok(ids(expected).includes(expectedId));
    for (const query of [city + ward, city + " " + ward, ward]) {
      const matching = browseRecords(records, { query, limit: 100 });
      // A bare ward can be present in another city in the same prefecture.
      if (query !== ward) assert.equal(matching.total, expected.length, query);
      assert.ok(matching.hits.every((r) => r.address.replace(/\s+/gu, "").includes(city + ward) ||
        (query === ward && r.municipality !== city)));
      assert.ok(!ids(matching.hits).includes(wrongId), query);
    }
  }
});

test("ward-looking town text and an unrelated facility name do not override an administrative ward", () => {
  const records = [
    parseRow([1, "南区公会堂", "神奈川県横浜市港南区1", 35.4, 139.5, 0, "横浜市", "false-name"], "神奈川県"),
    parseRow([1, "施設", "神奈川県横浜市南区2", 35.4, 139.5, 0, "横浜市", "true"], "神奈川県"),
    parseRow([1, "施設", "静岡県浜松市央央区龍禅寺町844", 34.7, 137.7, 0, "浜松市", "malformed"], "静岡県"),
    parseRow([1, "施設", "愛知県蒲郡市中部区画整理49B", 34.8, 137.2, 0, "蒲郡市", "town"], "愛知県"),
  ];
  assert.deepEqual(browseRecords(records, {query: "横浜市 南区"}).hits.map(r => r.commonId), ["true"]);
  for (const query of ["央央区", "中部区"]) assert.equal(browseRecords(records, {query}).total, 0);
  assert.equal(browseRecords(records, {query: "南区公会堂"}).total, 1);
});

test("Tokyo special wards are distinct and district names remain facility search terms", () => {
  const rows = [
    parseRow([1, "中央地区会館", "東京都北区1", 35.75, 139.73, 0, "北区", "north"], "東京都"),
    parseRow([1, "施設", "東京都足立区2", 35.77, 139.80, 0, "足立区", "other"], "東京都"),
  ];
  for (const query of ["北区", "東京都北区", "東京都 北区", "中央地区"]) {
    assert.deepEqual(browseRecords(rows, {query}).hits.map(r => r.commonId), ["north"], query);
  }
  assert.equal(browseRecords(rows, {query: "横浜市 北区"}).total, 0);
});

test("qualified address ward can differ from the designation owner without merging rows", () => {
  const file = JSON.parse(readFileSync(join(here, "../../data/data/28.json"), "utf8"));
  const { records } = parsePrefectureData(file);
  const designatedOutsideOwner = records.find((r) => r.commonId === "E2820300087121");
  assert.equal(designatedOutsideOwner.municipality, "明石市");
  assert.ok(designatedOutsideOwner.address.startsWith("兵庫県神戸市西区"));
  const input = [designatedOutsideOwner,
    { ...designatedOutsideOwner, address: "神戸市西区曙町1070", commonId: "no-pref" },
    { ...designatedOutsideOwner, address: "大阪府神戸市西区曙町1070", commonId: "wrong-pref" }];
  for (const query of ["神戸市西区", "神戸市 西区", "西区"]) {
    assert.deepEqual(browseRecords(input, {query}).hits.map(r => r.commonId), ["E2820300087121"], query);
  }
});

test("browse offset pages facilities without duplicates, skips, or splitting", () => {
  const all = browseRecords(records, { query: "横浜市", limit: 100 });
  assert.equal(all.offset, 0);
  const paged = [];
  for (let offset = 0; offset < all.facilityTotal; offset += 1) {
    const page = browseRecords(records, { query: "横浜市", limit: 1, offset });
    assert.equal(page.offset, offset);
    assert.equal(page.total, all.total);
    assert.equal(page.facilityTotal, all.facilityTotal);
    assert.equal(page.groups.length, 1);
    // A shown facility keeps every designation on its page.
    assert.equal(page.hits.length, page.groups[0].members.length);
    paged.push(page.groups[0]);
  }
  assert.deepEqual(
    paged.map((g) => [g.name, g.address, g.members.map((m) => m.commonId)]),
    all.groups.map((g) => [g.name, g.address, g.members.map((m) => m.commonId)]),
    "pages concatenate to the single-page order",
  );
  // Offset past the end clamps and shows nothing; junk offsets are 0.
  const past = browseRecords(records, { query: "横浜市", limit: 10, offset: 999 });
  assert.equal(past.offset, all.facilityTotal);
  assert.equal(past.groups.length, 0);
  for (const offset of [-1, Number.NaN, "2"]) {
    assert.equal(browseRecords(records, { query: "横浜市", limit: 1, offset }).offset, 0);
  }
});

test("bundled ward browse pages concatenate to the wide-limit order", () => {
  const file = JSON.parse(
    readFileSync(join(here, "../../data/data/14.json"), "utf8"),
  );
  const { records: bundled } = parsePrefectureData(file);
  const wide = browseRecords(bundled, { query: "港北区", limit: 30 });
  const paged = [0, 10, 20].flatMap(
    (offset) => browseRecords(bundled, { query: "港北区", limit: 10, offset }).groups,
  );
  assert.deepEqual(
    paged.map((g) => [g.name, g.address, g.members.length]),
    wide.groups.map((g) => [g.name, g.address, g.members.length]),
  );
});

test("postal/address strings browse by prefecture/municipality/ward, town disclosed as unused", () => {
  // The postal-assist candidate fills the address field with
  // 都道府県＋市区町村＋町名 (sample entries: 北海道札幌市中央区大通東,
  // 北海道夕張市南部青葉町). The same string in the GPS-less browse
  // must find that ward/municipality offline, without pretending the
  // town part narrowed the list.
  const hokkaido = [
    parseRow([1, "中央小学校", "北海道札幌市中央区大通東1", 43.06, 141.35, 0, "札幌市", "sapporo-chuo"], "北海道"),
    parseRow([1, "北小学校", "北海道札幌市北区北1", 43.07, 141.34, 0, "札幌市", "sapporo-kita"], "北海道"),
    parseRow([1, "夕張小学校", "北海道夕張市南部青葉町1", 43.05, 141.97, 0, "夕張市", "yubari"], "北海道"),
    parseRow([1, "南部小学校", "北海道夕張市南部菊水町1", 43.05, 141.97, 0, "夕張市", "yubari-2"], "北海道"),
  ];
  for (const query of [
    "北海道札幌市中央区大通東", "札幌市中央区大通東", "北海道 札幌市 中央区",
    "北海道札幌市中央区", "中央区大通東",
  ]) {
    const result = browseRecords(hokkaido, { addressAssist: true, query });
    assert.deepEqual(result.hits.map((h) => h.commonId), ["sapporo-chuo"], query);
  }
  assert.equal(
    browseRecords(hokkaido, { addressAssist: true, query: "北海道札幌市中央区大通東" }).townPartIgnored,
    true, "town suffix dropped must be disclosed");
  assert.equal(
    browseRecords(hokkaido, { addressAssist: true, query: "北海道札幌市中央区" }).townPartIgnored,
    false, "exact ward query drops nothing");
  for (const query of ["北海道夕張市南部青葉町", "夕張市南部青葉町", "北海道 夕張市"]) {
    const result = browseRecords(hokkaido, { addressAssist: true, query });
    assert.equal(result.total, 2, `${query}: whole municipality, not one town`);
    assert.equal(result.townPartIgnored, query !== "北海道 夕張市", query);
  }
  // A prefecture prefix is a constraint, never decoration.
  for (const query of [
    "神奈川県札幌市中央区大通東", "神奈川県夕張市南部青葉町", "北海道",
    "北海道 神奈川県札幌市中央区大通東",
    "横浜市中央区大通東", "札幌市港北区綱島東", "札幌市央央区大通東",
  ]) {
    assert.equal(browseRecords(hokkaido, { addressAssist: true, query }).total, 0, query);
  }
  // Facility names are not addresses: no broadening to ward/city.
  const yokohama = browseRecords(records, { addressAssist: true, query: "神奈川県横浜市港北区綱島東" });
  assert.equal(yokohama.total, 3);
  assert.equal(yokohama.townPartIgnored, true);
  assert.equal(
    browseRecords(records, { addressAssist: true, query: "神奈川県横浜市立綱島東小学校" }).total, 4,
    "prefecture + facility name still matches the facility");
  assert.equal(
    browseRecords(records, { addressAssist: true, query: "横浜市港北区綱島東小学校" }).total, 0,
    "facility suffix must not broaden to the ward");
  assert.equal(
    browseRecords(records, { addressAssist: true, query: "横浜市立綱島東" }).total, 4,
    "市立… stays a facility-name search");
  // Tokyo special ward address form.
  const tokyo = [
    parseRow([1, "丸の内小学校", "東京都千代田区丸の内1", 35.68, 139.76, 0, "千代田区", "chiyoda"], "東京都"),
    parseRow([1, "中央小学校", "東京都中央区銀座1", 35.67, 139.77, 0, "中央区", "chuo"], "東京都"),
  ];
  for (const query of ["東京都千代田区丸の内", "東京都 千代田区"]) {
    const result = browseRecords(tokyo, { addressAssist: true, query });
    assert.deepEqual(result.hits.map((h) => h.commonId), ["chiyoda"], query);
  }
});

test("address assistance never widens a known facility search, even when disaster filtering removes it", () => {
  const file = JSON.parse(
    readFileSync(join(here, "../../data/data/14.json"), "utf8"),
  );
  const { records: bundled } = parsePrefectureData(file);
  const query = "川崎市中原平和";
  const result = browseRecords(bundled, { addressAssist: true, query });
  assert.ok(result.total > 0);
  assert.ok(result.hits.every((h) => h.name.includes(query)));
  assert.equal(result.townPartIgnored, false);
  const sample = [
    parseRow([1, "夕張市公園別名", "北海道夕張市南部青葉町1", 43, 141, 0, "夕張市", "actual"], "北海道"),
    parseRow([1, "夕張小学校", "北海道夕張市南部菊水町1", 43, 141, 1, "夕張市", "wrong"], "北海道"),
  ];
  const rows = browseRecords(sample, { addressAssist: true, query: "夕張市公園別名", disasterType: "flood" });
  assert.equal(rows.total, 0);
  assert.equal(rows.townPartIgnored, false);
  // A v40 caller cannot present the new warning; do not widen for it.
  assert.equal(browseRecords(bundled, { query: "神奈川県横浜市港北区綱島東" }).total, 0);
});

test("expanded municipality address requires a matching physical city", () => {
  const file = JSON.parse(
    readFileSync(join(here, "../../data/data/28.json"), "utf8"),
  );
  const { records: bundled } = parsePrefectureData(file);
  const source = bundled.find((row) => row.commonId === "E2820300087121");
  assert.ok(source);
  assert.equal(source.municipality, "明石市");
  const result = browseRecords(bundled, { addressAssist: true, query: "兵庫県明石市大久保町", limit: 100 });
  assert.ok(result.total > 0);
  assert.ok(result.hits.every((h) => !h.address.includes("神戸市")));
  const ward = browseRecords([source], { addressAssist: true, query: "兵庫県 神戸市 西区" });
  assert.deepEqual(ward.hits.map((h) => h.commonId), [source.commonId]);
});

test("a facility-like town suffix requires corroboration by a real bundled address", () => {
  const file = JSON.parse(
    readFileSync(join(here, "../../data/data/27.json"), "utf8"),
  );
  const { records: bundled } = parsePrefectureData(file);
  const result = browseRecords(bundled, { addressAssist: true, query: "大阪府大阪市天王寺区四天王寺" });
  assert.ok(result.total > 0);
  assert.equal(result.townPartIgnored, true);
  assert.ok(result.hits.every((h) => h.address.includes("天王寺区")));
  assert.equal(browseRecords(bundled, { addressAssist: true, query: "大阪府大阪市天王寺区架空避難寺" }).total, 0);
});

test("spaced town part browses by ward/municipality only when a bundled address corroborates it", () => {
  // 空白で分けた町名 (C3): 横浜市 港北区 綱島東 / 夕張市 南部青葉町
  // used to AND the town token against facility names, so a town
  // that is no facility's name returned 0. A corroborated town is
  // now dropped like the unspaced form, with townPartIgnored set.
  for (const query of [
    "横浜市港北区 綱島東", "横浜市 港北区 綱島東",
    "神奈川県 横浜市 港北区 綱島東", "港北区 綱島東",
    "横浜市　港北区　綱島東", "横浜市港北区 綱島 東",
    "横浜市港北区綱島東 3-1-30", "横浜市 港北区 綱島東 3丁目",
  ]) {
    const result = browseRecords(records, { addressAssist: true, query });
    assert.equal(result.total, 3, query);
    assert.equal(result.townPartIgnored, true, query);
  }
  const hokkaido = [
    parseRow([1, "中央小学校", "北海道札幌市中央区大通東1", 43.06, 141.35, 0, "札幌市", "sapporo-chuo"], "北海道"),
    parseRow([1, "北小学校", "北海道札幌市北区北1", 43.07, 141.34, 0, "札幌市", "sapporo-kita"], "北海道"),
    parseRow([1, "夕張小学校", "北海道夕張市南部青葉町1", 43.05, 141.97, 0, "夕張市", "yubari"], "北海道"),
    parseRow([1, "南部小学校", "北海道夕張市南部菊水町1", 43.05, 141.97, 0, "夕張市", "yubari-2"], "北海道"),
  ];
  for (const query of [
    "北海道 札幌市 中央区 大通東", "札幌市 中央区 大通東", "中央区 大通東",
  ]) {
    const result = browseRecords(hokkaido, { addressAssist: true, query });
    assert.deepEqual(result.hits.map((h) => h.commonId), ["sapporo-chuo"], query);
    assert.equal(result.townPartIgnored, true, query);
  }
  for (const query of [
    "夕張市 南部青葉町", "北海道 夕張市 南部青葉町", "夕張市 南部 青葉町",
    "夕張市南部青葉町 1",
  ]) {
    const result = browseRecords(hokkaido, { addressAssist: true, query });
    assert.equal(result.total, 2, `${query}: whole municipality, not one town`);
    assert.equal(result.townPartIgnored, true, query);
  }
  const tokyo = [
    parseRow([1, "丸の内小学校", "東京都千代田区丸の内1", 35.68, 139.76, 0, "千代田区", "chiyoda"], "東京都"),
    parseRow([1, "中央小学校", "東京都中央区銀座1", 35.67, 139.77, 0, "中央区", "chuo"], "東京都"),
  ];
  for (const query of ["東京都 千代田区 丸の内", "千代田区 丸の内"]) {
    const result = browseRecords(tokyo, { addressAssist: true, query });
    assert.deepEqual(result.hits.map((h) => h.commonId), ["chiyoda"], query);
    assert.equal(result.townPartIgnored, true, query);
  }
  // Facility keywords after a space keep narrowing; they are not
  // dropped as a town part.
  for (const [query, total] of [
    ["横浜市港北区 綱島東小学校", 3],
    ["横浜市港北区 綱島東小", 3],
    ["港北区 小学校", 3],
    // A ward city without its ward never widens to the whole city.
    ["横浜市 綱島東", 4],
  ]) {
    const result = browseRecords(records, { addressAssist: true, query });
    assert.equal(result.total, total, query);
    assert.equal(result.townPartIgnored, false, query);
  }
  // Unknown towns and wrong prefecture/ward stay fail-closed.
  for (const [rows, query] of [
    [records, "横浜市港北区 存在しない町"],
    [records, "横浜市 中央区 綱島東"],
    [hokkaido, "夕張市 存在しない町"],
    [hokkaido, "神奈川県 夕張市 南部青葉町"],
  ]) {
    assert.equal(
      browseRecords(rows, { addressAssist: true, query }).total, 0, query);
  }
  // A bare ward shared by two cities: a town corroborated in one
  // city must not widen to both; naming the city still works.
  const osaka = [
    parseRow([1, "梅田小学校", "大阪府大阪市北区梅田1", 34.7, 135.5, 0, "大阪市", "osaka-kita"], "大阪府"),
    parseRow([1, "長曽根小学校", "大阪府堺市北区長曽根町1", 34.57, 135.5, 0, "堺市", "sakai-kita"], "大阪府"),
  ];
  assert.equal(
    browseRecords(osaka, { addressAssist: true, query: "北区 長曽根町" }).total,
    0, "ambiguous bare ward must not drop the town token");
  const sakai = browseRecords(osaka, { addressAssist: true, query: "堺市 北区 長曽根町" });
  assert.deepEqual(sakai.hits.map((h) => h.commonId), ["sakai-kita"]);
  assert.equal(sakai.townPartIgnored, true);
  // An old caller that cannot disclose the dropped town gets no
  // widening.
  assert.equal(browseRecords(hokkaido, { query: "夕張市 南部青葉町" }).total, 0);
});

test("spaced address evidence must start at the physical locality, and exact facility tokens still narrow", () => {
  const fixture = [
    parseRow([1, "梅田", "大阪府大阪市北区梅田1", 34.7, 135.5, 0, "大阪市", "one"], "大阪府"),
    parseRow([1, "別施設", "大阪府大阪市北区同心1", 34.7, 135.5, 0, "大阪市", "two"], "大阪府"),
    parseRow([1, "実在施設", "大阪府大阪市北区同心2（大阪市北区架空町1）", 34.7, 135.5, 0, "大阪市", "three"], "大阪府"),
  ];
  const query = (query) => browseRecords(fixture, { addressAssist: true, query });
  assert.deepEqual(query("大阪市 北区 梅田").hits.map((h) => h.commonId), ["one"]);
  assert.equal(query("大阪市 北区 梅田").townPartIgnored, false);
  assert.equal(query("大阪市 北区 梅田 1").total, 0, "a block number cannot hide a facility-name conflict");
  assert.equal(query("大阪市 北区 架空町").total, 0);
  for (const block of ["3-1-30", "3丁目1番30号", "３－１－３０"]) {
    assert.equal(query("大阪市 北区 同心 " + block).total, 3, block);
  }
  assert.equal(query("大阪市 北区 同心 3丁目未確定").total, 0);
});

test("spaced town evidence is never borrowed from a different ward with a matching suffix", () => {
  const file = JSON.parse(
    readFileSync(join(here, "../../data/data/27.json"), "utf8"),
  );
  const { records: bundled } = parsePrefectureData(file);
  const wrongWard = browseRecords(bundled, { addressAssist: true, query: "淀川区 淡路" });
  const exactWard = browseRecords(bundled, { addressAssist: true, query: "東淀川区 淡路" });
  assert.equal(wrongWard.townPartIgnored, false);
  assert.ok(wrongWard.hits.every((h) => h.name.includes("淡路")));
  assert.ok(exactWard.total > 0);
  assert.equal(exactWard.townPartIgnored, true);
  assert.ok(exactWard.hits.every((h) => h.address.includes("東淀川区")));
});

test("a corroborated divided town beats its shorter prefix and can end in a facility word", () => {
  for (const [code, query] of [
    ["01", "札幌市 西区 西野 一条"],
    ["27", "大阪市 天王寺区 四天王寺"],
  ]) {
    const file = JSON.parse(
      readFileSync(join(here, "../../data/data/" + code + ".json"), "utf8"),
    );
    const { records: bundled } = parsePrefectureData(file);
    const result = browseRecords(bundled, { addressAssist: true, query });
    assert.ok(result.total > 0, query);
    assert.equal(result.townPartIgnored, true, query);
  }
});

test("county + town/village address browses by the municipality, county disclosed as unused", () => {
  // 郡名を含む住所表記 (C3): postal/address strings name a town
  // with its county (青森県上北郡横浜町…), but the bundled
  // municipality is 横浜町 alone and most bundled addresses omit
  // the county, so every county form used to return 0.
  const load = (code) => parsePrefectureData(JSON.parse(
    readFileSync(join(here, "../../data/data/" + code + ".json"), "utf8"),
  )).records;
  const aomori = load("02");
  const plain = browseRecords(aomori, { addressAssist: true, countyAssist: true, query: "横浜町", limit: 100 });
  assert.ok(plain.total > 0);
  assert.equal(plain.townPartIgnored, false);
  for (const query of [
    "上北郡横浜町", "青森県上北郡横浜町", "上北郡 横浜町",
    "青森県 上北郡 横浜町", "青森県上北郡 横浜町", "青森県 上北郡横浜町",
    "上北郡横浜町字林ノ後",
  ]) {
    const result = browseRecords(aomori, { addressAssist: true, countyAssist: true, query, limit: 100 });
    assert.equal(result.total, plain.total, `${query}: whole municipality`);
    assert.equal(result.townPartIgnored, true, `${query}: county/town part disclosed as unused`);
    assert.ok(result.hits.every((h) => h.municipality === "横浜町"), query);
  }
  // Fail-closed: wrong prefecture, county+city, county alone,
  // unknown town, and facility names never broaden.
  for (const query of [
    "神奈川県上北郡横浜町", "上北郡青森市", "上北郡",
    "上北郡存在しない町", "上北郡横浜町小学校",
    "上北郡横浜町 存在しない町",
  ]) {
    assert.equal(
      browseRecords(aomori, { addressAssist: true, countyAssist: true, query }).total, 0, query);
  }
  // An old caller that cannot disclose the dropped county gets no
  // widening.
  assert.equal(browseRecords(aomori, { query: "上北郡横浜町" }).total, 0);
  assert.equal(browseRecords(aomori, { query: "上北郡 横浜町" }).total, 0);

  // Where bundled addresses do carry the county, it corroborates
  // the right county and refutes a wrong one; the physical
  // county-prefixed address still counts as the same municipality
  // for the town-suffix form.
  const hokkaido = load("01");
  const nakashibetsu = browseRecords(
    hokkaido, { addressAssist: true, countyAssist: true, query: "中標津町", limit: 100 });
  assert.ok(nakashibetsu.total > 0);
  for (const query of [
    "標津郡中標津町", "北海道標津郡中標津町東14条北", "中標津町東14条北",
  ]) {
    const result = browseRecords(hokkaido, { addressAssist: true, countyAssist: true, query, limit: 100 });
    assert.equal(result.total, nakashibetsu.total, query);
    assert.equal(result.townPartIgnored, true, query);
  }
  assert.equal(
    browseRecords(hokkaido, { addressAssist: true, countyAssist: true, query: "空知郡中標津町" }).total,
    0, "a county the bundled addresses refute must not broaden");

  // A municipality whose own name contains 郡 (上郡町) is not a
  // county+town split, and its real county form still works.
  const hyogo = load("28");
  const kamigori = browseRecords(
    hyogo, { addressAssist: true, countyAssist: true, query: "上郡町", limit: 100 });
  assert.ok(kamigori.total > 0);
  assert.equal(kamigori.townPartIgnored, false);
  for (const query of ["赤穂郡上郡町", "兵庫県赤穂郡上郡町"]) {
    const result = browseRecords(hyogo, { addressAssist: true, countyAssist: true, query, limit: 100 });
    assert.equal(result.total, kamigori.total, query);
    assert.equal(result.townPartIgnored, true, query);
  }
  const withPrefecture = browseRecords(
    hyogo, { addressAssist: true, countyAssist: true, query: "兵庫県上郡町", limit: 100 });
  assert.equal(withPrefecture.total, kamigori.total);
  assert.equal(withPrefecture.townPartIgnored, false);

  // A spaced town after the county form still needs corroboration
  // from a bundled address, exactly like the plain municipality.
  const fixture = [
    parseRow([1, "横浜町立横浜小学校", "青森県横浜町字林ノ後1", 41.08, 141.24, 0, "横浜町", "yoko"], "青森県"),
    parseRow([1, "別施設", "青森県横浜町字鶏沢2", 41.08, 141.24, 0, "横浜町", "other"], "青森県"),
  ];
  for (const query of [
    "上北郡 横浜町 字林ノ後", "上北郡横浜町 字林ノ後", "上北郡横浜町 1",
  ]) {
    const result = browseRecords(fixture, { addressAssist: true, countyAssist: true, query });
    assert.equal(result.total, 2, query);
    assert.equal(result.townPartIgnored, true, query);
  }
  for (const query of [
    "上北郡横浜町 字存在しない", "上北郡横浜町立横浜小学校",
  ]) {
    assert.equal(
      browseRecords(fixture, { addressAssist: true, countyAssist: true, query }).total, 0, query);
  }
});

test("county addresses match the exact municipality and require a county-aware shell", () => {
  const hokkaido = parsePrefectureData(JSON.parse(
    readFileSync(join(here, "../../data/data/01.json"), "utf8"),
  )).records;
  const options = { addressAssist: true, countyAssist: true, limit: 100 };
  for (const [query, municipality, expected] of [
    ["北海道標津郡標津町", "標津町", 37],
    ["北海道茅部郡森町", "森町", 90],
    ["標津郡 中標津町 東14条北", "中標津町", 60],
    ["北海道余市郡余市町", "余市町", 106],
  ]) {
    const result = browseRecords(hokkaido, { ...options, query });
    assert.equal(result.total, expected, query);
    assert.ok(result.hits.length && result.hits.every((hit) => hit.municipality === municipality), query);
    assert.equal(result.townPartIgnored, true, query);
  }
  for (const query of [
    "松前郡松前町パートナーシップランド",
    "標津郡標津町薫別川左岸高台",
    "札幌市偽郡余市町",
  ]) {
    const result = browseRecords(hokkaido, { ...options, query });
    assert.equal(result.total, 0, query);
    assert.equal(result.townPartIgnored, false, query);
  }
  for (const query of ["標津郡標津町", "北海道 標津郡 標津町", "標津郡 中標津町 東14条北"]) {
    const result = browseRecords(hokkaido, { ...options, countyAssist: false, query });
    assert.equal(result.total, 0, query);
    assert.equal(result.townPartIgnored, false, query);
    assert.equal(browseRecords(hokkaido, { ...options, addressAssist: false, query }).total, 0, query);
  }
});

test("spaced town is corroborated even if its only physical address includes a county", () => {
  const fixture = [
    parseRow([1, "高台A", "北海道標津郡中標津町東14条北4-4", 43.55, 144.98, 0, "中標津町", "a"], "北海道"),
    parseRow([1, "高台B", "北海道中標津町別の町1", 43.56, 144.98, 0, "中標津町", "b"], "北海道"),
  ];
  const options = { addressAssist: true, countyAssist: true };
  const allowed = browseRecords(fixture, { ...options, query: "北海道 標津郡 中標津町 東14条北" });
  assert.equal(allowed.total, 2);
  assert.equal(allowed.townPartIgnored, true);
  for (const query of ["空知郡 中標津町 東14条北", "標津郡 中標津町 存在しない町"]) {
    const result = browseRecords(fixture, { ...options, query });
    assert.equal(result.total, 0, query);
    assert.equal(result.townPartIgnored, false, query);
  }
});
