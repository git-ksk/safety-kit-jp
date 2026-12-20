#!/usr/bin/env node
/**
 * Download the official GSI (国土地理院) designated emergency evacuation
 * site / designated shelter datasets and convert them into compact
 * per-prefecture JSON files bundled with @safety-kit-jp/data.
 *
 * Sources (official 避難所等データダウンロードサイト):
 *   指定避難所:         https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_1.csv
 *   指定緊急避難場所:   https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_2.csv
 * Public page: https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html
 *
 * Row format v2 (array rows to save size; first 8 columns keep the
 * legacy v1 meaning, so v1 readers ignore the tail):
 *   [kind, name, address, lat, lon, disasterMask, municipality, commonId,
 *    remarks, acceptedPersons, mayorNotes]
 *   kind: 0 = 指定緊急避難場所 (emergency), 1 = 指定避難所 (shelter)
 *   remarks / acceptedPersons / mayorNotes are the official CSV fields
 *   備考 / 受入対象者 / その他市町村長が必要と認める事項 verbatim
 *   ("" = blank in the source, i.e. 記載なし; null = the column does
 *   not exist for that kind: acceptedPersons/mayorNotes are
 *   指定避難所-only, so emergency rows carry null there). Conditions
 *   are never trimmed, interpreted or widened here.
 *   disasterMask bits (emergency sites only):
 *     1 flood 洪水 / 2 landslide 崖崩れ・土石流・地滑り / 4 storm-surge 高潮
 *     8 earthquake 地震 / 16 tsunami 津波 / 32 fire 大規模な火事
 *     64 inland-flood 内水氾濫 / 128 volcano 火山現象
 *
 * Usage:
 *   node packages/data/scripts/update-data.mjs [--csv-out-dir <dir>]
 * With --csv-out-dir, the exact downloaded CSV bytes are saved as
 * mergeFromCity_2.csv / mergeFromCity_1.csv in that directory before
 * any bundled data is replaced, so scripts/verify-data.mjs can
 * independently reconcile the generation against the same retrieval
 * (never a second download, which could be a different generation).
 * Saving failure aborts the update before data is touched.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { types as nodeTypes } from "node:util";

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

const SHELTER_CSV_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_1.csv";
const EMERGENCY_CSV_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_2.csv";
const PUBLIC_PAGE_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html";

// Same general disclaimer as core GENERAL_DISCLAIMER. Duplicated
// because this script runs standalone (no build step / core dist
// dependency); keep the two in sync.
const GENERAL_DISCLAIMER =
  "本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替ではありません。" +
  "緊急時は自治体・気象庁・報道機関の公式情報を確認してください。" +
  "避難所データは最新でない場合や未掲載の場合があります。" +
  "最新の指定状況は各市町村にご確認ください。出典と取得・発表時刻を併記してください。";

function printFooter(retrievedAt, attempted = false) {
  console.log(
    `出典: 国土地理院 指定緊急避難場所・指定避難所データ ${PUBLIC_PAGE_URL}`,
  );
  console.log(`${attempted ? "取得試行時刻" : "データ取得日"}: ${retrievedAt}`);
  console.log(`※ ${GENERAL_DISCLAIMER}`);
}

const PREFECTURES = [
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

/**
 * Official national-CSV headers per kind, in the order the GSI
 * download page lists them (checked 2026-12-14:
 * https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html
 * "CSVファイル内のデータ項目の並び順"). The two kinds have different
 * schemas: only emergency sites carry the disaster columns, and only
 * shelters carry 受入対象者 / その他市町村長が必要と認める事項.
 * convertCsv reads by header name but requires exactly this column
 * set: a missing, duplicated or unexpected column means the upstream
 * schema changed, and generation fails closed for human review
 * instead of silently dropping (or misreading) a condition column.
 */
export const EXPECTED_CSV_HEADERS = {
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

/** Minimal RFC 4180 CSV parser (handles quoted fields with commas/newlines). */
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // Control characters other than tab/LF/CR have no place in the
  // official CSVs; a raw ESC in a facility name or remark would
  // otherwise be bundled and reach terminals verbatim (Q-09 slice 53).
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u.test(text)) {
    throw new Error("CSV contains a control character");
  }
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  // A truncated final record must not be published as a complete feed.
  if (inQuotes) throw new Error("CSV ended inside a quoted field");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// The CSVs are a few MB, so allow far longer than the 10s used for
// API calls, but still bound the download: without a timeout a hung
// connection would stall the weekly workflow (and local runs) until
// the job-level timeout kills it, with no diagnostic.
export const DOWNLOAD_TIMEOUT_MS = 60_000;

// Upper bound on one CSV download. Measured 2026-12-09: the shelter
// CSV is ~11.7MB and the emergency-site CSV ~17.0MB (Content-Length),
// so 64MiB leaves ample growth headroom while bounding memory in the
// weekly workflow / local runs if the endpoint ever streams something
// unbounded. Exceeding it aborts the update (fail-closed: bundled
// data is left untouched), never a truncated CSV converted as if
// complete.
export const MAX_CSV_BYTES = 64 * 1024 * 1024;

/**
 * Best-effort cancellation of a response body that will not be read
 * (refused redirect, HTTP error, declared length over the cap).
 * Never throws, whatever an injected fetch implementation handed
 * back: a cancel failure must not mask the refusal itself.
 */
function cancelUnreadBody(res) {
  try {
    void Promise.resolve(res.body?.cancel?.()).catch(() => undefined);
  } catch {
    // A malformed body object must not mask the refusal itself.
  }
}

/** Read a response body as bytes with a hard byte cap (streaming). */
export async function readBoundedBytes(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelUnreadBody(res);
    throw new Error(
      `response body exceeded ${maxBytes} bytes (declared content-length ${declared})`,
    );
  }
  if (!res.body?.getReader) {
    // Hand-built mocks / non-streaming responses: still enforce cap.
    const bytes = new TextEncoder().encode(await res.text());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`response body exceeded ${maxBytes} bytes`);
    }
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let eof = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        eof = true;
        break;
      }
      // Genuine bytes from another realm (and Node Buffers) are valid.
      // Do not coerce a non-byte chunk into a seemingly empty response.
      if (!nodeTypes.isUint8Array(value)) {
        throw new Error("response body chunk was not a Uint8Array");
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`response body exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    if (!eof) {
      // Cleanup must not delay or replace an already determined error.
      try {
        void Promise.resolve(reader.cancel()).catch(() => undefined);
      } catch {
        // An injected reader may throw synchronously.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Best effort, including readers supplied by injected fetch.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Read a response body as text with a hard byte cap (streaming). */
export async function readBoundedText(res, maxBytes) {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBytes(res, maxBytes));
}

export async function downloadCsvBytes(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    headers: {
      "user-agent":
        "safety-kit-jp/0.1 data updater (+https://github.com/git-ksk/safety-kit-jp)",
    },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    // Never follow redirects: the CSV must come from the official
    // URL itself, not wherever a 3xx points (another origin could
    // serve a forged shelter dataset to the weekly update).
    redirect: "error",
  });
  // Snapshot the metadata once: a contradictory ok/status pair from
  // an injected fetch must not pass an error body off as the CSV.
  let meta;
  if (typeof res === "object" && res !== null) {
    try {
      const { ok, status, redirected } = res;
      if (
        typeof ok === "boolean" &&
        typeof status === "number" &&
        Number.isInteger(status) &&
        (status === 0 || (status >= 100 && status <= 599)) &&
        ok === (status >= 200 && status < 300) &&
        (redirected === undefined || typeof redirected === "boolean")
      ) meta = { ok, status, redirected: redirected ?? false };
    } catch { meta = undefined; }
  }
  if (!meta) {
    if (typeof res === "object" && res !== null) cancelUnreadBody(res);
    throw new Error(`fetch returned a malformed response downloading ${url}`);
  }
  // An injected fetch that ignores redirect:"error" and followed a
  // 3xx must not pass another origin's body off as the official CSV.
  if (meta.redirected) {
    cancelUnreadBody(res);
    throw new Error(`refused redirected response downloading ${url}`);
  }
  if (!meta.ok) {
    cancelUnreadBody(res);
    throw new Error(`HTTP ${meta.status} downloading ${url}`);
  }
  return await readBoundedBytes(res, MAX_CSV_BYTES);
}

function decodeSourceCsv(bytes) {
  // parseCsv handles the optional leading signature exactly once.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export async function downloadCsv(url, fetchImpl = fetch) {
  return decodeSourceCsv(await downloadCsvBytes(url, fetchImpl));
}

/** Strict CLI parsing: only --csv-out-dir <dir>, at most once. */
export function parseUpdateDataArgs(argv) {
  let csvOutDir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--csv-out-dir") {
      throw new Error(
        `unknown argument: ${argv[i]} ` +
          "(usage: update-data.mjs [--csv-out-dir <dir>])",
      );
    }
    if (csvOutDir !== null) throw new Error("--csv-out-dir given twice");
    const value = argv[++i];
    if (!value) throw new Error("--csv-out-dir requires a value");
    csvOutDir = value;
  }
  return { csvOutDir };
}

/**
 * Save the exact downloaded source CSV bytes for independent
 * verification. Called before conversion/data replacement, so a
 * save failure leaves the bundled generation untouched.
 */
export async function saveSourceCsvs(dir, { emergencyBytes, shelterBytes }) {
  await mkdir(dir, { recursive: true });
  const emergencyPath = join(dir, "mergeFromCity_2.csv");
  const shelterPath = join(dir, "mergeFromCity_1.csv");
  await writeFile(emergencyPath, emergencyBytes);
  await writeFile(shelterPath, shelterBytes);
  return { emergencyPath, shelterPath };
}

function splitPrefecture(prefAndCity) {
  for (const pref of PREFECTURES) {
    if (prefAndCity.startsWith(pref)) {
      return { prefecture: pref, municipality: prefAndCity.slice(pref.length) };
    }
  }
  return null;
}

// Generous Japan bounding box (incl. remote islands). Coordinates
// outside it indicate a format change (e.g. lat/lon swapped), not a
// real shelter: such rows are skipped and counted, and a surge
// fails the whole update closed (see validateSanity).
export const COORDINATE_BOUNDS = {
  latMin: 20,
  latMax: 47,
  lonMin: 122,
  lonMax: 154,
};

export function convertCsv(csvText, kind, expectedDisasterCols) {
  const kindName = kind === 0 ? "emergency" : kind === 1 ? "shelter" : null;
  if (kindName === null) {
    throw new Error(`unknown shelter kind: ${JSON.stringify(kind)} (expected 0 or 1)`);
  }
  // The disaster columns exist only in the emergency schema; a caller
  // asking for them on shelter rows (or vice versa) has the kinds
  // mixed up, and converting anyway would fabricate zero masks.
  if (Boolean(expectedDisasterCols) !== (kindName === "emergency")) {
    throw new Error(
      `expectedDisasterCols=${Boolean(expectedDisasterCols)} does not match kind=${kind} (${kindName})`,
    );
  }
  const rows = parseCsv(csvText);
  const header = rows[0];
  if (!header) throw new Error(`${kindName} CSV is empty (no header row)`);
  const expected = EXPECTED_CSV_HEADERS[kindName];
  const seen = new Set();
  for (const name of header) {
    if (seen.has(name)) {
      throw new Error(`${kindName} CSV header duplicates column: ${name}`);
    }
    seen.add(name);
  }
  const missing = expected.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${kindName} CSV is missing required column(s): ${missing.join(", ")} ` +
        `(header: ${header.join(",")})`,
    );
  }
  const unexpected = header.filter((name) => !expected.includes(name));
  if (unexpected.length > 0) {
    throw new Error(
      `${kindName} CSV has unexpected column(s): ${unexpected.join(", ")} ` +
        `(upstream schema change? refusing to guess their meaning)`,
    );
  }
  const idx = (name) => header.indexOf(name);
  const iId = idx("共通ID");
  const iPrefCity = idx("都道府県名及び市町村名");
  const iName = idx("施設・場所名");
  const iAddr = idx("住所");
  const iLat = idx("緯度");
  const iLon = idx("経度");
  const iRemarks = idx("備考");
  const iAccepted = kindName === "shelter" ? idx("受入対象者") : -1;
  const iMayor = kindName === "shelter" ? idx("その他市町村長が必要と認める事項") : -1;
  const iDisaster = expectedDisasterCols ? DISASTER_COLUMNS.map(idx) : [];

  const byPref = new Map();
  let skipped = 0;
  let invalidCoordinates = 0;
  let invalidDisasterValues = 0;
  let zeroMask = 0;
  const maskBitCounts = DISASTER_COLUMNS.map(() => 0);
  // Non-blank condition counts over the rows actually published, so a
  // reviewer (and the data-update PR) can see that the condition
  // columns carried text through the conversion. null = the column
  // does not exist for this kind (not "zero stated").
  const conditionCounts = {
    remarks: 0,
    acceptedPersons: kindName === "shelter" ? 0 : null,
    mayorNotes: kindName === "shelter" ? 0 : null,
  };
  for (const [offset, r] of rows.slice(1).entries()) {
    // A short (or long) record cannot be aligned to the header: the
    // tail columns are exactly the condition fields, so padding or
    // truncating would silently turn stated conditions into blank.
    if (r.length !== header.length) {
      throw new Error(
        `${kindName} CSV record ${offset + 2} has ${r.length} fields, ` +
          `expected ${header.length} (refusing to pad or truncate)`,
      );
    }
    const lat = Number(r[iLat]);
    const lon = Number(r[iLon]);
    const split = splitPrefecture(r[iPrefCity] ?? "");
    const coordsOk =
      Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= COORDINATE_BOUNDS.latMin && lat <= COORDINATE_BOUNDS.latMax &&
      lon >= COORDINATE_BOUNDS.lonMin && lon <= COORDINATE_BOUNDS.lonMax;
    if (!coordsOk) invalidCoordinates++;
    if (!split || !coordsOk) {
      skipped++;
      continue;
    }
    let mask = 0;
    iDisaster.forEach((col, bit) => {
      const value = (r[col] ?? "").trim();
      if (value === "1") {
        mask |= 1 << bit;
        maskBitCounts[bit]++;
      } else if (value !== "" && value !== "0") {
        // e.g. the upstream marker changes from "1" to "○": count it
        // so validateSanity can fail closed instead of silently
        // producing all-zero disaster masks.
        invalidDisasterValues++;
      }
    });
    if (expectedDisasterCols && mask === 0) zeroMask++;
    const remarks = r[iRemarks];
    const acceptedPersons = kindName === "shelter" ? r[iAccepted] : null;
    const mayorNotes = kindName === "shelter" ? r[iMayor] : null;
    if (remarks.trim().length > 0) conditionCounts.remarks++;
    if (acceptedPersons !== null && acceptedPersons.trim().length > 0) {
      conditionCounts.acceptedPersons++;
    }
    if (mayorNotes !== null && mayorNotes.trim().length > 0) {
      conditionCounts.mayorNotes++;
    }
    const row = [
      kind,
      r[iName] ?? "",
      r[iAddr] ?? "",
      Math.round(lat * 1e6) / 1e6,
      Math.round(lon * 1e6) / 1e6,
      mask,
      split.municipality,
      r[iId] ?? "",
      remarks,
      acceptedPersons,
      mayorNotes,
    ];
    if (!byPref.has(split.prefecture)) byPref.set(split.prefecture, []);
    byPref.get(split.prefecture).push(row);
  }
  return {
    byPref,
    total: rows.length - 1,
    skipped,
    invalidCoordinates,
    invalidDisasterValues,
    zeroMask,
    maskBitCounts,
    conditionCounts,
  };
}

/**
 * Fail-closed sanity checks beyond "empty / >50% total drop".
 * A weekly automated update must never silently absorb an upstream
 * format change: a prefecture vanishing, a skipped-row surge,
 * out-of-range coordinates, or disaster-mask columns that stop
 * parsing as "1" all refuse the write and leave the bundled data
 * untouched for a human to review. Thresholds are set against the
 * observed bundled data (2026-12: skipped 0, zero-mask 0, every
 * prefecture >= 1,135 rows, every disaster bit >= 10,749 sites)
 * with headroom for ordinary upstream churn.
 *
 * Returns a summary (lines for logs/PR bodies + per-prefecture
 * deltas vs the existing manifest) when the data looks sane;
 * throws listing every violation otherwise.
 */
export function validateSanity({ emergency, shelter, prefectureCounts, existingManifest }) {
  const problems = [];
  const counts = {
    emergency: [...emergency.byPref.values()].reduce((a, r) => a + r.length, 0),
    shelter: [...shelter.byPref.values()].reduce((a, r) => a + r.length, 0),
  };
  for (const [label, converted, count] of [
    ["emergency", emergency, counts.emergency],
    ["shelter", shelter, counts.shelter],
  ]) {
    if (count === 0) problems.push(`${label} dataset is empty`);
    const skippedLimit = Math.max(10, Math.floor(converted.total * 0.001));
    if (converted.skipped > skippedLimit) {
      problems.push(
        `${label} skipped rows surged to ${converted.skipped} ` +
          `(limit ${skippedLimit} of ${converted.total} rows; ` +
          `invalidCoordinates=${converted.invalidCoordinates})`,
      );
    }
    if (converted.invalidDisasterValues > 0) {
      problems.push(
        `${label} disaster columns contain ${converted.invalidDisasterValues} ` +
          `values other than "1"/"0"/blank (upstream format change?)`,
      );
    }
    const before = existingManifest?.counts?.[label];
    if (typeof before === "number" && before > 0 && count < before / 2) {
      problems.push(`${label} count dropped from ${before} to ${count} (>50% drop)`);
    }
  }
  const zeroMaskLimit = Math.max(10, Math.floor(counts.emergency * 0.01));
  if (emergency.zeroMask > zeroMaskLimit) {
    problems.push(
      `emergency sites with disasterMask=0 surged to ${emergency.zeroMask} ` +
        `(limit ${zeroMaskLimit})`,
    );
  }
  emergency.maskBitCounts.forEach((bitCount, bit) => {
    if (bitCount === 0) {
      problems.push(
        `disaster column ${DISASTER_COLUMNS[bit]} has 0 designated sites ` +
          `(upstream format change?)`,
      );
    }
  });
  const deltas = [];
  for (const pref of PREFECTURES) {
    const after = prefectureCounts[pref] ?? 0;
    const before = existingManifest?.prefectureCounts?.[pref];
    if (after === 0) {
      problems.push(`prefecture ${pref} has 0 rows`);
    }
    if (typeof before === "number" && before > 0) {
      deltas.push({ prefecture: pref, before, after, delta: after - before });
      if (after < before * 0.8 && before - after > 50) {
        problems.push(
          `prefecture ${pref} dropped from ${before} to ${after} ` +
            `(>20% and >50 rows)`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `refusing to write dataset (sanity check failed):\n- ${problems.join("\n- ")}`,
    );
  }
  const changed = deltas.filter((d) => d.delta !== 0);
  const lines = [
    `sanity: emergency=${counts.emergency} shelter=${counts.shelter} ` +
      `skippedEmergency=${emergency.skipped} skippedShelter=${shelter.skipped} ` +
      `invalidCoordinates=${emergency.invalidCoordinates + shelter.invalidCoordinates}`,
    `sanity: disasterMask zero=${emergency.zeroMask} ` +
      `bitCounts=${emergency.maskBitCounts.join(",")} ` +
      `(order: ${["flood","landslide","storm-surge","earthquake","tsunami","fire","inland-flood","volcano"].join(",")})`,
    `sanity: condition non-blank emergency.remarks=${emergency.conditionCounts.remarks} ` +
      `shelter.remarks=${shelter.conditionCounts.remarks} ` +
      `shelter.acceptedPersons=${shelter.conditionCounts.acceptedPersons} ` +
      `shelter.mayorNotes=${shelter.conditionCounts.mayorNotes} ` +
      `(blank = 記載なし in the source; emergency acceptedPersons/mayorNotes are not-applicable)`,
    changed.length === 0
      ? "sanity: per-prefecture counts unchanged"
      : "sanity: per-prefecture deltas: " +
        changed
          .map((d) => `${d.prefecture} ${d.before}->${d.after} (${d.delta >= 0 ? "+" : ""}${d.delta})`)
          .join(", "),
  ];
  return { counts, deltas, lines };
}

/**
 * Manifest copy without the volatile timestamps, for change detection:
 * retrievedAt (when this generation was fetched) and updateCheck (when
 * the source was last compared, Q-04) describe the check, not the data.
 * Ignoring updateCheck matters once a written generation carries one:
 * otherwise every later no-diff check would look like a data change
 * merely because its check record is newer.
 */
export function stripRetrievedAt(manifest) {
  if (!manifest) return null;
  const { retrievedAt, updateCheck, ...rest } = manifest;
  return rest;
}

/**
 * True when two manifests describe the same data. retrievedAt and
 * updateCheck are ignored so re-running the updater against unchanged
 * upstream data is a no-op instead of producing a timestamp-only diff
 * every time.
 */
/**
 * Manifest copy carrying the record of a successful update check
 * (Q-04), separate from retrievedAt: attemptedAt is when this update
 * run started, checkedAt when the comparison against the official
 * source succeeded. The reader (@safety-kit-jp/data dataUpdateCheck)
 * fails closed to "unknown" on any malformed record, so refuse to
 * write one that could not be read back: canonical millisecond UTC
 * timestamps, checkedAt not before attemptedAt, boolean changed.
 * The input manifest is not mutated and its retrievedAt is preserved.
 */
export function withUpdateCheckRecord(manifest, { attemptedAt, checkedAt, changed }) {
  const canonical = (v) =>
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v) &&
    Number.isFinite(Date.parse(v)) &&
    new Date(Date.parse(v)).toISOString() === v;
  if (!canonical(attemptedAt) || !canonical(checkedAt)) {
    throw new Error("update-check timestamps must be canonical UTC (YYYY-MM-DDTHH:mm:ss.sssZ)");
  }
  if (Date.parse(checkedAt) < Date.parse(attemptedAt)) {
    throw new Error("update-check checkedAt precedes attemptedAt");
  }
  if (typeof changed !== "boolean") {
    throw new Error("update-check changed must be a boolean");
  }
  return {
    ...manifest,
    updateCheck: { status: "succeeded", attemptedAt, checkedAt, changed },
  };
}

export function manifestsEqualIgnoringRetrievedAt(a, b) {
  if (!a || !b) return false;
  return (
    JSON.stringify(stripRetrievedAt(a)) ===
    JSON.stringify(stripRetrievedAt(b))
  );
}

/**
 * True when the freshly converted data is identical to what is already
 * bundled: same per-prefecture file contents and same manifest (ignoring
 * retrievedAt). Used by the scheduled data-update workflow so it only
 * opens a PR for upstream differences or repairs to the bundled data.
 */
export function isDataUnchanged({
  existingManifest,
  nextManifest,
  existingFiles,
  nextFiles,
}) {
  if (!manifestsEqualIgnoringRetrievedAt(existingManifest, nextManifest)) {
    return false;
  }
  if (existingFiles.length !== nextFiles.length) return false;
  // Compare rows across generations only after validating each bundle
  // against its own manifest. Otherwise an interrupted update can leave
  // unchanged rows carrying the wrong date and be skipped indefinitely.
  const generation = (value) => typeof value === "string" ? Date.parse(value) : NaN;
  const existingDate = generation(existingManifest.retrievedAt);
  const nextDate = generation(nextManifest.retrievedAt);
  if (!Number.isFinite(existingDate) || !Number.isFinite(nextDate)) return false;
  const comparableFile = (content, date, allowLegacy) => {
    if (typeof content !== "string") return null;
    try {
      const parsed = parseJsonStrict(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      // Match the reader's compatibility with legacy files that predate
      // the embedded generation. New output must always declare it.
      if (Object.hasOwn(parsed, "retrievedAt")) {
        if (generation(parsed.retrievedAt) !== date) return null;
      } else if (!allowLegacy) {
        return null;
      }
      const { retrievedAt, ...rest } = parsed;
      return JSON.stringify(rest);
    } catch { return null; }
  };
  return existingFiles.every((content, i) => {
    const old = comparableFile(content, existingDate, true);
    return old !== null && old === comparableFile(nextFiles[i], nextDate, false);
  });
}

async function readIfExists(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function main() {
  // Parse before any download or write: a typo must not fetch data
  // or touch the bundled generation.
  const { csvOutDir } = parseUpdateDataArgs(process.argv.slice(2));
  // When this update attempt started (Q-04): recorded separately from
  // the bundled data's retrievedAt in the written manifest.
  const attemptedAt = new Date().toISOString();
  const here = dirname(fileURLToPath(import.meta.url));
  const dataDir = join(here, "..", "data");
  await mkdir(dataDir, { recursive: true });

  console.log(`downloading ${EMERGENCY_CSV_URL}`);
  const emergencyBytes = await downloadCsvBytes(EMERGENCY_CSV_URL);
  console.log(`downloading ${SHELTER_CSV_URL}`);
  const shelterBytes = await downloadCsvBytes(SHELTER_CSV_URL);
  if (csvOutDir) {
    const saved = await saveSourceCsvs(csvOutDir, {
      emergencyBytes,
      shelterBytes,
    });
    console.log(
      `source CSVs saved for verification: ${saved.emergencyPath}, ${saved.shelterPath}`,
    );
  }
  const emergencyCsv = decodeSourceCsv(emergencyBytes);
  const shelterCsv = decodeSourceCsv(shelterBytes);

  const emergency = convertCsv(emergencyCsv, 0, true);
  const shelter = convertCsv(shelterCsv, 1, false);

  const counts = {
    emergency: [...emergency.byPref.values()].reduce((a, r) => a + r.length, 0),
    shelter: [...shelter.byPref.values()].reduce((a, r) => a + r.length, 0),
    skippedEmergency: emergency.skipped,
    skippedShelter: shelter.skipped,
  };

  const existingManifestText = await readIfExists(join(dataDir, "manifest.json"));
  const existingManifest = existingManifestText
    ? parseJsonStrict(existingManifestText)
    : null;
  const prefectureCounts = {};
  for (const pref of PREFECTURES) {
    prefectureCounts[pref] =
      (emergency.byPref.get(pref)?.length ?? 0) +
      (shelter.byPref.get(pref)?.length ?? 0);
  }
  // Fail closed: never replace bundled data with an empty, shrunken,
  // or format-shifted dataset (see validateSanity). The summary
  // lines go to the log and, in CI, into the data-update PR body.
  const sanity = validateSanity({
    emergency,
    shelter,
    prefectureCounts,
    existingManifest,
  });
  for (const line of sanity.lines) console.log(line);

  const retrievedAt = new Date().toISOString();
  const nextFiles = [];
  let totalBytes = 0;
  for (let i = 0; i < PREFECTURES.length; i++) {
    const pref = PREFECTURES[i];
    const code = String(i + 1).padStart(2, "0");
    const rows = [
      ...(emergency.byPref.get(pref) ?? []),
      ...(shelter.byPref.get(pref) ?? []),
    ];
    // Embed the generation date in each file: consumers cache files
    // independently of the manifest, and freshness must travel with
    // the data actually searched.
    const json = JSON.stringify({
      prefecture: pref, code, retrievedAt, rowFormatVersion: 2, rows,
    });
    totalBytes += Buffer.byteLength(json);
    nextFiles.push(json);
  }

  const manifest = {
    source: {
      name: "国土地理院 指定緊急避難場所・指定避難所データ",
      publicPageUrl: PUBLIC_PAGE_URL,
      emergencyCsvUrl: EMERGENCY_CSV_URL,
      shelterCsvUrl: SHELTER_CSV_URL,
      attribution:
        "出典：国土地理院 指定緊急避難場所・指定避難所データ（https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html）をもとに safety-kit-jp が加工して作成",
      licenseNote:
        "国土地理院コンテンツ利用規約に基づき、出典を明記して利用。編集・加工した旨も明記すること。",
    },
    retrievedAt,
    counts,
    prefectureCounts,
    rowFormatVersion: 2,
    rowFormat:
      "[kind(0=指定緊急避難場所,1=指定避難所), name, address, lat, lon, disasterMask, municipality, commonId, " +
      "remarks(備考), acceptedPersons(受入対象者, 指定避難所のみ・他はnull), " +
      "mayorNotes(その他市町村長が必要と認める事項, 指定避難所のみ・他はnull)] " +
      "条件3列は出典CSVの原文（空文字=原票空欄・記載なし、null=制度上項目なし）",
    disasterMaskOrder: [
      "flood","landslide","storm-surge","earthquake","tsunami","fire","inland-flood","volcano",
    ],
  };

  const existingFiles = [];
  for (let i = 0; i < PREFECTURES.length; i++) {
    const code = String(i + 1).padStart(2, "0");
    existingFiles.push(await readIfExists(join(dataDir, `${code}.json`)));
  }

  if (
    isDataUnchanged({
      existingManifest,
      nextManifest: manifest,
      existingFiles,
      nextFiles,
    })
  ) {
    console.log(
      `no changes: emergency=${counts.emergency} shelter=${counts.shelter} ` +
        `(bundled data already matches upstream; retrievedAt left as ${existingManifest.retrievedAt})`,
    );
    // The check succeeded, but persisting that fact on a no-diff run
    // would dirty the bundled manifest every week and force a
    // timestamp-only data PR (D2 forbids those); where an unchanged
    // or failed check is recorded is still open (Q-04). The weekly
    // workflow summary carries this run's success meanwhile.
    console.log(
      `update check succeeded at ${retrievedAt} (attempted ${attemptedAt}, no diff; ` +
        "success record not persisted in the bundled manifest on a no-diff run)",
    );
    printFooter(existingManifest.retrievedAt);
    return;
  }

  for (let i = 0; i < PREFECTURES.length; i++) {
    const code = String(i + 1).padStart(2, "0");
    await writeFile(join(dataDir, `${code}.json`), nextFiles[i]);
  }
  // A changed generation is written anyway, so it can carry the
  // successful-check record at no extra diff cost (Q-04 slice 3).
  const writtenManifest = withUpdateCheckRecord(manifest, {
    attemptedAt,
    checkedAt: retrievedAt,
    changed: true,
  });
  await writeFile(
    join(dataDir, "manifest.json"),
    JSON.stringify(writtenManifest, null, 2) + "\n",
  );

  console.log(
    `done: emergency=${counts.emergency} shelter=${counts.shelter} ` +
      `skipped=${emergency.skipped + shelter.skipped} dataBytes=${totalBytes}`,
  );
  printFooter(manifest.retrievedAt);
}

// Only run when invoked directly, so tests can import the helpers above
// without triggering a download.
const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((e) => {
    console.error(`update-data failed: ${e.message}`);
    // Error path carries the same attribution as success: the source
    // that was attempted, the attempt time, and the disclaimer.
    console.error(
      `出典: 国土地理院 指定緊急避難場所・指定避難所データ ${PUBLIC_PAGE_URL}`,
    );
    console.error(`取得試行時刻: ${new Date().toISOString()}`);
    console.error(`※ ${GENERAL_DISCLAIMER}`);
    process.exit(1);
  });
}
