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
