import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PREFECTURES,
  loadPetStatus,
  loadPrefectureRows,
  parsePetStatusOverlay,
  petStatusForShelter,
} from "../dist/index.js";

const source = {
  name: "テスト市公式ページ",
  url: "https://example.invalid/pet",
  retrievedAt: "2026-12-09",
};
const shelter = { commonId: "E1", name: "テスト避難所", lat: 35.0, lon: 139.0 };

test("bundled pet overlay loads and every record is sourced", () => {
  const res = loadPetStatus();
  assert.equal(res.ok, true);
  assert.ok(res.data.records.length >= 2);
  for (const r of res.data.records) {
    assert.ok(r.commonId, r.name);
    assert.match(r.source.url, /^https:\/\//);
    assert.ok(r.source.retrievedAt);
  }
  // Seed: Matsudo city official page (verified 2026-12-09).
  const matsudo = res.data.records.filter((r) => r.municipality === "松戸市");
  assert.equal(matsudo.length, 2);
  assert.ok(matsudo.every((r) => r.status === "allowed"));
});

test("overlay validation fails closed on unsourced or unknown records", () => {
  const cases = [
    { version: 2, records: [] },
    { version: 1, records: [{ name: "x", commonId: "E1", status: "unknown", source }] },
    { version: 1, records: [{ name: "x", commonId: "E1", status: "allowed" }] },
    { version: 1, records: [{ name: "x", status: "allowed", source }] },
    {
      version: 1,
      records: [
        { name: "x", commonId: "E1", status: "allowed", source },
        { name: "y", commonId: "E1", status: "not-allowed", source },
      ],
    },
  ];
  for (const c of cases) {
    const res = parsePetStatusOverlay(c);
    assert.equal(res.ok, false, JSON.stringify(c));
    assert.equal(res.error.kind, "parse");
  }
});

test("matching prefers commonId, falls back to exact name + nearby coords", () => {
  const byId = [{ commonId: "E1", name: "別名", status: "allowed", source }];
  assert.equal(petStatusForShelter(shelter, byId).status, "allowed");
  const byName = [
    { name: "テスト避難所", lat: 35.001, lon: 139.001, status: "not-allowed", source },
  ];
  assert.equal(petStatusForShelter(shelter, byName).status, "not-allowed");
  const tooFar = [
    { name: "テスト避難所", lat: 36.0, lon: 139.0, status: "allowed", source },
  ];
  assert.equal(petStatusForShelter(shelter, tooFar).status, "unknown");
  const otherName = [
    { name: "別の避難所", lat: 35.0, lon: 139.0, status: "allowed", source },
  ];
  assert.equal(petStatusForShelter(shelter, otherName).status, "unknown");
});

test("no record or disagreeing records yield explicit unknown, never a guess", () => {
  assert.deepEqual(petStatusForShelter(shelter, []), { status: "unknown" });
  const conflict = [
    { commonId: "E1", name: "テスト避難所", status: "allowed", source },
    { commonId: "E1", name: "テスト避難所", status: "not-allowed", source },
  ];
  assert.deepEqual(petStatusForShelter(shelter, conflict), { status: "unknown" });
});

test("petStatusForShelter fails closed (unknown) on wrong-typed JS input", () => {
  const good = [{ commonId: "E1", name: "テスト避難所", status: "allowed", source }];
  assert.equal(petStatusForShelter(shelter, good).status, "allowed");
  // Never a crash, never an unsourced allowed/not-allowed misreport.
  for (const [s, records] of [
    [null, good],
    [shelter, null],
    [shelter, "records"],
    [{ ...shelter, name: 123 }, good],
    // Hand-built records bypassing parsePetStatusOverlay:
    [shelter, [{ commonId: "E1", name: "x", status: "allowed" }]],
    [shelter, [{ commonId: "E1", name: "x", status: "maybe", source }]],
    [shelter, [{ commonId: "E1", name: "x", status: "allowed",
                 source: { name: "x", url: "u", retrievedAt: "" } }]],
    // A malformed matching record poisons even a valid one:
    [shelter, [...good, { commonId: "E1", name: "x", status: "bogus", source }]],
    [{ commonId: "", name: "テスト避難所", lat: Number.NaN, lon: 139 },
     [{ name: "テスト避難所", lat: 35, lon: 139, status: "allowed", source }]],
  ]) {
    assert.deepEqual(petStatusForShelter(s, records), { status: "unknown" });
  }
  // Optional overlay fields, when present, must be strings.
  const badNote = parsePetStatusOverlay({
    version: 1,
    records: [{ name: "x", commonId: "E1", status: "allowed", note: 5, source }],
  });
  assert.equal(badNote.ok, false);
});

test("bundled pet records all resolve to bundled shelters, exactly", () => {
  // Cross-check the overlay against the bundled GSI shelter dataset:
  // every record's commonId must exist there, with the same name,
  // prefecture and municipality, and coordinates within 0.5 km.
  // A weekly data update that removes/renames a shelter therefore
  // fails this test instead of silently orphaning pet records —
  // the overlay must then be re-verified against its official source.
  const pet = loadPetStatus();
  assert.equal(pet.ok, true);
  const byId = new Map();
  for (const pref of PREFECTURES) {
    const res = loadPrefectureRows(pref.code);
    assert.equal(res.ok, true, pref.code);
    for (const row of res.data.rows) {
      byId.set(row[7], {
        name: row[1], lat: row[3], lon: row[4],
        municipality: row[6], prefecture: pref.name,
      });
    }
  }
  const seen = new Set();
  for (const r of pet.data.records) {
    assert.ok(!seen.has(r.commonId), `duplicate commonId ${r.commonId}`);
    seen.add(r.commonId);
    const shelter = byId.get(r.commonId);
    assert.ok(shelter, `pet record ${r.commonId} (${r.name}) not in bundled shelters`);
    assert.equal(r.name, shelter.name, r.commonId);
    assert.equal(r.prefecture, shelter.prefecture, r.commonId);
    assert.equal(r.municipality, shelter.municipality, r.commonId);
    assert.equal(typeof r.lat, "number", r.commonId);
    assert.equal(typeof r.lon, "number", r.commonId);
    const km = Math.hypot((shelter.lat - r.lat) * 111, (shelter.lon - r.lon) * 91);
    assert.ok(km <= 0.5, `${r.commonId} coords ${km.toFixed(3)} km from shelter`);
    // Source date must be a real calendar date, not a placeholder.
    assert.match(r.source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/, r.commonId);
    const d = new Date(`${r.source.retrievedAt}T00:00:00Z`);
    assert.ok(!Number.isNaN(d.getTime()), r.commonId);
    assert.equal(d.toISOString().slice(0, 10), r.source.retrievedAt, r.commonId);
  }
});
