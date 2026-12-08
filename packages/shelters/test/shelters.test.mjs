import { test } from "node:test";
import assert from "node:assert/strict";
import { haversineKm, searchShelters } from "../dist/index.js";

const records = [
  {
    kind: "emergency", name: "近い津波避難場所", address: "横浜市西区1-1",
    lat: 35.466, lon: 139.623, disasterTypes: ["tsunami", "earthquake"],
    prefecture: "神奈川県", municipality: "横浜市西区", commonId: "E1",
  },
  {
    kind: "emergency", name: "遠い洪水避難場所", address: "横浜市港北区2-2",
    lat: 35.53, lon: 139.63, disasterTypes: ["flood"],
    prefecture: "神奈川県", municipality: "横浜市港北区", commonId: "E2",
  },
  {
    kind: "shelter", name: "中間の指定避難所", address: "横浜市中区3-3",
    lat: 35.44, lon: 139.64, disasterTypes: [],
    prefecture: "神奈川県", municipality: "横浜市中区", commonId: "S1",
  },
];

test("haversineKm sanity", () => {
  const d = haversineKm(35.4657, 139.6223, 35.6812, 139.7671); // Yokohama -> Tokyo
  assert.ok(d > 25 && d < 30, `got ${d}`);
});

test("searchShelters sorts nearest first", () => {
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records });
  assert.equal(res.ok, true);
  assert.equal(res.data.hits[0].name, "近い津波避難場所");
  const distances = res.data.hits.map((h) => h.distanceKm);
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b));
});

test("disasterType filter returns only designated emergency sites", () => {
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records, disasterType: "tsunami",
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.hits.length, 1);
  assert.equal(res.data.hits[0].name, "近い津波避難場所");
});

test("radiusKm and limit are respected", () => {
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records, radiusKm: 1, limit: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.hits.length, 1);
});

test("invalid coordinates fail closed", () => {
  const res = searchShelters({ lat: 999, lon: 0, records });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "invalid-input");
});
