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
    // Control characters in overlay text fail closed (Q-09 slice 55).
    { version: 1, records: [{ name: "x\u001b[2K", commonId: "E1", status: "allowed", source }] },
    { version: 1, records: [{ name: "x", commonId: "E1", status: "allowed", note: "備考\u0000", source }] },
    { version: 1, records: [{ name: "x", commonId: "E1", status: "allowed", source: { ...source, name: "出典\u007f" } }] },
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
  // Hand-built matching records must obey the same overlay text guard,
  // but valid tab and CR/LF formatting must survive a direct lookup.
  const withNote = { ...good[0], note: "備考\r\n対象\t小型犬" };
  assert.equal(petStatusForShelter(shelter, [withNote]).note, withNote.note);
  for (const bad of [
    { ...withNote, name: "避難所\u0000" },
    { ...withNote, note: "備考\u007f" },
    { ...withNote, source: { ...source, updatedAt: "2026-12\u0000" } },
  ]) {
    assert.deepEqual(petStatusForShelter(shelter, [withNote, bad]), { status: "unknown" });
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
        kind: row[0],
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
    // Every bundled record carries a scope note and sane dates:
    // no empty note, no future verification date, updatedAt is a
    // real date or month (never a fabricated day).
    assert.ok(typeof r.note === "string" && r.note.trim().length > 0, r.commonId);
    assert.ok(
      r.source.retrievedAt <= new Date().toISOString().slice(0, 10),
      `${r.commonId} retrievedAt in the future: ${r.source.retrievedAt}`,
    );
    if (r.source.updatedAt !== undefined) {
      assert.match(r.source.updatedAt, /^\d{4}-\d{2}(-\d{2})?$/, r.commonId);
      assert.ok(r.source.updatedAt.slice(0, 7) <= r.source.retrievedAt.slice(0, 7),
        `${r.commonId} updatedAt after retrievedAt`);
    }
    // Scope must agree with the bundled row kind it is attached to.
    if (r.appliesTo === "shelter") assert.equal(shelter.kind, 1, r.commonId);
    if (r.appliesTo === "emergency") assert.equal(shelter.kind, 0, r.commonId);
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

test("scope: disasterTypes / notAllowedDisasterTypes / appliesTo cross-check", () => {
  // 地震時○・風水害時× (Himeji-style): flood must never resolve allowed.
  const eqOnly = [{
    commonId: "E1", name: "テスト避難所", status: "allowed",
    disasterTypes: ["earthquake"],
    notAllowedDisasterTypes: ["flood", "landslide", "storm-surge", "inland-flood"],
    appliesTo: "emergency", source,
  }];
  const emergency = { ...shelter, kind: "emergency" };
  const shelterRow = { ...shelter, kind: "shelter" };
  assert.equal(
    petStatusForShelter(emergency, eqOnly, { disasterType: "earthquake" }).status,
    "allowed",
  );
  assert.equal(
    petStatusForShelter(emergency, eqOnly, { disasterType: "flood" }).status,
    "not-allowed",
  );
  // Unstated type: unknown, not allowed.
  assert.equal(
    petStatusForShelter(emergency, eqOnly, { disasterType: "tsunami" }).status,
    "unknown",
  );
  // Kind scope: emergency-only record does not confirm a shelter row,
  // nor a row whose kind was not stated.
  assert.equal(petStatusForShelter(shelterRow, eqOnly).status, "unknown");
  assert.equal(petStatusForShelter(shelter, eqOnly).status, "unknown");
  // No disaster type in query: stored status, with scope copied out
  // so presenters show it as conditional.
  const unscoped = petStatusForShelter(emergency, eqOnly);
  assert.equal(unscoped.status, "allowed");
  assert.deepEqual(unscoped.disasterTypes, ["earthquake"]);
  assert.deepEqual(unscoped.notAllowedDisasterTypes,
    ["flood", "landslide", "storm-surge", "inland-flood"]);
  assert.equal(unscoped.appliesTo, "emergency");

  // 風水害時のみ (Matsudo-style): earthquake query is unknown.
  const waterOnly = [{
    commonId: "E1", name: "テスト避難所", status: "allowed",
    disasterTypes: ["flood", "inland-flood"], appliesTo: "shelter", source,
  }];
  assert.equal(
    petStatusForShelter(shelterRow, waterOnly, { disasterType: "flood" }).status,
    "allowed",
  );
  assert.equal(
    petStatusForShelter(shelterRow, waterOnly, { disasterType: "earthquake" }).status,
    "unknown",
  );
  // Backwards compatibility: no scope fields = no stated restriction.
  const legacy = [{ commonId: "E1", name: "テスト避難所", status: "allowed", source }];
  assert.equal(
    petStatusForShelter(shelterRow, legacy, { disasterType: "flood" }).status,
    "allowed",
  );
  // Invalid context / malformed scope fail closed.
  assert.equal(
    petStatusForShelter(emergency, eqOnly, { disasterType: "meteor" }).status,
    "unknown",
  );
  assert.equal(
    petStatusForShelter(emergency,
      [{ ...eqOnly[0], disasterTypes: ["meteor"] }]).status,
    "unknown",
  );
});

test("parser validates scope fields and source dates", () => {
  const base = { name: "x", commonId: "E1", status: "allowed", source };
  const badCases = [
    { ...base, disasterTypes: [] },
    { ...base, disasterTypes: ["flood", "flood"] },
    { ...base, disasterTypes: ["meteor"] },
    { ...base, disasterTypes: "flood" },
    { ...base, notAllowedDisasterTypes: ["flood"], disasterTypes: ["flood"] },
    { ...base, status: "not-allowed", notAllowedDisasterTypes: ["flood"] },
    { ...base, appliesTo: "park" },
    { ...base, source: { ...source, retrievedAt: "2026-02-30" } },
    { ...base, source: { ...source, retrievedAt: "2026-12" } },
    { ...base, source: { ...source, updatedAt: "2025-13" } },
    { ...base, source: { ...source, updatedAt: "2025-11-31" } },
    { ...base, source: { ...source, updatedAt: "令和7年11月" } },
  ];
  for (const r of badCases) {
    const res = parsePetStatusOverlay({ version: 1, records: [r] });
    assert.equal(res.ok, false, JSON.stringify(r));
  }
  // Month precision is kept as YYYY-MM, never a fabricated day.
  const okRes = parsePetStatusOverlay({
    version: 1,
    records: [{
      ...base,
      disasterTypes: ["earthquake"],
      notAllowedDisasterTypes: ["flood"],
      appliesTo: "emergency",
      source: { ...source, updatedAt: "2025-11" },
    }],
  });
  assert.equal(okRes.ok, true);
});

test("bundled scope: Himeji/Funabashi earthquake-only rows are not flood-allowed", () => {
  const pet = loadPetStatus();
  assert.equal(pet.ok, true);
  const eqOnly = pet.data.records.filter(
    (r) => r.notAllowedDisasterTypes?.includes("flood"),
  );
  // Himeji 3 facilities （地震○風水害×) + Funabashi 1 （台風豪雨スペースなし）.
  assert.ok(eqOnly.length >= 4, `expected >=4, got ${eqOnly.length}`);
  for (const r of eqOnly) {
    const shelter = {
      commonId: r.commonId, name: r.name, lat: r.lat, lon: r.lon,
      kind: r.appliesTo === "emergency" ? "emergency" : "shelter",
    };
    assert.equal(
      petStatusForShelter(shelter, pet.data.records, { disasterType: "flood" }).status,
      "not-allowed",
      `${r.municipality} ${r.name}`,
    );
    assert.equal(
      petStatusForShelter(shelter, pet.data.records, { disasterType: "earthquake" }).status,
      "allowed",
      `${r.municipality} ${r.name}`,
    );
  }
});

test("pet results are not shared objects a caller can poison", () => {
  const unknown = petStatusForShelter(shelter, []);
  assert.equal(unknown.status, "unknown");
  unknown.status = "allowed";
  // A later unknown lookup must still be unknown, never the
  // unsourced "allowed" written into the earlier result.
  assert.equal(petStatusForShelter(shelter, []).status, "unknown");

  const record = {
    name: shelter.name, commonId: "E1", status: "allowed",
    disasterTypes: ["earthquake"], source: { ...source },
  };
  const hit = petStatusForShelter(shelter, [record]);
  assert.equal(hit.status, "allowed");
  hit.source.url = "https://example.invalid/forged";
  hit.disasterTypes.push("flood");
  assert.equal(record.source.url, source.url);
  assert.deepEqual(record.disasterTypes, ["earthquake"]);
  const again = petStatusForShelter(shelter, [record], {
    disasterType: "flood",
  });
  assert.equal(again.status, "unknown");
});

test("PREFECTURES is frozen, elements included", () => {
  assert.equal(PREFECTURES.length, 47);
  assert.equal(Object.isFrozen(PREFECTURES), true);
  assert.ok(PREFECTURES.every((p) => Object.isFrozen(p)));
  assert.throws(() => PREFECTURES.push({ code: "48", name: "架空県" }));
  assert.throws(() => {
    PREFECTURES[0].name = "改ざん";
  });
  assert.equal(PREFECTURES[0].name, "北海道");
  assert.equal(PREFECTURES[46].code, "47");
});

test("parsePetStatusOverlay copies input instead of aliasing it", () => {
  const input = {
    version: 1,
    records: [{
      name: "テスト避難所",
      commonId: "E1",
      status: "allowed",
      disasterTypes: ["earthquake"],
      notAllowedDisasterTypes: ["flood"],
      source: { ...source },
    }],
  };
  const res = parsePetStatusOverlay(input);
  assert.equal(res.ok, true);
  const [record] = res.data.records;
  assert.notEqual(res.data.records, input.records);
  assert.notEqual(record, input.records[0]);
  assert.notEqual(record.source, input.records[0].source);
  assert.notEqual(record.disasterTypes, input.records[0].disasterTypes);
  assert.notEqual(
    record.notAllowedDisasterTypes,
    input.records[0].notAllowedDisasterTypes,
  );
  // Mutating the input afterwards must not rewrite the result...
  input.records[0].status = "not-allowed";
  input.records[0].source.url = "https://example.invalid/forged";
  input.records[0].disasterTypes.push("flood");
  input.records[0].notAllowedDisasterTypes.push("tsunami");
  assert.equal(record.status, "allowed");
  assert.equal(record.source.url, source.url);
  assert.deepEqual(record.disasterTypes, ["earthquake"]);
  assert.deepEqual(record.notAllowedDisasterTypes, ["flood"]);
  // ...and mutating the result must not rewrite the input.
  record.source.name = "改ざん";
  record.notAllowedDisasterTypes.push("landslide");
  assert.equal(input.records[0].source.name, source.name);
  assert.deepEqual(input.records[0].notAllowedDisasterTypes, ["flood", "tsunami"]);
});

test("petStatusForShelter copies notAllowedDisasterTypes", () => {
  const record = {
    name: shelter.name, commonId: "E1", status: "allowed",
    disasterTypes: ["earthquake"],
    notAllowedDisasterTypes: ["flood"],
    source: { ...source },
  };
  const hit = petStatusForShelter(shelter, [record]);
  assert.equal(hit.status, "allowed");
  assert.notEqual(hit.notAllowedDisasterTypes, record.notAllowedDisasterTypes);
  hit.notAllowedDisasterTypes.push("earthquake");
  assert.deepEqual(record.notAllowedDisasterTypes, ["flood"]);
  // The forged scope must not poison a later earthquake lookup.
  assert.equal(
    petStatusForShelter(shelter, [record], { disasterType: "earthquake" }).status,
    "allowed",
  );
});
