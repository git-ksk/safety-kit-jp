import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREFECTURES } from "@safety-kit-jp/data";
import {
  haversineKm,
  searchShelters,
  shelterDataFreshness,
  shelterDataUpdateCheck,
  shelterSearchResultToGeoJson,
} from "../dist/index.js";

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

const petSource = {
  name: "テスト市公式ページ",
  url: "https://example.invalid/pet",
  retrievedAt: "2026-12-09",
};
const petStatusRecords = [
  { commonId: "E1", name: "近い津波避難場所", status: "allowed", source: petSource },
  { commonId: "S1", name: "中間の指定避難所", status: "not-allowed", source: petSource },
];

test("pet status is explicit on every hit; unknown is not guessed", () => {
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records, petStatusRecords,
  });
  assert.equal(res.ok, true);
  const byName = Object.fromEntries(res.data.hits.map((h) => [h.name, h.pet.status]));
  assert.deepEqual(byName, {
    "近い津波避難場所": "allowed",
    "遠い洪水避難場所": "unknown",
    "中間の指定避難所": "not-allowed",
  });
  assert.deepEqual(res.data.petCoverage, { records: 2, allowed: 1, notAllowed: 1 });
});

test("petAccompanied returns only sourced-allowed; unknown excluded", () => {
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records, petStatusRecords,
    petAccompanied: true,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.hits.map((h) => h.name), ["近い津波避難場所"]);
  assert.equal(res.data.hits[0].pet.source.name, "テスト市公式ページ");
});

test("without overlay records every hit is unknown and pet filter is empty", () => {
  const all = searchShelters({ lat: 35.4657, lon: 139.6223, records });
  assert.ok(all.data.hits.every((h) => h.pet.status === "unknown"));
  const filtered = searchShelters({
    lat: 35.4657, lon: 139.6223, records, petAccompanied: true,
  });
  assert.equal(filtered.data.hits.length, 0);
});

test("bundled seed: Matsudo pet-accompanied shelters are findable offline", () => {
  const res = searchShelters({
    lat: 35.798, lon: 139.932, prefectures: ["千葉県"],
    petAccompanied: true, radiusKm: 5, limit: 10,
  });
  assert.equal(res.ok, true);
  const names = res.data.hits.map((h) => h.name).sort();
  assert.deepEqual(new Set(names), new Set(["小金原体育館", "和名ケ谷スポーツセンター"]));
  for (const h of res.data.hits) {
    assert.equal(h.pet.status, "allowed");
    assert.match(h.pet.source.url, /city\.matsudo\.chiba\.jp/);
    assert.match(h.pet.note, /風水害時/);
  }
});

test("invalid search options fail closed instead of silent empty/unfiltered ok", () => {
  const base = { lat: 35.4657, lon: 139.6223, records };
  const bad = [
    { limit: NaN }, { limit: Infinity }, { limit: 0 }, { limit: -1 },
    { limit: 1.5 }, { limit: "2" },
    { radiusKm: NaN }, { radiusKm: Infinity }, { radiusKm: 0 },
    { radiusKm: -1 }, { radiusKm: "1" },
    { disasterType: "meteor" }, { disasterType: "" },
    { prefectures: [] }, { prefectures: ["神奈川県", "存在しない県"] },
    { prefectures: ["99"] }, { prefectures: "神奈川県" },
    { petAccompanied: "yes" }, { petAccompanied: 1 },
    { lat: "35.4657" }, { records: "nope" },
  ];
  for (const patch of bad) {
    const res = searchShelters({ ...base, ...patch });
    assert.equal(res.ok, false, JSON.stringify(patch));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify(patch));
  }
  // Unknown prefecture is named in the error.
  const named = searchShelters({ ...base, prefectures: ["神奈川県", "存在しない県"] });
  assert.match(named.error.message, /存在しない県/);
});

test("limit above 1000 is clamped, not rejected (documented)", () => {
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records, limit: 5000 });
  assert.equal(res.ok, true);
  assert.equal(res.data.hits.length, records.length);
});

test("prefecture filter applies to injected records; source is honest", () => {
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records, prefectures: ["14"],
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.hits.length, records.length);
  const none = searchShelters({
    lat: 35.4657, lon: 139.6223, records, prefectures: ["東京都"],
  });
  assert.equal(none.ok, true);
  assert.equal(none.data.hits.length, 0);
  // Injected records must not borrow the bundled dataset's attribution
  // or retrieval date; retrievedAt is the search time, never "".
  assert.match(res.source.name, /注入/);
  assert.ok(!Number.isNaN(Date.parse(res.source.retrievedAt)));
});

test("bundled search source carries the manifest retrieval date", () => {
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, prefectures: ["神奈川県"], limit: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.source.retrievedAt, res.data.manifest.retrievedAt);
  assert.ok(res.source.name.length > 0);
});

test("injected records are validated element by element (fail-closed)", () => {
  const base = { lat: 35.4657, lon: 139.6223 };
  const badRecords = [
    [null],
    ["not-a-record"],
    [{ ...records[0], lat: Number.NaN }],
    [{ ...records[0], lon: Infinity }],
    [{ ...records[0], lat: 999 }],
    [{ ...records[0], kind: "castle" }],
    [{ ...records[0], name: "" }],
    [{ ...records[0], name: 42 }],
    [{ ...records[0], disasterTypes: ["meteor"] }],
    [{ ...records[0], disasterTypes: "tsunami" }],
    [{ ...records[0], prefecture: undefined }],
    // One bad element poisons the whole search, even with radiusKm
    // (a NaN distance must never slip past the radius filter as ok).
    [records[0], { ...records[1], lat: Number.NaN }],
  ];
  for (const bad of badRecords) {
    const res = searchShelters({ ...base, records: bad, radiusKm: 5 });
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.error.kind, "invalid-input", JSON.stringify(bad));
    assert.match(res.error.message, /records\[\d+\]/);
  }
});

test("control characters in injected records/sources are invalid-input (Q-09 slice 57)", () => {
  const base = { lat: 35.4657, lon: 139.6223 };
  for (const bad of [
    [{ ...records[0], name: "避難場所\u001b[2K" }],
    [{ ...records[0], address: "横浜市\u0007" }],
    [{ ...records[0], commonId: "E1\u007f" }],
    [{ ...records[0], name: "避難場所\u0085" }],
    [{ ...records[0], name: "避難場所\u200f" }],
    [{
      ...records[2],
      conditions: {
        remarks: { status: "stated", text: "備考\u001b[2K" },
        acceptedPersons: { status: "not-stated" },
        mayorNotes: { status: "not-stated" },
      },
    }],
  ]) {
    const res = searchShelters({ ...base, records: bad });
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.error.kind, "invalid-input");
    assert.ok(!res.error.message.includes("\u001b"), "diagnostic echoes no ESC");
  }
  const good = { name: "x", url: "https://example.invalid", retrievedAt: "2026-12-01" };
  for (const badSource of [
    { ...good, name: "出典\u001b[2K" },
    { ...good, url: "https://example.invalid/\u0007" },
    { ...good, publishedAt: "2026-12-01\u007f" },
    { ...good, publishedAt: ["2026-12-01"] },
  ]) {
    const res = searchShelters({ ...base, records, recordsSource: badSource });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
    const pet = searchShelters({
      ...base, records, petStatusRecords: [], petStatusSource: badSource,
    });
    assert.equal(pet.ok, false);
    assert.equal(pet.error.kind, "invalid-input");
  }
  for (const source of [good, { ...good, publishedAt: "2026-12-01" }]) {
    const res = searchShelters({
      ...base, records, recordsSource: source,
      petStatusRecords: [], petStatusSource: source,
    });
    assert.equal(res.ok, true);
    assert.equal(res.source.publishedAt, source.publishedAt);
    assert.equal(res.data.petSource.publishedAt, source.publishedAt);
  }
  // Tab/newline condition text stays valid, exactly as before.
  const okRes = searchShelters({
    ...base,
    records: [{
      ...records[2],
      conditions: {
        remarks: { status: "stated", text: "備考\t別館\r\n2階" },
        acceptedPersons: { status: "not-stated" },
        mayorNotes: { status: "not-stated" },
      },
    }],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.hits[0].conditions.remarks.text, "備考\t別館\r\n2階");
});

test("injected search carries manifest: null, never the bundled manifest", () => {
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records });
  assert.equal(res.ok, true);
  // No borrowed GSI manifest / retrieval date for injected data:
  // the type is DataManifest | null and the value is null here,
  // while source attribution stays the honest injected-records one.
  assert.equal(res.data.manifest, null);
  assert.match(res.source.name, /注入/);
  assert.ok(!Number.isNaN(Date.parse(res.source.retrievedAt)));
});

test("recordsSource attributes injected records to their real source", () => {
  const recordsSource = {
    name: "テスト県オープンデータ",
    url: "https://example.invalid/shelters",
    retrievedAt: "2026-12-01",
  };
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records, recordsSource });
  assert.equal(res.ok, true);
  assert.deepEqual(res.source, recordsSource);
  assert.equal(res.data.manifest, null);
  assert.equal(res.data.petSource, null);
});

test("petStatusSource is returned as petSource for injected pet records", () => {
  const petStatusSource = {
    name: "テスト市ペット同行一覧",
    url: "https://example.invalid/pets",
    retrievedAt: "2026-11-15",
  };
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records, petStatusRecords: [], petStatusSource,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.petSource, petStatusSource);
  // Without a source, injected pet records do not borrow bundled attribution.
  const bare = searchShelters({
    lat: 35.4657, lon: 139.6223, records, petStatusRecords: [],
  });
  assert.equal(bare.ok, true);
  assert.equal(bare.data.petSource, null);
});

test("injected-source options fail closed on misuse or malformed values", () => {
  const base = { lat: 35.4657, lon: 139.6223, records };
  const good = { name: "x", url: "https://example.invalid", retrievedAt: "2026-12-01" };
  // Source without the records it describes would misattribute bundled data.
  assert.equal(searchShelters({ lat: base.lat, lon: base.lon, recordsSource: good }).ok, false);
  assert.equal(searchShelters({ ...base, petStatusSource: good }).ok, false);
  for (const bad of [
    null, "x", {}, { ...good, name: " " }, { ...good, url: "injected-records" },
    { ...good, url: "ftp://example.invalid" }, { ...good, retrievedAt: "not-a-date" },
    { ...good, retrievedAt: "" },
  ]) {
    const res = searchShelters({ ...base, recordsSource: bad });
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.error.kind, "invalid-input");
    const pet = searchShelters({ ...base, petStatusRecords: [], petStatusSource: bad });
    assert.equal(pet.ok, false, JSON.stringify(bad));
  }
});

test("bundled petSource is honest: http url, no local path, real date", () => {
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, limit: 1 });
  assert.equal(res.ok, true);
  if (res.data.petCoverage.records > 0) {
    assert.match(res.data.petSource.url, /^https:\/\//);
    assert.ok(!res.data.petSource.url.startsWith("/"), "no local absolute path leak");
    assert.ok(!Number.isNaN(Date.parse(res.data.petSource.retrievedAt)));
  } else {
    assert.equal(res.data.petSource, null);
  }
});

test("disasterType x pet: out-of-scope allowed never passes the pet filter", () => {
  // E2 is flood-designated; its pet record is earthquake-only with
  // flood explicitly not-allowed （地震時○・風水害時×）. A flood+pet
  // search must not return it as allowed.
  const scoped = [
    {
      commonId: "E2", name: "遠い洪水避難場所", status: "allowed",
      disasterTypes: ["earthquake"],
      notAllowedDisasterTypes: ["flood", "inland-flood"],
      appliesTo: "emergency", source: petSource,
    },
    {
      // Shelter-scoped record attached to an emergency row (E1):
      // must not confirm the emergency row.
      commonId: "E1", name: "近い津波避難場所", status: "allowed",
      appliesTo: "shelter", source: petSource,
    },
  ];
  const floodPet = searchShelters({
    lat: 35.4657, lon: 139.6223, records,
    disasterType: "flood", petAccompanied: true, petStatusRecords: scoped,
  });
  assert.equal(floodPet.ok, true);
  assert.equal(floodPet.data.hits.length, 0);
  // Without the pet filter the flood hit shows sourced not-allowed.
  const flood = searchShelters({
    lat: 35.4657, lon: 139.6223, records,
    disasterType: "flood", petStatusRecords: scoped,
  });
  assert.equal(flood.data.hits[0].pet.status, "not-allowed");
  assert.deepEqual(flood.data.hits[0].pet.disasterTypes, ["earthquake"]);
  // Earthquake+pet: E2 is not earthquake-designated, E1's record is
  // shelter-scoped, so still nothing.
  const eqPet = searchShelters({
    lat: 35.4657, lon: 139.6223, records,
    disasterType: "earthquake", petAccompanied: true,
    petStatusRecords: scoped,
  });
  assert.equal(eqPet.data.hits.length, 0);
  // Unscoped query: E2 shows conditional allowed with scope fields.
  const all = searchShelters({
    lat: 35.4657, lon: 139.6223, records, petStatusRecords: scoped,
  });
  const e2 = all.data.hits.find((h) => h.commonId === "E2");
  assert.equal(e2.pet.status, "allowed");
  assert.deepEqual(e2.pet.notAllowedDisasterTypes, ["flood", "inland-flood"]);
  const e1 = all.data.hits.find((h) => h.commonId === "E1");
  assert.equal(e1.pet.status, "unknown");
});

test("nationwide bundled search with pet filter stays fast (indexed overlay)", () => {
  // Regression guard: resolving pet status by scanning the whole
  // overlay for every one of ~200k rows took ~6s. The overlay is
  // indexed by commonId/name once per search. Bound is generous for
  // CI; the indexed path runs in well under a second locally.
  const warm = searchShelters({
    lat: 35.4657, lon: 139.6223, petAccompanied: true, limit: 10,
  });
  assert.equal(warm.ok, true);
  const start = performance.now();
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, petAccompanied: true, limit: 10,
  });
  const elapsedMs = performance.now() - start;
  assert.equal(res.ok, true);
  assert.ok(
    elapsedMs < 4000,
    `nationwide pet search took ${elapsedMs.toFixed(0)}ms (overlay index regressed?)`,
  );
  // Every returned hit is a sourced allowed, in scope.
  for (const h of res.data.hits) assert.equal(h.pet.status, "allowed");
});

test("mutating a hit does not rewrite the record designation", () => {
  const local = [{
    kind: "emergency", name: "洪水のみ", address: "横浜市西区9-9",
    lat: 35.466, lon: 139.623, disasterTypes: ["flood"],
    prefecture: "神奈川県", municipality: "横浜市西区", commonId: "E9",
  }];
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records: local });
  assert.equal(res.ok, true);
  res.data.hits[0].disasterTypes.push("tsunami");
  res.data.hits[0].pet.status = "allowed";
  assert.deepEqual(local[0].disasterTypes, ["flood"]);
  const tsunami = searchShelters({
    lat: 35.4657, lon: 139.6223, records: local, disasterType: "tsunami",
  });
  assert.equal(tsunami.ok, true);
  assert.equal(tsunami.data.hits.length, 0);
  const again = searchShelters({ lat: 35.4657, lon: 139.6223, records: local });
  assert.equal(again.data.hits[0].pet.status, "unknown");
});

test("injected sources are copied, not aliased to the caller objects", () => {
  const recordsSource = {
    name: "テスト県オープンデータ",
    url: "https://example.invalid/shelters",
    retrievedAt: "2026-12-01",
  };
  const petStatusSource = {
    name: "テスト市ペット同行一覧",
    url: "https://example.invalid/pets",
    retrievedAt: "2026-11-15",
  };
  const res = searchShelters({
    lat: 35.4657, lon: 139.6223, records,
    recordsSource, petStatusRecords: [], petStatusSource,
  });
  assert.equal(res.ok, true);
  assert.notEqual(res.source, recordsSource);
  assert.notEqual(res.data.petSource, petStatusSource);
  // Mutating the returned attribution must not rewrite the caller's
  // objects, and mutating the caller's must not rewrite the result.
  res.source.name = "改ざん";
  res.data.petSource.name = "改ざん";
  assert.equal(recordsSource.name, "テスト県オープンデータ");
  assert.equal(petStatusSource.name, "テスト市ペット同行一覧");
  recordsSource.url = "https://example.invalid/changed";
  petStatusSource.url = "https://example.invalid/changed";
  assert.equal(res.source.url, "https://example.invalid/shelters");
  assert.equal(res.data.petSource.url, "https://example.invalid/pets");
});

test("searchShelters rejects non-array petStatusRecords and invalid dataDir", () => {
  const base = { lat: 35.4657, lon: 139.6223, records };
  for (const petStatusRecords of [{}, "records", 42, null]) {
    const res = searchShelters({ ...base, petStatusRecords });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
    assert.match(res.error.message, /petStatusRecords must be an array/);
  }
  for (const dataDir of ["", 42, null, {}]) {
    const res = searchShelters({ ...base, dataDir });
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
    assert.match(res.error.message, /dataDir must be a non-empty string/);
  }
});

test("nationwide cache never relabels old shelters after a dataset replacement", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "skj-generation-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const oldDate = "2026-12-01T00:00:00Z";
  const newDate = "2026-12-10T00:00:00Z";
  function replace(file, value) {
    writeFileSync(join(dataDir, file + ".new"), JSON.stringify(value));
    renameSync(join(dataDir, file + ".new"), join(dataDir, file));
  }
  function writeManifest(retrievedAt) {
    replace("manifest.json", {
      source: { name: "テストデータ", publicPageUrl: "https://example.invalid/gsi" },
      retrievedAt,
      prefectureCounts: Object.fromEntries(PREFECTURES.map(({name}) => [name, 1])),
    });
  }
  function writePrefectures(retrievedAt, marker) {
    for (const { code, name } of PREFECTURES) {
      replace(code + ".json", {
        prefecture: name, code, retrievedAt,
        rows: [[0, marker + code, "", code === "14" ? 35.46 : 40, 139.62, 0, name, code]],
      });
    }
  }
  const opts = { lat: 35.46, lon: 139.62, limit: 1, dataDir };
  writePrefectures(oldDate, "old-");
  writeManifest(oldDate);
  const before = searchShelters(opts);
  assert.equal(before.ok, true);
  assert.equal(before.data.hits[0].name, "old-14");
  assert.equal(before.source.retrievedAt, oldDate);
  writeManifest(newDate); // emulate a refresh observed between files
  const mixed = searchShelters(opts);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error.kind, "parse");
  assert.match(mixed.error.message, /generation/);
  writePrefectures(newDate, "new-");
  assert.equal(searchShelters({ ...opts, prefectures: ["14"] }).data.hits[0].name, "new-14");
  const after = searchShelters(opts);
  assert.equal(after.ok, true);
  assert.equal(after.data.hits[0].name, "new-14");
  assert.equal(after.data.manifest.retrievedAt, newDate);
  assert.equal(after.source.retrievedAt, newDate);
});

test("hits always carry designation conditions; absence is not-collected", () => {
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records });
  assert.equal(res.ok, true);
  const emergency = res.data.hits.find((h) => h.commonId === "E1");
  assert.deepEqual(emergency.conditions, {
    remarks: { status: "not-collected" },
    acceptedPersons: { status: "not-applicable" },
    mayorNotes: { status: "not-applicable" },
  });
  const shelter = res.data.hits.find((h) => h.commonId === "S1");
  assert.deepEqual(shelter.conditions, {
    remarks: { status: "not-collected" },
    acceptedPersons: { status: "not-collected" },
    mayorNotes: { status: "not-collected" },
  });
});

test("stated conditions pass through verbatim and are not aliased", () => {
  const conditions = {
    remarks: { status: "stated", text: "洪水時は2階以上" },
    acceptedPersons: { status: "not-applicable" },
    mayorNotes: { status: "not-applicable" },
  };
  const injected = [{ ...records[0], conditions }];
  const res = searchShelters({ lat: 35.4657, lon: 139.6223, records: injected });
  assert.equal(res.ok, true);
  assert.deepEqual(res.data.hits[0].conditions, conditions);
  res.data.hits[0].conditions.remarks.text = "改変";
  assert.equal(conditions.remarks.text, "洪水時は2階以上");
});

test("malformed injected conditions are invalid-input, never 記載なし", () => {
  const badConditions = [
    { remarks: { status: "stated", text: "  " }, acceptedPersons: { status: "not-applicable" }, mayorNotes: { status: "not-applicable" } },
    { remarks: { status: "not-stated", text: "x" }, acceptedPersons: { status: "not-applicable" }, mayorNotes: { status: "not-applicable" } },
    { remarks: { status: "unknown" }, acceptedPersons: { status: "not-applicable" }, mayorNotes: { status: "not-applicable" } },
    // Emergency designation cannot claim shelter-only fields.
    { remarks: { status: "not-stated" }, acceptedPersons: { status: "stated", text: "要配慮者" }, mayorNotes: { status: "not-applicable" } },
    "備考テキスト",
  ];
  for (const conditions of badConditions) {
    const res = searchShelters({
      lat: 35.4657, lon: 139.6223,
      records: [{ ...records[0], conditions }],
    });
    assert.equal(res.ok, false, JSON.stringify(conditions));
    assert.equal(res.error.kind, "invalid-input");
    assert.match(res.error.message, /conditions/);
  }
  // Shelter designation hiding behind not-applicable is rejected too.
  const shelterRes = searchShelters({
    lat: 35.4657, lon: 139.6223,
    records: [{
      ...records[2],
      conditions: {
        remarks: { status: "not-stated" },
        acceptedPersons: { status: "not-applicable" },
        mayorNotes: { status: "not-stated" },
      },
    }],
  });
  assert.equal(shelterRes.ok, false);
  assert.equal(shelterRes.error.kind, "invalid-input");
});

test("shelterDataUpdateCheck keeps unknown explicit, apart from freshness (Q-04 slice 6)", () => {
  const now = new Date("2026-12-21T00:00:00.000Z");
  const succeeded = {
    status: "succeeded", attemptedAt: "2026-12-14T22:00:00.000Z",
    checkedAt: "2026-12-15T01:00:02.000Z", changed: true,
  };
  assert.deepEqual(
    shelterDataUpdateCheck(
      { retrievedAt: "2026-12-15T00:30:00.000Z", updateCheck: succeeded }, now,
    ),
    succeeded,
  );
  // Missing/malformed records and injected data (no manifest) are
  // unknown, never succeeded or never-run.
  for (const manifest of [
    null, undefined,
    { retrievedAt: "2026-12-15T00:30:00.000Z" },
    { retrievedAt: "2026-12-15T00:30:00.000Z", updateCheck: { ...succeeded, checkedAt: "2026-12-14T21:00:00.000Z" } },
    { retrievedAt: "2026-12-15T00:30:00.000Z", updateCheck: { status: "unknown" } },
  ]) {
    assert.deepEqual(shelterDataUpdateCheck(manifest, now), { status: "unknown" });
  }
  assert.deepEqual(
    shelterDataUpdateCheck(
      { retrievedAt: "2026-12-15T00:30:00.000Z", updateCheck: { status: "never-run" } }, now,
    ),
    { status: "never-run" },
  );
});

test("shelterDataFreshness keeps stale explicit and unknown never fresh (Q-05 slice 23)", () => {
  const now = new Date("2026-12-21T00:00:00.000Z");
  assert.deepEqual(
    shelterDataFreshness({ retrievedAt: "2026-10-01T00:00:00.000Z" }, now),
    {
      freshness: "known",
      retrievedAt: "2026-10-01T00:00:00.000Z",
      ageDays: 81,
      stale: true,
      staleAfterDays: 30,
    },
  );
  // Fresh contrast: same shape, no stale flag.
  assert.deepEqual(
    shelterDataFreshness({ retrievedAt: "2026-12-20T00:00:00.000Z" }, now),
    {
      freshness: "known",
      retrievedAt: "2026-12-20T00:00:00.000Z",
      ageDays: 1,
      stale: false,
      staleAfterDays: 30,
    },
  );
  // Existing policy counts whole days: 30 days and 23 hours is not stale.
  for (const [retrievedAt, ageDays, stale] of [
    ["2026-11-20T10:00:00+09:00", 30, false],
    ["2026-11-20T00:00:00.000Z", 31, true],
  ]) {
    assert.deepEqual(shelterDataFreshness({ retrievedAt }, now), {
      freshness: "known", retrievedAt, ageDays, stale, staleAfterDays: 30,
    });
  }
  // Injected records / corrupt dates: unknown with stale null,
  // never age 0 or stale false.
  for (const [manifest, reason, retrievedAt] of [
    [null, "no-manifest", null],
    [{ retrievedAt: "not-a-date" }, "invalid-retrieved-at", "not-a-date"],
    [{ retrievedAt: "2026-02-30T00:00:00.000Z" }, "invalid-retrieved-at", "2026-02-30T00:00:00.000Z"],
    [{ retrievedAt: "2027-01-01T00:00:00.000Z" }, "future-retrieved-at", "2027-01-01T00:00:00.000Z"],
  ]) {
    const f = shelterDataFreshness(manifest, now);
    assert.equal(f.freshness, "unknown");
    assert.equal(f.freshnessUnknownReason, reason);
    assert.equal(f.retrievedAt, retrievedAt);
    assert.equal(f.ageDays, null);
    assert.equal(f.stale, null);
  }
});


test("GeoJSON: [lon,lat], per-designation features, no pet/distance/origin", () => {
  const manifest = {
    source: {
      name: "国土地理院 指定緊急避難場所・指定避難所データ",
      publicPageUrl: "https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html",
      emergencyCsvUrl: "https://example.invalid/e.csv",
      shelterCsvUrl: "https://example.invalid/s.csv",
      attribution: "出典：国土地理院データをもとに safety-kit-jp が加工して作成",
      licenseNote: "出典と加工明記が必要",
    },
    retrievedAt: "2026-12-14T22:07:29.244Z",
    counts: { emergency: 1, shelter: 1, skippedEmergency: 0, skippedShelter: 0 },
    prefectureCounts: {},
  };
  const hit = (kind, remarks) => ({
    kind, name: "同施設", address: "横浜市西区1-1", lat: 35.466, lon: 139.623,
    disasterTypes: kind === "emergency" ? ["tsunami"] : [],
    prefecture: "神奈川県", municipality: "横浜市西区", commonId: "SAME",
    distanceKm: 0.123,
    conditions: {
      remarks: { status: "stated", text: remarks },
      acceptedPersons: kind === "shelter" ? { status: "not-stated" } : { status: "not-applicable" },
      mayorNotes: kind === "shelter" ? { status: "not-collected" } : { status: "not-applicable" },
    },
    pet: { status: "allowed", note: "PET-SECRET" },
  });
  const result = {
    ok: true,
    data: {
      hits: [hit("emergency", "2階以上"), hit("shelter", "別館")],
      manifest, petCoverage: { records: 1, allowed: 1, notAllowed: 0 }, petSource: null,
    },
    source: { name: manifest.source.name, url: manifest.source.publicPageUrl, retrievedAt: manifest.retrievedAt },
    disclaimer: "免責文",
  };
  const geo = shelterSearchResultToGeoJson(result, new Date("2026-12-28T00:00:00Z"));
  assert.equal(geo.ok, true);
  assert.equal(geo.data.type, "FeatureCollection");
  assert.equal(geo.data.features.length, 2);
  assert.deepEqual(geo.data.features[0].geometry.coordinates, [139.623, 35.466]);
  assert.equal(geo.data.features[0].properties.conditions.remarks.text, "2階以上");
  assert.equal(geo.data.features[1].properties.conditions.remarks.text, "別館");
  assert.equal(geo.data.features[1].properties.conditions.acceptedPersons.status, "not-stated");
  assert.equal(geo.data.features[0].properties.source.attribution, manifest.source.attribution);
  assert.equal(geo.data.features[0].properties.disclaimer, "免責文");
  const json = JSON.stringify(geo.data);
  assert.ok(!json.includes("PET-SECRET") && !json.includes("distanceKm") && !json.includes('"pet"'));
  // Empty result keeps metadata; error Result passes through unchanged.
  const empty = shelterSearchResultToGeoJson(
    { ...result, data: { ...result.data, hits: [] } }, new Date("2026-12-28T00:00:00Z"));
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.data.features, []);
  assert.ok(empty.data.safetyKitJp.notes.length > 0);
  const failure = { ok: false, error: { kind: "io", message: "x" }, disclaimer: "免責文" };
  assert.equal(shelterSearchResultToGeoJson(failure), failure);
  // Injected (manifest-less), source-mismatched and bad-coordinate
  // results fail closed instead of being guessed or repaired.
  assert.equal(shelterSearchResultToGeoJson(
    { ...result, data: { ...result.data, manifest: null } }).ok, false);
  assert.equal(shelterSearchResultToGeoJson(
    { ...result, source: { ...result.source, url: "https://example.invalid/" } }).ok, false);
  const bad = structuredClone(result);
  bad.data.hits[0].lat = 139.623; // swapped lat/lon must not be repaired
  assert.equal(shelterSearchResultToGeoJson(bad).ok, false);
});
