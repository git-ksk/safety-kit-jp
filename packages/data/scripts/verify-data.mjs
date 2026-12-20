#!/usr/bin/env node
/**
 * Independently reconcile a generated v2 shelter-data generation
 * against the official GSI CSVs it was generated from (ROADMAP A2 /
 * 「原文と世代の照合」).
 *
 * This is deliberately a second implementation of the conversion
 * spec: it shares no code with scripts/update-data.mjs (own CSV
 * parser, own header/prefecture/disaster tables, own row mapping),
 * so a conversion bug that drops, alters or duplicates rows —
 * including the condition columns 備考 / 受入対象者 /
 * その他市町村長が必要と認める事項 — shows up as a mismatch here
 * instead of being reproduced. Rows are compared as multisets per
 * prefecture (duplicates included); the common ID alone is never
 * used as a join key, because one facility can carry several
 * designations and identical rows can legitimately repeat.
 *
 * Fail-closed: a v1 generation (conditions not collected), a missing
 * or extra prefecture file, a manifest/file generation mismatch, or
 * any row/count/condition-count difference makes the report not ok.
 * Nothing is written except an optional JSON report (--json-out);
 * bundled data is never modified by this script.
 *
 * Usage:
 *   node packages/data/scripts/verify-data.mjs \
 *     --emergency <mergeFromCity_2.csv> \
 *     --shelter <mergeFromCity_1.csv> \
 *     [--data-dir <dir with manifest.json + 01.json..47.json>] \
 *     [--json-out <report.json>]
 *
 * The CSVs must be the same retrieval the generation came from;
 * their SHA-256 is included in the report as evidence.
 * Sources: https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html
 */
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC_PAGE_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html";

// Same general disclaimer as core GENERAL_DISCLAIMER / update-data.mjs;
// duplicated because this script runs standalone. Keep in sync.
const GENERAL_DISCLAIMER =
  "本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替ではありません。" +
  "緊急時は自治体・気象庁・報道機関の公式情報を確認してください。" +
  "避難所データは最新でない場合や未掲載の場合があります。" +
  "最新の指定状況は各市町村にご確認ください。出典と取得・発表時刻を併記してください。";

/**
 * Strict JSON parsing: JSON.parse keeps the LAST value of a
 * duplicated object key, so a second retrievedAt / rowFormatVersion
 * could conceal the first and let an ambiguous bundle pass as the
 * current generation. Ambiguous documents fail closed, mirroring
 * parseJsonStrict in @safety-kit-jp/core (this script runs
 * standalone, so the check is duplicated; keep the copies in sync).
 * Keys compare after escape decoding; sibling objects may reuse a
 * key, and native syntax errors are preserved.
 */
export function parseJsonStrict(text) {
  if (typeof text !== "string") throw new TypeError("JSON input must be a string");
  const value = JSON.parse(text);

  // Syntax is already checked by JSON.parse. Track object key sets and
  // array frames without recursion; a string before a colon is a key.
  const containers = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") containers.push(new Set());
    else if (ch === "[") containers.push(null);
    else if (ch === "}" || ch === "]") containers.pop();
    else if (ch === '"') {
      const start = i++;
      while (text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      const keys = containers[containers.length - 1];
      if (!keys) continue;
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1));
      // Never echo keys from upstream content.
      if (keys.has(key)) throw new SyntaxError("duplicate JSON object key");
      keys.add(key);
      i = next;
    }
  }
  return value;
}

// Independent copies of the official schema tables (see header note).
// If the upstream schema changes, both scripts must be reviewed; each
// fails closed on an unexpected header in the meantime.
export const VERIFY_PREFECTURES = [
  "北海道","青森県","岩手県","宮城県","秋田県","山形県","福島県","茨城県","栃木県","群馬県",
  "埼玉県","千葉県","東京都","神奈川県","新潟県","富山県","石川県","福井県","山梨県","長野県",
  "岐阜県","静岡県","愛知県","三重県","滋賀県","京都府","大阪府","兵庫県","奈良県","和歌山県",
  "鳥取県","島根県","岡山県","広島県","山口県","徳島県","香川県","愛媛県","高知県","福岡県",
  "佐賀県","長崎県","熊本県","大分県","宮崎県","鹿児島県","沖縄県",
];

const DISASTER_COLUMNS = [
  "洪水",
  "崖崩れ、土石流及び地滑り",
  "高潮",
  "地震",
  "津波",
  "大規模な火事",
  "内水氾濫",
  "火山現象",
];

const EXPECTED_HEADERS = {
  emergency: [
    "NO", "共通ID", "都道府県名及び市町村名", "施設・場所名", "住所",
    ...DISASTER_COLUMNS,
    "指定避難所との住所同一", "緯度", "経度", "備考",
  ],
  shelter: [
    "NO", "共通ID", "都道府県名及び市町村名", "施設・場所名", "住所",
    "指定緊急避難場所との住所同一", "その他市町村長が必要と認める事項",
    "受入対象者", "緯度", "経度", "備考",
  ],
};

/**
 * RFC 4180 CSV parser written independently of update-data.mjs.
 * Throws on an unterminated quoted field (truncated source).
 */
const DISALLOWED_TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\uffa0\ufff0-\ufffb\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;

export function parseCsvForVerify(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // Exclude C0 except tab/LF/CR, and DEL (Q-09 slice 53).
  if (DISALLOWED_TEXT_CONTROL.test(text)) {
    throw new Error("CSV contains a control character");
  }
  const records = [];
  let record = [];
  let field = "";
  let state = "start"; // start | unquoted | quoted | quote-end
  const endField = () => {
    record.push(field);
    field = "";
    state = "start";
  };
  const endRecord = () => {
    endField();
    if (record.length > 1 || record[0] !== "") records.push(record);
    record = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === "quoted") {
      if (c === '"') state = "quote-end";
      else field += c;
    } else if (state === "quote-end") {
      if (c === '"') {
        field += '"';
        state = "quoted";
      } else if (c === ",") endField();
      else if (c === "\n") endRecord();
      else if (c === "\r") {
        if (text[i + 1] === "\n") i++;
        endRecord();
      } else {
        // Characters after a closing quote are not valid RFC 4180;
        // keep them literally so the row comparison fails visibly
        // instead of silently normalising the source text.
        field += c;
        state = "unquoted";
      }
    } else if (c === '"' && state === "start") {
      state = "quoted";
    } else if (c === ",") endField();
    else if (c === "\n") endRecord();
    else if (c === "\r") {
      if (text[i + 1] === "\n") i++;
      endRecord();
    } else {
      field += c;
      state = "unquoted";
    }
  }
  if (state === "quoted") throw new Error("CSV ended inside a quoted field");
  if (field !== "" || record.length > 0 || state === "quote-end") endRecord();
  return records;
}

function expectedRows(csvText, kindName, problems) {
  const kind = kindName === "emergency" ? 0 : 1;
  const byPrefecture = new Map(VERIFY_PREFECTURES.map((p) => [p, []]));
  const conditionCounts = {
    remarks: 0,
    acceptedPersons: kindName === "shelter" ? 0 : null,
    mayorNotes: kindName === "shelter" ? 0 : null,
  };
  let records;
  try {
    records = parseCsvForVerify(csvText);
  } catch (e) {
    problems.push(`${kindName} CSV: ${e.message}`);
    return { byPrefecture, csvRows: 0, published: 0, skipped: 0, conditionCounts };
  }
  const header = records[0];
  if (!header) {
    problems.push(`${kindName} CSV is empty (no header row)`);
    return { byPrefecture, csvRows: 0, published: 0, skipped: 0, conditionCounts };
  }
  const expected = EXPECTED_HEADERS[kindName];
  const headerSet = new Set(header);
  if (
    headerSet.size !== header.length ||
    header.length !== expected.length ||
    expected.some((name) => !headerSet.has(name))
  ) {
    problems.push(
      `${kindName} CSV header does not match the official schema ` +
        `(got: ${header.join(",")})`,
    );
    return {
      byPrefecture,
      csvRows: records.length - 1,
      published: 0,
      skipped: 0,
      conditionCounts,
    };
  }
  const col = (name) => header.indexOf(name);
  let published = 0;
  let skipped = 0;
  records.slice(1).forEach((r, offset) => {
    if (r.length !== header.length) {
      problems.push(
        `${kindName} CSV record ${offset + 2} has ${r.length} fields, ` +
          `expected ${header.length}`,
      );
      return;
    }
    const prefAndCity = r[col("都道府県名及び市町村名")];
    const prefecture = VERIFY_PREFECTURES.find((p) => prefAndCity.startsWith(p));
    const lat = Number(r[col("緯度")]);
    const lon = Number(r[col("経度")]);
    const coordsOk =
      Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= 20 && lat <= 47 && lon >= 122 && lon <= 154;
    if (!prefecture || !coordsOk) {
      skipped++;
      return;
    }
    let mask = 0;
    if (kindName === "emergency") {
      DISASTER_COLUMNS.forEach((name, bit) => {
        const value = r[col(name)].trim();
        if (value === "1") mask |= 1 << bit;
        else if (value !== "" && value !== "0") {
          problems.push(
            `emergency CSV record ${offset + 2}: disaster column ${name} ` +
              `has unrecognised value ${JSON.stringify(r[col(name)])} ` +
              `(mask would silently lose it)`,
          );
        }
      });
    }
    const remarks = r[col("備考")];
    const acceptedPersons =
      kindName === "shelter" ? r[col("受入対象者")] : null;
    const mayorNotes =
      kindName === "shelter" ? r[col("その他市町村長が必要と認める事項")] : null;
    if (remarks.trim().length > 0) conditionCounts.remarks++;
    if (acceptedPersons !== null && acceptedPersons.trim().length > 0) {
      conditionCounts.acceptedPersons++;
    }
    if (mayorNotes !== null && mayorNotes.trim().length > 0) {
      conditionCounts.mayorNotes++;
    }
    byPrefecture.get(prefecture).push([
      kind,
      r[col("施設・場所名")],
      r[col("住所")],
      Math.round(lat * 1e6) / 1e6,
      Math.round(lon * 1e6) / 1e6,
      mask,
      prefAndCity.slice(prefecture.length),
      r[col("共通ID")],
      remarks,
      acceptedPersons,
      mayorNotes,
    ]);
    published++;
  });
  return {
    byPrefecture,
    csvRows: records.length - 1,
    published,
    skipped,
    conditionCounts,
  };
}

function rowLabel(row) {
  return `kind=${row[0]} commonId=${row[7]} name=${row[1]}`;
}

function checkRowShape(row, prefecture, problems) {
  // Never echo untrusted malformed row values in the CLI diagnostic.
  const bad = (why) => problems.push(`${prefecture}: malformed row (${why})`);
  if (!Array.isArray(row) || row.length !== 11) {
    bad(`expected 11 columns, got ${Array.isArray(row) ? row.length : typeof row}`);
    return false;
  }
  if (row[0] !== 0 && row[0] !== 1) return bad("kind is not 0/1"), false;
  if (row.some((v) => typeof v === "string" && DISALLOWED_TEXT_CONTROL.test(v))) {
    return bad("disallowed control character"), false;
  }
  for (const i of [1, 2, 6, 7, 8]) {
    if (typeof row[i] !== "string") return bad(`column ${i} is not a string`), false;
  }
  if (!Number.isFinite(row[3]) || !Number.isFinite(row[4])) {
    return bad("lat/lon are not finite numbers"), false;
  }
  if (!Number.isInteger(row[5]) || row[5] < 0 || row[5] > 255) {
    return bad("disasterMask is not an integer in 0..255"), false;
  }
  if (row[0] === 1 && row[5] !== 0) {
    return bad("shelter row carries a disasterMask"), false;
  }
  if (row[0] === 0 && (row[9] !== null || row[10] !== null)) {
    return bad("emergency row must carry null acceptedPersons/mayorNotes"), false;
  }
  if (row[0] === 1 && (typeof row[9] !== "string" || typeof row[10] !== "string")) {
    return bad("shelter acceptedPersons/mayorNotes must be strings"), false;
  }
  return true;
}

/**
 * Reconcile one generation. `files` maps prefecture code ("01".."47")
 * to the parsed prefecture JSON (or null when missing/unreadable).
 * Returns a report; report.ok is true only when every check passes.
 */
export function verifyGeneration({ emergencyCsv, shelterCsv, manifest, files }) {
  const problems = [];
  const emergency = expectedRows(emergencyCsv, "emergency", problems);
  const shelter = expectedRows(shelterCsv, "shelter", problems);

  if (!manifest || typeof manifest !== "object") {
    problems.push("manifest is missing or not an object");
    manifest = {};
  }
  if (manifest.rowFormatVersion !== 2) {
    problems.push(
      `manifest rowFormatVersion is ${JSON.stringify(manifest.rowFormatVersion ?? null)}, ` +
        `expected 2 (a v1 generation does not collect the condition columns)`,
    );
  }
  const rawRetrievedAt = manifest.retrievedAt;
  const retrievedAt = typeof rawRetrievedAt === "string" &&
    !DISALLOWED_TEXT_CONTROL.test(rawRetrievedAt) &&
    Number.isFinite(Date.parse(rawRetrievedAt)) ? rawRetrievedAt : null;
  if (retrievedAt === null) problems.push("manifest retrievedAt is not a valid timestamp");
  // Manifest attribution is displayed verbatim downstream; control
  // characters there fail verification without echoing the value
  // (Q-09 slice 56).
  const manifestText = [
    manifest.source?.name, manifest.source?.publicPageUrl,
    manifest.source?.attribution, manifest.source?.emergencyCsvUrl,
    manifest.source?.shelterCsvUrl, manifest.source?.licenseNote,
    manifest.retrievedAt, manifest.rowFormat,
  ];
  const invalidManifestTextType = manifestText.some((v) => v !== undefined &&
    typeof v !== "string");
  const invalidManifestTextControl = manifestText.some((v) => typeof v === "string" &&
    DISALLOWED_TEXT_CONTROL.test(v));
  if (invalidManifestTextType) {
    problems.push("manifest source or metadata field is not a string");
  }
  if (invalidManifestTextControl) {
    problems.push("manifest source or retrievedAt contains a disallowed control character");
  }
  const counts = manifest.counts ?? {};
  const expectedCounts = {
    emergency: emergency.published,
    shelter: shelter.published,
    skippedEmergency: emergency.skipped,
    skippedShelter: shelter.skipped,
  };
  for (const [key, value] of Object.entries(expectedCounts)) {
    if (counts[key] !== value) {
      problems.push(
        `manifest counts.${key} is ${JSON.stringify(counts[key] ?? null)}, ` +
          `CSV reconciliation expects ${value}`,
      );
    }
  }

  const fileMap = files instanceof Map ? files : new Map(Object.entries(files ?? {}));
  const expectedCodes = VERIFY_PREFECTURES.map((_, i) =>
    String(i + 1).padStart(2, "0"),
  );
  for (const code of fileMap.keys()) {
    if (!expectedCodes.includes(code)) {
      problems.push(`unexpected prefecture file code: ${code}`);
    }
  }

  const prefectures = {};
  const actualConditionCounts = {
    emergency: { remarks: 0, acceptedPersons: null, mayorNotes: null },
    shelter: { remarks: 0, acceptedPersons: 0, mayorNotes: 0 },
  };
  VERIFY_PREFECTURES.forEach((prefecture, i) => {
    const code = expectedCodes[i];
    const expected = [
      ...emergency.byPrefecture.get(prefecture),
      ...shelter.byPrefecture.get(prefecture),
    ];
    const manifestCount = manifest.prefectureCounts?.[prefecture];
    if (manifestCount !== expected.length) {
      problems.push(
        `manifest prefectureCounts.${prefecture} is ` +
          `${JSON.stringify(manifestCount ?? null)}, expected ${expected.length}`,
      );
    }
    const file = fileMap.get(code);
    if (!file || typeof file !== "object") {
      problems.push(`${prefecture} (${code}.json): file missing or unreadable`);
      prefectures[prefecture] = { code, expected: expected.length, actual: null };
      return;
    }
    if (file.prefecture !== prefecture || file.code !== code) {
      problems.push(
        `${code}.json declares prefecture=${JSON.stringify(file.prefecture ?? null)} ` +
          `code=${JSON.stringify(file.code ?? null)}, expected ${prefecture}/${code}`,
      );
    }
    if (file.rowFormatVersion !== 2) {
      problems.push(
        `${prefecture} (${code}.json): rowFormatVersion is ` +
          `${JSON.stringify(file.rowFormatVersion ?? null)}, expected 2`,
      );
    }
    if (retrievedAt !== null && file.retrievedAt !== retrievedAt) {
      problems.push(`${prefecture} (${code}.json): retrievedAt does not match the manifest generation`);
    }
    const actual = Array.isArray(file.rows) ? file.rows : null;
    if (!actual) {
      problems.push(`${prefecture} (${code}.json): rows is not an array`);
      prefectures[prefecture] = { code, expected: expected.length, actual: null };
      return;
    }
    // Multiset comparison: duplicates count, order does not.
    const tally = new Map();
    for (const row of expected) {
      const key = JSON.stringify(row);
      const entry = tally.get(key) ?? { row, expected: 0, actual: 0 };
      entry.expected++;
      tally.set(key, entry);
    }
    for (const row of actual) {
      if (!checkRowShape(row, prefecture, problems)) continue;
      const bucket =
        row[0] === 0 ? actualConditionCounts.emergency : actualConditionCounts.shelter;
      if (row[8].trim().length > 0) bucket.remarks++;
      if (row[0] === 1) {
        if (row[9].trim().length > 0) bucket.acceptedPersons++;
        if (row[10].trim().length > 0) bucket.mayorNotes++;
      }
      const key = JSON.stringify(row);
      const entry = tally.get(key) ?? { row, expected: 0, actual: 0 };
      entry.actual++;
      tally.set(key, entry);
    }
    let missing = 0;
    let extra = 0;
    const examples = [];
    for (const { row, expected: e, actual: a } of tally.values()) {
      if (e > a) {
        missing += e - a;
        if (examples.length < 5) {
          examples.push(`missing x${e - a}: ${rowLabel(row)}`);
        }
      } else if (a > e) {
        extra += a - e;
        if (examples.length < 5) {
          examples.push(`extra x${a - e}: ${rowLabel(row)}`);
        }
      }
    }
    if (missing > 0 || extra > 0) {
      problems.push(
        `${prefecture}: row multiset differs from the source CSVs ` +
          `(missing ${missing}, extra ${extra}; ${examples.join("; ")})`,
      );
    }
    prefectures[prefecture] = {
      code,
      expected: expected.length,
      actual: actual.length,
      emergency: emergency.byPrefecture.get(prefecture).length,
      shelter: shelter.byPrefecture.get(prefecture).length,
      missing,
      extra,
    };
  });
  for (const name of Object.keys(manifest.prefectureCounts ?? {})) {
    if (!VERIFY_PREFECTURES.includes(name)) {
      problems.push(
        "manifest prefectureCounts has unknown prefecture" +
          (DISALLOWED_TEXT_CONTROL.test(name) ? "" : `: ${JSON.stringify(name)}`),
      );
    }
  }

  const expectedConditionCounts = {
    emergency: emergency.conditionCounts,
    shelter: shelter.conditionCounts,
  };
  for (const kindName of ["emergency", "shelter"]) {
    for (const field of ["remarks", "acceptedPersons", "mayorNotes"]) {
      const e = expectedConditionCounts[kindName][field];
      const a = actualConditionCounts[kindName][field];
      if (e !== a) {
        problems.push(
          `condition count ${kindName}.${field}: generation has ${a}, ` +
            `source CSV has ${e}`,
        );
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    retrievedAt,
    rowFormatVersion: manifest.rowFormatVersion ?? null,
    source: invalidManifestTextType || invalidManifestTextControl ? null : manifest.source ?? null,
    counts: {
      emergency: {
        csvRows: emergency.csvRows,
        published: emergency.published,
        skipped: emergency.skipped,
      },
      shelter: {
        csvRows: shelter.csvRows,
        published: shelter.published,
        skipped: shelter.skipped,
      },
    },
    conditionCounts: {
      expected: expectedConditionCounts,
      actual: actualConditionCounts,
    },
    prefectures,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!["--emergency", "--shelter", "--data-dir", "--json-out"].includes(flag)) {
      throw new Error(`unknown argument: ${flag}`);
    }
    const value = argv[++i];
    if (!value) throw new Error(`${flag} requires a value`);
    args[flag.slice(2)] = value;
  }
  if (!args.emergency || !args.shelter) {
    throw new Error(
      "usage: verify-data.mjs --emergency <csv> --shelter <csv> " +
        "[--data-dir <dir>] [--json-out <report.json>]",
    );
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const dataDir = args["data-dir"] ?? join(here, "..", "data");

  const [emergencyBytes, shelterBytes] = await Promise.all([
    readFile(args.emergency),
    readFile(args.shelter),
  ]);
  const csvSha256 = {
    emergency: createHash("sha256").update(emergencyBytes).digest("hex"),
    shelter: createHash("sha256").update(shelterBytes).digest("hex"),
  };

  let manifest = null;
  try {
    manifest = parseJsonStrict(await readFile(join(dataDir, "manifest.json"), "utf8"));
  } catch {
    manifest = null;
  }
  const files = new Map();
  for (const name of (await readdir(dataDir)).sort()) {
    // Non-prefecture assets (e.g. pet-status.json) are independent.
    if (!/^\d+\.json$/.test(name)) continue;
    const code = name.slice(0, -5);
    try {
      files.set(code, parseJsonStrict(await readFile(join(dataDir, name), "utf8")));
    } catch {
      files.set(code, null);
    }
  }

  // The independent CSV parser, not the decoder, handles a signature.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const report = {
    ...verifyGeneration({
      emergencyCsv: decoder.decode(emergencyBytes),
      shelterCsv: decoder.decode(shelterBytes),
      manifest,
      files,
    }),
    csvSha256,
    verifiedAt: new Date().toISOString(),
  };

  if (args["json-out"]) {
    await writeFile(args["json-out"], JSON.stringify(report, null, 2) + "\n");
  }
  const { emergency, shelter } = report.counts;
  console.log(
    `verify-data: ${report.ok ? "OK" : "MISMATCH"} ` +
      `emergency=${emergency.published}/${emergency.csvRows} ` +
      `(skipped ${emergency.skipped}) ` +
      `shelter=${shelter.published}/${shelter.csvRows} ` +
      `(skipped ${shelter.skipped})`,
  );
  console.log(
    `condition non-blank (expected): ` +
      `emergency.remarks=${report.conditionCounts.expected.emergency.remarks} ` +
      `shelter.remarks=${report.conditionCounts.expected.shelter.remarks} ` +
      `shelter.acceptedPersons=${report.conditionCounts.expected.shelter.acceptedPersons} ` +
      `shelter.mayorNotes=${report.conditionCounts.expected.shelter.mayorNotes}`,
  );
  console.log(`csv sha256 emergency=${csvSha256.emergency}`);
  console.log(`csv sha256 shelter=${csvSha256.shelter}`);
  for (const problem of report.problems) console.error(`problem: ${problem}`);
  console.log(
    `出典: 国土地理院 指定緊急避難場所・指定避難所データ ${PUBLIC_PAGE_URL}`,
  );
  if (report.retrievedAt !== null) {
    console.log(`データ取得日 (manifest retrievedAt): ${report.retrievedAt}`);
  }
  console.log(`照合時刻: ${report.verifiedAt}`);
  console.log(`※ ${GENERAL_DISCLAIMER}`);
  if (!report.ok) process.exit(1);
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((e) => {
    console.error(`verify-data failed: ${e.message}`);
    console.error(
      `出典: 国土地理院 指定緊急避難場所・指定避難所データ ${PUBLIC_PAGE_URL}`,
    );
    console.error(`取得試行時刻: ${new Date().toISOString()}`);
    console.error(`※ ${GENERAL_DISCLAIMER}`);
    process.exit(1);
  });
}
