import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOWNLOAD_TIMEOUT_MS,
  MAX_CSV_BYTES,
  EXPECTED_CSV_HEADERS,
  convertCsv,
  downloadCsv,
  downloadCsvBytes,
  parseUpdateDataArgs,
  readBoundedText,
  saveSourceCsvs,
  isDataUnchanged,
  manifestsEqualIgnoringRetrievedAt,
  withUpdateCheckRecord,
  parseCsv,
  validateSanity,
} from "../scripts/update-data.mjs";

const manifest = (overrides = {}) => ({
  source: { name: "GSI" },
  retrievedAt: "2026-12-08T00:00:00.000Z",
  counts: { emergency: 10, shelter: 5 },
  ...overrides,
});

test("manifests differing only by retrievedAt are equal", () => {
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(
      manifest(),
      manifest({ retrievedAt: "2026-12-15T00:00:00.000Z" }),
    ),
    true,
  );
});

const checkRecord = (overrides = {}) => ({
  status: "succeeded",
  attemptedAt: "2026-12-15T03:00:00.000Z",
  checkedAt: "2026-12-15T03:01:00.000Z",
  changed: true,
  ...overrides,
});

test("manifests differing only by updateCheck are equal (Q-04 slice 3)", () => {
  // Once a written generation carries a check record, a later no-diff
  // check must still read as unchanged, not as a data change.
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(
      manifest({ updateCheck: checkRecord() }),
      manifest({
        retrievedAt: "2026-12-22T00:00:00.000Z",
        updateCheck: checkRecord({
          attemptedAt: "2026-12-22T03:00:00.000Z",
          checkedAt: "2026-12-22T03:01:00.000Z",
          changed: false,
        }),
      }),
    ),
    true,
  );
  // Legacy manifest without a record vs one with: same data.
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(manifest(), manifest({ updateCheck: checkRecord() })),
    true,
  );
  // A real data difference still wins over the volatile fields.
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(
      manifest({ updateCheck: checkRecord() }),
      manifest({ counts: { emergency: 11, shelter: 5 }, updateCheck: checkRecord() }),
    ),
    false,
  );
});

test("withUpdateCheckRecord writes a reader-valid success record (Q-04 slice 3)", () => {
  const before = manifest();
  const after = withUpdateCheckRecord(before, {
    attemptedAt: "2026-12-15T03:00:00.000Z",
    checkedAt: "2026-12-15T03:01:00.000Z",
    changed: true,
  });
  assert.deepEqual(after.updateCheck, checkRecord());
  assert.equal(after.retrievedAt, before.retrievedAt);
  assert.equal("updateCheck" in before, false);
  // Records the reader would fail closed to unknown are refused here.
  assert.throws(() => withUpdateCheckRecord(before, {
    attemptedAt: "2026-12-15T03:01:00.000Z",
    checkedAt: "2026-12-15T03:00:00.000Z",
    changed: true,
  }), /precedes/);
  assert.throws(() => withUpdateCheckRecord(before, {
    attemptedAt: "2026-12-15T03:00:00Z",
    checkedAt: "2026-12-15T03:01:00.000Z",
    changed: true,
  }), /canonical/);
  assert.throws(() => withUpdateCheckRecord(before, {
    attemptedAt: "2026-12-15T03:00:00.000Z",
    checkedAt: "2026-12-15T03:01:00.000Z",
    changed: "yes",
  }), /boolean/);
});

test("manifests with different counts are not equal", () => {
  assert.equal(
    manifestsEqualIgnoringRetrievedAt(
      manifest(),
      manifest({ counts: { emergency: 11, shelter: 5 } }),
    ),
    false,
  );
  assert.equal(manifestsEqualIgnoringRetrievedAt(null, manifest()), false);
});

const file = (code, retrievedAt, rows = []) =>
  JSON.stringify({ code, retrievedAt, rows });
const nextDate = "2026-12-15T00:00:00.000Z";
const bundle = {
  existingManifest: manifest(),
  nextManifest: manifest({ retrievedAt: nextDate }),
  existingFiles: ["01", "02"].map(code => file(code, manifest().retrievedAt)),
  nextFiles: ["01", "02"].map(code => file(code, nextDate)),
};

test("unchanged rows do not refresh the date of a consistent generation", () => {
  assert.equal(isDataUnchanged(bundle), true);
  const equivalent = file("01", "2026-12-08T09:00:00+09:00");
  const legacy = file("01", undefined);
  for (const old of [equivalent, legacy]) {
    assert.equal(isDataUnchanged({ ...bundle, existingFiles: [old, bundle.existingFiles[1]] }), true);
  }
  assert.equal(isDataUnchanged({ ...bundle, nextFiles: [file("01", nextDate, [1]), bundle.nextFiles[1]] }), false);
  assert.equal(isDataUnchanged({ ...bundle, existingFiles: bundle.existingFiles.slice(0, 1) }), false);
  assert.equal(isDataUnchanged({ ...bundle, existingManifest: null }), false);
});

test("a newer check record alone does not refresh an unchanged bundle (Q-04 slice 3)", () => {
  assert.equal(isDataUnchanged({
    ...bundle,
    existingManifest: manifest({ updateCheck: checkRecord() }),
    nextManifest: manifest({
      retrievedAt: nextDate,
      updateCheck: checkRecord({
        attemptedAt: "2026-12-22T03:00:00.000Z",
        checkedAt: "2026-12-22T03:01:00.000Z",
        changed: false,
      }),
    }),
  }), true);
});

test("same-row generation drift requires repair rather than a no-op", () => {
  for (const wrong of [nextDate, "invalid", null]) {
    const existingFiles = [bundle.existingFiles[0], file("02", wrong)];
    assert.equal(isDataUnchanged({ ...bundle, existingFiles }), false, String(wrong));
  }
  assert.equal(isDataUnchanged({ ...bundle, existingManifest: manifest({ retrievedAt: "invalid" }) }), false);
  assert.equal(isDataUnchanged({
    ...bundle,
    nextFiles: [file("01", manifest().retrievedAt), bundle.nextFiles[1]],
  }), false);
});

test("duplicate JSON keys in a bundle file are not unchanged (Q-09 slice 48)", () => {
  // Last-wins parsing would read the second retrievedAt, match the
  // manifest generation and report the bundle unchanged, concealing
  // the first (stale) value. Strict parsing must force a rewrite.
  const dup = '{"code":"01","retrievedAt":"2020-01-01T00:00:00.000Z",'
    + '"retrievedAt":"' + manifest().retrievedAt + '","rows":[]}';
  assert.equal(
    isDataUnchanged({ ...bundle, existingFiles: [dup, bundle.existingFiles[1]] }),
    false,
  );
  // Sibling objects may still reuse a key, and escaped keys decode
  // before comparison: "retrieved\\u0041t" is retrievedAt.
  const siblings = '{"code":"01","retrievedAt":"' + manifest().retrievedAt
    + '","rows":[],"meta":{"code":"01","rows":[]}}';
  const nextSiblings = '{"code":"01","retrievedAt":"' + nextDate
    + '","rows":[],"meta":{"code":"01","rows":[]}}';
  assert.equal(isDataUnchanged({
    ...bundle,
    existingFiles: [siblings, bundle.existingFiles[1]],
    nextFiles: [nextSiblings, bundle.nextFiles[1]],
  }), true);
  const escapedDup = '{"code":"01","retrievedAt":"' + manifest().retrievedAt
    + '","retrieved\\u0041t":"' + manifest().retrievedAt + '","rows":[]}';
  assert.equal(
    isDataUnchanged({ ...bundle, existingFiles: [escapedDup, bundle.existingFiles[1]] }),
    false,
  );
});

test("parseCsv handles quoted fields with commas", () => {
  assert.deepEqual(parseCsv('a,"b,c"\r\nd,e\n'), [
    ["a", "b,c"],
    ["d", "e"],
  ]);
});

test("parseCsv preserves quoted newlines and escaped quotes before EOF", () => {
  assert.deepEqual(parseCsv('id,name\r\n1,"体育館, \r\n第2 ""避難所"""'), [
    ["id", "name"],
    ["1", '体育館, \r\n第2 "避難所"'],
  ]);
  assert.deepEqual(parseCsv('id,""'), [["id", ""]]);
});

test("parseCsv rejects input truncated inside a quoted field", () => {
  for (const csv of ['id,name\n1,"', 'id,name\n1,"避難所', 'id,name\n1,"避難所\r\n別館', 'id,"escaped""']) {
    assert.throws(() => parseCsv(csv), /CSV ended inside a quoted field/);
  }
});

test("parseCsv rejects control characters but keeps tab and quoted newlines (Q-09 slice 53)", () => {
  for (const csv of [
    "id,name\n1,体育館\u001b[2K\n",
    'id,name\n1,"体育館\u0000"\n',
    "id,name\n1,体育館\u007f\n",
  ]) {
    assert.throws(() => parseCsv(csv), /control character/);
  }
  assert.deepEqual(parseCsv('id,name\n1,"体育館\t別館\r\n2階"\n'), [
    ["id", "name"],
    ["1", "体育館\t別館\r\n2階"],
  ]);
});

test("downloadCsv bounds the download with a timeout signal", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, text: async () => "a,b\n" };
  };
  assert.equal(await downloadCsv("https://example.invalid/x.csv", fetchImpl), "a,b\n");
  assert.ok(seen.init.signal instanceof AbortSignal);
  assert.equal(seen.init.signal.aborted, false);
  assert.ok(DOWNLOAD_TIMEOUT_MS > 0);
});

test("downloadCsv fails closed on HTTP errors", async () => {
  const fetchImpl = async () => ({ ok: false, status: 503, text: async () => "" });
  await assert.rejects(
    downloadCsv("https://example.invalid/x.csv", fetchImpl),
    /HTTP 503/,
  );
});

test("downloadCsv rejects a declared content-length over the cap", async () => {
  const fetchImpl = async () =>
    new Response("a,b\n", {
      headers: { "content-length": String(MAX_CSV_BYTES + 1) },
    });
  await assert.rejects(
    downloadCsv("https://example.invalid/x.csv", fetchImpl),
    /exceeded/,
  );
});

test("readBoundedText rejects a streamed body over the cap", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(64)));
      controller.enqueue(new TextEncoder().encode("y".repeat(64)));
      controller.close();
    },
  });
  await assert.rejects(
    readBoundedText(new Response(stream), 100),
    /exceeded 100 bytes/,
  );
  assert.equal(await readBoundedText(new Response("a,b\n"), 100), "a,b\n");
});

// --- sanity checks (fail-closed beyond empty/>50% drop) ---
// Fixtures use the official per-kind national CSV headers (GSI
// download page, checked 2026-12-14): emergency rows carry the
// disaster columns and 備考 only; shelter rows carry
// その他市町村長が必要と認める事項 / 受入対象者 / 備考 instead.
const PREFS = [
  "北海道","青森県","岩手県","宮城県","秋田県","山形県","福島県","茨城県","栃木県","群馬県",
  "埼玉県","千葉県","東京都","神奈川県","新潟県","富山県","石川県","福井県","山梨県","長野県",
  "岐阜県","静岡県","愛知県","三重県","滋賀県","京都府","大阪府","兵庫県","奈良県","和歌山県",
  "鳥取県","島根県","岡山県","広島県","山口県","徳島県","香川県","愛媛県","高知県","福岡県",
  "佐賀県","長崎県","熊本県","大分県","宮崎県","鹿児島県","沖縄県",
];
const csvFor = (kindName = "emergency", mutate = () => {}) => {
  const header = EXPECTED_CSV_HEADERS[kindName];
  const rows = PREFS.map((pref, i) => {
    const cells = Object.fromEntries(header.map((name) => [name, ""]));
    Object.assign(cells, {
      "NO": String(i + 1),
      "共通ID": `id${i}`,
      "都道府県名及び市町村名": `${pref}市`,
      "施設・場所名": `施設${i}`,
      "住所": "住所",
      "緯度": "35.0",
      "経度": "139.0",
    });
    if (kindName === "emergency") {
      for (const name of header.slice(5, 13)) cells[name] = "1";
    }
    mutate(cells, pref, i);
    return header.map((name) => cells[name]).join(",");
  });
  return [header.join(","), ...rows].join("\n");
};
const sanityInput = (emergencyCsv, shelterCsv = csvFor("shelter"), existingManifest = null) => {
  const emergency = convertCsv(emergencyCsv, 0, true);
  const shelter = convertCsv(shelterCsv, 1, false);
  const prefectureCounts = {};
  for (const pref of PREFS) {
    prefectureCounts[pref] =
      (emergency.byPref.get(pref)?.length ?? 0) +
      (shelter.byPref.get(pref)?.length ?? 0);
  }
  return { emergency, shelter, prefectureCounts, existingManifest };
};

test("validateSanity passes plausible data and reports deltas/skipped/mask", () => {
  const existing = {
    counts: { emergency: 47, shelter: 47 },
    prefectureCounts: Object.fromEntries(PREFS.map((p) => [p, 2])),
  };
  const summary = validateSanity(sanityInput(csvFor(), csvFor("shelter"), existing));
  assert.equal(summary.counts.emergency, 47);
  assert.match(summary.lines.join("\n"), /skippedEmergency=0/);
  assert.match(summary.lines.join("\n"), /disasterMask zero=0/);
  assert.match(summary.lines.join("\n"), /per-prefecture counts unchanged/);
});

test("validateSanity refuses a vanished/shrunken prefecture", () => {
  const noTokyo = (cells, pref) => { if (pref === "東京都") cells["都道府県名及び市町村名"] = "不明市"; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor("emergency", noTokyo), csvFor("shelter", noTokyo))),
    /東京都 has 0 rows/,
  );
  const existing = {
    counts: { emergency: 47, shelter: 47 },
    prefectureCounts: Object.fromEntries(
      PREFS.map((p) => [p, p === "東京都" ? 200 : 2]),
    ),
  };
  assert.throws(
    () => validateSanity(sanityInput(csvFor(), csvFor("shelter"), existing)),
    /東京都 dropped from 200 to 2/,
  );
});

test("validateSanity refuses skipped/coordinate/mask format shifts", () => {
  const swapped = (cells) => { cells["緯度"] = "139.0"; cells["経度"] = "35.0"; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor("emergency", swapped))),
    /skipped rows surged|dataset is empty/,
  );
  const circled = (cells) => {
    for (const name of EXPECTED_CSV_HEADERS.emergency.slice(5, 13)) cells[name] = "○";
  };
  assert.throws(
    () => validateSanity(sanityInput(csvFor("emergency", circled))),
    /other than "1"\/"0"\/blank|disasterMask=0 surged|0 designated sites/,
  );
  const noVolcano = (cells) => { cells["火山現象"] = ""; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor("emergency", noVolcano))),
    /火山現象 has 0 designated sites/,
  );
});

test("downloadCsv refuses redirects and never fetches the 302 target", async () => {
  const fetched = [];
  const fetchImpl = async (url, init) => {
    fetched.push(String(url));
    if (init?.redirect === "error") {
      throw new TypeError("fetch failed: redirect mode is set to error");
    }
    fetched.push("https://example.invalid/forged.csv");
    return new Response("forged", { status: 200 });
  };
  await assert.rejects(
    downloadCsv("https://example.invalid/x.csv", fetchImpl),
    /redirect/,
  );
  assert.deepEqual(fetched, ["https://example.invalid/x.csv"]);
});

test("readBoundedText boundary: exactly at cap passes, cap+1 fails", async () => {
  assert.equal(
    await readBoundedText(new Response("x".repeat(100)), 100),
    "x".repeat(100),
  );
  await assert.rejects(
    readBoundedText(new Response("x".repeat(101)), 100),
    /exceeded 100 bytes/,
  );
  await assert.rejects(
    readBoundedText(
      new Response("x", { headers: { "content-length": "101" } }),
      100,
    ),
    /exceeded 100 bytes/,
  );
});

// --- A2: kind-specific headers and v2 condition columns ---
const oneRow = (kindName, fields) => {
  const header = EXPECTED_CSV_HEADERS[kindName];
  const cells = Object.fromEntries(header.map((name) => [name, ""]));
  Object.assign(cells, {
    "NO": "1",
    "共通ID": "id-1",
    "都道府県名及び市町村名": "北海道室蘭市",
    "施設・場所名": "室蘭市防災センター",
    "住所": "住所",
    "緯度": "42.3",
    "経度": "141.0",
  }, fields);
  if (kindName === "emergency") cells["津波"] = "1";
  // Quote every field so commas/quotes in condition text round-trip.
  const quote = (v) => `"${String(v).replaceAll('"', '""')}"`;
  return [header.join(","), header.map((name) => quote(cells[name])).join(",")].join("\n");
};

test("update CLI refuses an ambiguous existing manifest without writing the bundle", (t) => {
  // Node canonicalizes the main module URL; match that path for the CLI guard.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "safety-kit-updater-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "scripts", "update-data.mjs");
  const dataDir = join(dir, "data");
  const preload = join(dir, "offline-fetch.mjs");
  mkdirSync(join(dir, "scripts"));
  mkdirSync(dataDir);
  copyFileSync(new URL("../scripts/update-data.mjs", import.meta.url), script);
  const csvByName = {
    "mergeFromCity_2.csv": oneRow("emergency", {}),
    "mergeFromCity_1.csv": oneRow("shelter", {}),
  };
  writeFileSync(preload, [
    "const csv = new Map(Object.entries(" + JSON.stringify(csvByName) + "));",
    "globalThis.fetch = async (url) => {",
    "  const body = csv.get(new URL(url).pathname.split('/').at(-1));",
    "  if (!body) throw new Error('Unexpected URL in offline updater test');",
    "  return new Response(body);",
    "};",
  ].join("\n"));
  const bundle = {
    "manifest.json": '{"retrievedAt":"2026-12-08T00:00:00.000Z","retrievedAt":"2026-12-15T00:00:00.000Z"}',
    "01.json": file("01", manifest().retrievedAt),
  };
  for (const [name, content] of Object.entries(bundle)) writeFileSync(join(dataDir, name), content);

  const result = spawnSync(process.execPath, ["--import", preload, script], {
    cwd: dir, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /update-data failed: duplicate JSON object key/);
  assert.deepEqual(readdirSync(dataDir).sort(), Object.keys(bundle).sort());
  for (const [name, content] of Object.entries(bundle)) {
    assert.equal(readFileSync(join(dataDir, name), "utf8"), content);
  }
});

test("convertCsv emits v2 rows with verbatim conditions (emergency nulls)", () => {
  const emergency = convertCsv(
    oneRow("emergency", { "備考": "津波時は3階以上, 屋上へ" }), 0, true,
  );
  const row = emergency.byPref.get("北海道")[0];
  assert.equal(row.length, 11);
  assert.deepEqual(row.slice(0, 8), [0, "室蘭市防災センター", "住所", 42.3, 141, 16, "室蘭市", "id-1"]);
  assert.deepEqual(row.slice(8), ["津波時は3階以上, 屋上へ", null, null]);
  assert.deepEqual(emergency.conditionCounts, {
    remarks: 1, acceptedPersons: null, mayorNotes: null,
  });

  // CSV order is その他… before 受入対象者; the v2 row order is
  // remarks / acceptedPersons / mayorNotes. Blank stays "" (記載なし),
  // whitespace-only text is preserved verbatim but not counted stated.
  const shelter = convertCsv(
    oneRow("shelter", {
      "備考": " ",
      "受入対象者": "要配慮者",
      "その他市町村長が必要と認める事項": "",
    }), 1, false,
  );
  const shelterRow = shelter.byPref.get("北海道")[0];
  assert.deepEqual(shelterRow.slice(8), [" ", "要配慮者", ""]);
  assert.deepEqual(shelter.conditionCounts, {
    remarks: 0, acceptedPersons: 1, mayorNotes: 0,
  });
});

test("GSI-format CSV conversion still preserves previously accepted condition text verbatim", () => {
  const remarks = "備考 \u1820\u180b\u2028別館\u20292階 a\u034f\u0301";
  const converted = convertCsv(oneRow("emergency", { "備考": remarks }), 0, true);
  assert.deepEqual(converted.byPref.get("北海道")[0].slice(8), [remarks, null, null]);
  assert.equal(converted.conditionCounts.remarks, 1);
});

test("convertCsv reads by header name even if columns are reordered", () => {
  const header = [...EXPECTED_CSV_HEADERS.shelter].reverse();
  const cells = Object.fromEntries(header.map((name) => [name, ""]));
  Object.assign(cells, {
    "共通ID": "id-2", "都道府県名及び市町村名": "北海道旭川市",
    "施設・場所名": "旭川市立北光小学校保健室", "住所": "住所",
    "緯度": "43.7", "経度": "142.3", "受入対象者": "要配慮者",
  });
  const csv = [header.join(","), header.map((name) => cells[name]).join(",")].join("\n");
  const row = convertCsv(csv, 1, false).byPref.get("北海道")[0];
  assert.deepEqual(row.slice(8), ["", "要配慮者", ""]);
});

test("convertCsv fails closed on missing/duplicated/unexpected columns", () => {
  const drop = (kindName, name) => {
    const header = EXPECTED_CSV_HEADERS[kindName].filter((n) => n !== name);
    return [header.join(","), header.map(() => "").join(",")].join("\n");
  };
  assert.throws(
    () => convertCsv(drop("emergency", "備考"), 0, true),
    /missing required column.*備考/,
  );
  assert.throws(
    () => convertCsv(drop("shelter", "受入対象者"), 1, false),
    /missing required column.*受入対象者/,
  );
  // The shelter schema fed as emergency (and vice versa) is a kind
  // mix-up, not data to convert with zero masks / dropped conditions.
  assert.throws(() => convertCsv(csvFor("shelter"), 0, true), /missing required column/);
  assert.throws(() => convertCsv(csvFor("emergency"), 1, false), /missing required column|unexpected column/);
  const dupHeader = [...EXPECTED_CSV_HEADERS.shelter, "備考"];
  assert.throws(
    () => convertCsv([dupHeader.join(","), dupHeader.map(() => "").join(",")].join("\n"), 1, false),
    /duplicates column: 備考/,
  );
  const extraHeader = [...EXPECTED_CSV_HEADERS.shelter, "新しい項目"];
  assert.throws(
    () => convertCsv([extraHeader.join(","), extraHeader.map(() => "").join(",")].join("\n"), 1, false),
    /unexpected column.*新しい項目/,
  );
  assert.throws(() => convertCsv("", 0, true), /no header row/);
  assert.throws(() => convertCsv(csvFor(), 2, false), /unknown shelter kind/);
  assert.throws(() => convertCsv(csvFor("shelter"), 1, true), /does not match kind/);
});

test("convertCsv fails closed on short or long records", () => {
  const header = EXPECTED_CSV_HEADERS.emergency;
  const cells = header.map(() => "");
  assert.throws(
    () => convertCsv([header.join(","), cells.slice(0, -1).join(",")].join("\n"), 0, true),
    /record 2 has 16 fields, expected 17/,
  );
  assert.throws(
    () => convertCsv([header.join(","), [...cells, "余分"].join(",")].join("\n"), 0, true),
    /record 2 has 18 fields, expected 17/,
  );
});

test("validateSanity reports condition non-blank counts per kind/field", () => {
  const emergencyCsv = csvFor("emergency", (cells, pref) => {
    if (pref === "北海道") cells["備考"] = "3階以上";
  });
  const shelterCsv = csvFor("shelter", (cells, pref) => {
    if (pref === "北海道") {
      cells["受入対象者"] = "要配慮者";
      cells["その他市町村長が必要と認める事項"] = "市長が認める者";
    }
  });
  const summary = validateSanity(sanityInput(emergencyCsv, shelterCsv));
  assert.match(
    summary.lines.join("\n"),
    /condition non-blank emergency\.remarks=1 shelter\.remarks=0 shelter\.acceptedPersons=1 shelter\.mayorNotes=1/,
  );
});

test("parseUpdateDataArgs accepts only an optional --csv-out-dir", () => {
  assert.deepEqual(parseUpdateDataArgs([]), { csvOutDir: null });
  assert.deepEqual(parseUpdateDataArgs(["--csv-out-dir", "/tmp/csv"]), {
    csvOutDir: "/tmp/csv",
  });
  assert.throws(() => parseUpdateDataArgs(["--csv-out-dir"]), /requires a value/);
  assert.throws(
    () => parseUpdateDataArgs(["--csv-out-dir", "/a", "--csv-out-dir", "/b"]),
    /given twice/,
  );
  assert.throws(() => parseUpdateDataArgs(["--out", "/tmp/csv"]), /unknown argument/);
  assert.throws(() => parseUpdateDataArgs(["extra"]), /unknown argument/);
});

test("saveSourceCsvs writes the exact downloaded bytes for verification", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-source-csv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // BOM + CRLF + non-ASCII: byte-for-byte, no decoding/normalising,
  // so the verify report's SHA-256 is over the retrieved bytes.
  const emergencyBytes = new Uint8Array([
    0xef, 0xbb, 0xbf, ...new TextEncoder().encode("備考\r\n3階以上\r\n"),
  ]);
  const shelterBytes = new TextEncoder().encode("受入対象者\n要配慮者\n");
  const saved = await saveSourceCsvs(join(dir, "nested"), {
    emergencyBytes,
    shelterBytes,
  });
  assert.equal(saved.emergencyPath, join(dir, "nested", "mergeFromCity_2.csv"));
  assert.equal(saved.shelterPath, join(dir, "nested", "mergeFromCity_1.csv"));
  assert.deepEqual(readFileSync(saved.emergencyPath), Buffer.from(emergencyBytes));
  assert.deepEqual(readFileSync(saved.shelterPath), Buffer.from(shelterBytes));
});

test("downloadCsvBytes preserves raw bytes and downloadCsv decodes them", async () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]);
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(bytes.byteLength) },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  });
  assert.deepEqual(
    await downloadCsvBytes("https://example.invalid/x.csv", fetchImpl),
    bytes,
  );
  const read = (prefix) => downloadCsv("https://example.invalid/x.csv", async () =>
    new Response(new TextEncoder().encode(prefix + "a\n")));
  for (const prefix of ["", "\ufeff"]) {
    assert.deepEqual(parseCsv(await read(prefix)), [["a"]]);
  }
  const repeated = await read("\ufeff\ufeff");
  assert.throws(() => parseCsv(repeated), /control character/);
});

test("v2 change detection treats changes to each original condition as an update", () => {
  const original = [1, "合成施設", "合成住所", 43, 141, 0, "合成市", "S1", "3階以上", "要配慮者", "事前連絡"];
  const datedBundle = {
    existingManifest: manifest({ rowFormatVersion: 2, counts: { emergency: 0, shelter: 1 } }),
    nextManifest: manifest({ retrievedAt: nextDate, rowFormatVersion: 2, counts: { emergency: 0, shelter: 1 } }),
  };
  const encoded = (retrievedAt, rows) => JSON.stringify({ code: "01", retrievedAt, rowFormatVersion: 2, rows });
  const existingFiles = [encoded(datedBundle.existingManifest.retrievedAt, [original])];
  const isUnchanged = (row) => isDataUnchanged({
    ...datedBundle, existingFiles, nextFiles: [encoded(nextDate, [row])],
  });
  assert.equal(isUnchanged(original), true, "timestamps alone do not update data");
  for (const [column, text] of [[8, "4階以上"], [9, "高齢者"], [10, "事前登録"]]) {
    const edited = [...original];
    edited[column] = text;
    assert.equal(isUnchanged(edited), false, "changed condition column " + column);
  }
});

test("downloadCsv refuses an already-redirected response and cancels unread bodies", async () => {
  // Normal direct 200 still passes as before.
  assert.equal(
    await downloadCsv("https://example.invalid/x.csv", async () => new Response("a,b\n")),
    "a,b\n",
  );
  let cancels = 0;
  const body = { cancel: async () => { cancels += 1; } };
  await assert.rejects(
    downloadCsv("https://example.invalid/x.csv", async () => ({
      ok: true, status: 200, redirected: true, body,
      text: async () => "forged",
    })),
    /redirected/,
  );
  assert.equal(cancels, 1);
  await assert.rejects(
    downloadCsv("https://example.invalid/x.csv", async () => ({
      ok: false, status: 503, redirected: false, body,
    })),
    /HTTP 503/,
  );
  assert.equal(cancels, 2);
  // A cancel that throws or returns no promise must not mask the refusal.
  for (const cancel of [() => { throw new Error("boom"); }, () => undefined]) {
    await assert.rejects(
      downloadCsv("https://example.invalid/x.csv", async () => ({
        ok: false, status: 503, redirected: false, body: { cancel },
      })),
      /HTTP 503/,
    );
    await assert.rejects(
      readBoundedText({
        headers: { get: () => "101" },
        body: { cancel, getReader: () => { throw new Error("must not read"); } },
      }, 100),
      /exceeded 100 bytes/,
    );
  }
});

test("downloadCsv refuses malformed body chunks, never coerces them", async () => {
  assert.equal(
    await downloadCsv("https://example.invalid/x.csv", async () => new Response("a,b\n")),
    "a,b\n",
  );
  for (const value of ["ab", [65, 66], { byteLength: 2 }]) {
    let cancels = 0;
    await assert.rejects(
      readBoundedText({
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value }),
            cancel: async () => { cancels += 1; },
          }),
        },
      }, 100),
      /not a Uint8Array/,
    );
    assert.equal(cancels, 1);
  }
});

test("readBoundedText releases the reader after success and after a rejected read", async () => {
  const response = new Response("ok");
  await readBoundedText(response, 2);
  assert.equal(response.body.locked, false);

  const stream = new ReadableStream({
    pull(controller) { controller.error(new Error("read interrupted")); },
  });
  await assert.rejects(readBoundedText(new Response(stream), 2), /read interrupted/);
  assert.equal(stream.locked, false);
});

test("readBoundedText reports refusal before deferred cancellation finishes", async () => {
  for (const [value, reason] of [
    [new Uint8Array([65, 66, 67]), /exceeded 2 bytes/],
    ["not-bytes", /not a Uint8Array/],
  ]) {
    let completeCleanup;
    const cleanup = new Promise((resolve) => { completeCleanup = resolve; });
    let cancellations = 0;
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(value); },
      cancel() {
        cancellations += 1;
        return cleanup;
      },
    });
    const check = assert.rejects(readBoundedText(new Response(stream), 2), reason);
    try {
      assert.equal(await Promise.race([
        check.then(() => "refused"),
        nextTurn("still waiting"),
      ]), "refused");
      assert.equal(cancellations, 1);
      assert.equal(stream.locked, false);
    } finally {
      completeCleanup();
      await check;
    }
  }
});

test("readBoundedText accepts cross-realm Uint8Array and Buffer chunks", async () => {
  const [foreign, nodeBuffer] = [runInNewContext("new Uint8Array([65])"), Buffer.from("B")];
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(foreign);
      controller.enqueue(nodeBuffer);
      controller.close();
    },
  });
  assert.equal(await readBoundedText(new Response(stream), 2), "AB");
});

test("downloadCsv refuses contradictory response metadata (Q-09)", async () => {
  // A normal lightweight 200 still downloads as before.
  assert.equal(
    await downloadCsv("https://example.invalid/x.csv",
      async () => ({ ok: true, status: 200, text: async () => "a,b\n" })),
    "a,b\n",
  );
  let cancels = 0;
  const body = { cancel: async () => { cancels += 1; } };
  for (const response of [
    { ok: true, status: 503, body },
    { ok: false, status: 200, body },
    { ok: true, body },
    null,
  ]) {
    await assert.rejects(
      downloadCsv("https://example.invalid/x.csv", async () => response),
      /malformed response/,
    );
  }
  assert.equal(cancels, 3);
});
