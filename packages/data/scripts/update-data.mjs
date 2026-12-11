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
 * Row format (array rows to save size):
 *   [kind, name, address, lat, lon, disasterMask, municipality, commonId]
 *   kind: 0 = 指定緊急避難場所 (emergency), 1 = 指定避難所 (shelter)
 *   disasterMask bits (emergency sites only):
 *     1 flood 洪水 / 2 landslide 崖崩れ・土石流・地滑り / 4 storm-surge 高潮
 *     8 earthquake 地震 / 16 tsunami 津波 / 32 fire 大規模な火事
 *     64 inland-flood 内水氾濫 / 128 volcano 火山現象
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

/** Minimal RFC 4180 CSV parser (handles quoted fields with commas/newlines). */
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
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

/** Read a response body as text with a hard byte cap (streaming). */
export async function readBoundedText(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel?.().catch(() => undefined);
    throw new Error(
      `response body exceeded ${maxBytes} bytes (declared content-length ${declared})`,
    );
  }
  if (!res.body?.getReader) {
    // Hand-built mocks / non-streaming responses: still enforce cap.
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`response body exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`response body exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export async function downloadCsv(url, fetchImpl = fetch) {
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
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  return await readBoundedText(res, MAX_CSV_BYTES);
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
  const rows = parseCsv(csvText);
  const header = rows[0];
  const idx = (name) => {
    const i = header.indexOf(name);
    if (i === -1) throw new Error(`expected column not found: ${name} (header: ${header.join(",")})`);
    return i;
  };
  const iId = idx("共通ID");
  const iPrefCity = idx("都道府県名及び市町村名");
  const iName = idx("施設・場所名");
  const iAddr = idx("住所");
  const iLat = idx("緯度");
  const iLon = idx("経度");
  const iDisaster = expectedDisasterCols ? DISASTER_COLUMNS.map(idx) : [];

  const byPref = new Map();
  let skipped = 0;
  let invalidCoordinates = 0;
  let invalidDisasterValues = 0;
  let zeroMask = 0;
  const maskBitCounts = DISASTER_COLUMNS.map(() => 0);
  for (const r of rows.slice(1)) {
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
    const row = [
      kind,
      r[iName] ?? "",
      r[iAddr] ?? "",
      Math.round(lat * 1e6) / 1e6,
      Math.round(lon * 1e6) / 1e6,
      mask,
      split.municipality,
      r[iId] ?? "",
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
    changed.length === 0
      ? "sanity: per-prefecture counts unchanged"
      : "sanity: per-prefecture deltas: " +
        changed
          .map((d) => `${d.prefecture} ${d.before}->${d.after} (${d.delta >= 0 ? "+" : ""}${d.delta})`)
          .join(", "),
  ];
  return { counts, deltas, lines };
}

/** Manifest copy without the retrieval timestamp, for change detection. */
export function stripRetrievedAt(manifest) {
  if (!manifest) return null;
  const { retrievedAt, ...rest } = manifest;
  return rest;
}

/**
 * True when two manifests describe the same data. retrievedAt is ignored
 * so re-running the updater against unchanged upstream data is a no-op
 * instead of producing a timestamp-only diff every time.
 */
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
      const parsed = JSON.parse(content);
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
  const here = dirname(fileURLToPath(import.meta.url));
  const dataDir = join(here, "..", "data");
  await mkdir(dataDir, { recursive: true });

  console.log(`downloading ${EMERGENCY_CSV_URL}`);
  const emergencyCsv = await downloadCsv(EMERGENCY_CSV_URL);
  console.log(`downloading ${SHELTER_CSV_URL}`);
  const shelterCsv = await downloadCsv(SHELTER_CSV_URL);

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
    ? JSON.parse(existingManifestText)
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
    const json = JSON.stringify({ prefecture: pref, code, retrievedAt, rows });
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
    rowFormat:
      "[kind(0=指定緊急避難場所,1=指定避難所), name, address, lat, lon, disasterMask, municipality, commonId]",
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
    printFooter(existingManifest.retrievedAt);
    return;
  }

  for (let i = 0; i < PREFECTURES.length; i++) {
    const code = String(i + 1).padStart(2, "0");
    await writeFile(join(dataDir, `${code}.json`), nextFiles[i]);
  }
  await writeFile(join(dataDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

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
