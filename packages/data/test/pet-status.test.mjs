import { test } from "node:test";
import assert from "node:assert/strict";
import {
  loadPetStatus,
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
