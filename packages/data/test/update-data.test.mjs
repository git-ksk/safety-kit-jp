import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DOWNLOAD_TIMEOUT_MS,
  MAX_CSV_BYTES,
  convertCsv,
  downloadCsv,
  readBoundedText,
  isDataUnchanged,
  manifestsEqualIgnoringRetrievedAt,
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
const HEADER =
  "共通ID,都道府県名及び市町村名,施設・場所名,住所,緯度,経度," +
  "洪水,崖崩れ、土石流及び地滑り,高潮,地震,津波,大規模な火事,内水氾濫,火山現象";
const PREFS = [
  "北海道","青森県","岩手県","宮城県","秋田県","山形県","福島県","茨城県","栃木県","群馬県",
  "埼玉県","千葉県","東京都","神奈川県","新潟県","富山県","石川県","福井県","山梨県","長野県",
  "岐阜県","静岡県","愛知県","三重県","滋賀県","京都府","大阪府","兵庫県","奈良県","和歌山県",
  "鳥取県","島根県","岡山県","広島県","山口県","徳島県","香川県","愛媛県","高知県","福岡県",
  "佐賀県","長崎県","熊本県","大分県","宮崎県","鹿児島県","沖縄県",
];
const csvFor = (mutate = () => {}) => {
  const rows = PREFS.map((pref, i) => {
    const cells = [
      `id${i}`, `${pref}市`, `施設${i}`, "住所", "35.0", "139.0",
      "1", "1", "1", "1", "1", "1", "1", "1",
    ];
    mutate(cells, pref, i);
    return cells.join(",");
  });
  return [HEADER, ...rows].join("\n");
};
const sanityInput = (emergencyCsv, shelterCsv = csvFor(), existingManifest = null) => {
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
  const summary = validateSanity(sanityInput(csvFor(), csvFor(), existing));
  assert.equal(summary.counts.emergency, 47);
  assert.match(summary.lines.join("\n"), /skippedEmergency=0/);
  assert.match(summary.lines.join("\n"), /disasterMask zero=0/);
  assert.match(summary.lines.join("\n"), /per-prefecture counts unchanged/);
});

test("validateSanity refuses a vanished/shrunken prefecture", () => {
  const noTokyo = (cells, pref) => { if (pref === "東京都") cells[1] = "不明市"; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor(noTokyo), csvFor(noTokyo))),
    /東京都 has 0 rows/,
  );
  const existing = {
    counts: { emergency: 47, shelter: 47 },
    prefectureCounts: Object.fromEntries(
      PREFS.map((p) => [p, p === "東京都" ? 200 : 2]),
    ),
  };
  assert.throws(
    () => validateSanity(sanityInput(csvFor(), csvFor(), existing)),
    /東京都 dropped from 200 to 2/,
  );
});

test("validateSanity refuses skipped/coordinate/mask format shifts", () => {
  const swapped = (cells) => { cells[4] = "139.0"; cells[5] = "35.0"; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor(swapped))),
    /skipped rows surged|dataset is empty/,
  );
  const circled = (cells) => { for (let i = 6; i < 14; i++) cells[i] = "○"; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor(circled))),
    /other than "1"\/"0"\/blank|disasterMask=0 surged|0 designated sites/,
  );
  const noVolcano = (cells) => { cells[13] = ""; };
  assert.throws(
    () => validateSanity(sanityInput(csvFor(noVolcano))),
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
