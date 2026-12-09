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

export async function downloadCsv(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    headers: {
      "user-agent":
        "safety-kit-jp/0.1 data updater (+https://github.com/git-ksk/safety-kit-jp)",
    },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  return await res.text();
}

function splitPrefecture(prefAndCity) {
  for (const pref of PREFECTURES) {
    if (prefAndCity.startsWith(pref)) {
      return { prefecture: pref, municipality: prefAndCity.slice(pref.length) };
    }
  }
  return null;
}

function convert(csvText, kind, expectedDisasterCols) {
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
  for (const r of rows.slice(1)) {
    const lat = Number(r[iLat]);
    const lon = Number(r[iLon]);
    const split = splitPrefecture(r[iPrefCity] ?? "");
    if (!split || !Number.isFinite(lat) || !Number.isFinite(lon) || lat === 0 || lon === 0) {
      skipped++;
      continue;
    }
    let mask = 0;
    iDisaster.forEach((col, bit) => {
      if ((r[col] ?? "").trim() === "1") mask |= 1 << bit;
    });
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
  return { byPref, total: rows.length - 1, skipped };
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
 * opens a PR when the official data actually changed.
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
  // Per-prefecture files embed retrievedAt; ignore it like the
  // manifest's, or every run would look like a data change.
  const stripFileDate = (content) => {
    if (typeof content !== "string") return content;
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object" && "retrievedAt" in parsed) {
        const { retrievedAt, ...rest } = parsed;
        return JSON.stringify(rest);
      }
    } catch { /* fall through to raw comparison */ }
    return content;
  };
  return existingFiles.every(
    (content, i) => stripFileDate(content) === stripFileDate(nextFiles[i]),
  );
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

  const emergency = convert(emergencyCsv, 0, true);
  const shelter = convert(shelterCsv, 1, false);

  const counts = {
    emergency: [...emergency.byPref.values()].reduce((a, r) => a + r.length, 0),
    shelter: [...shelter.byPref.values()].reduce((a, r) => a + r.length, 0),
    skippedEmergency: emergency.skipped,
    skippedShelter: shelter.skipped,
  };

  // Fail closed: never replace bundled data with an empty or drastically
  // shrunken dataset, which would indicate an upstream format change or a
  // partial download rather than a real change.
  if (counts.emergency === 0 || counts.shelter === 0) {
    throw new Error(
      `refusing to write empty dataset (emergency=${counts.emergency} shelter=${counts.shelter})`,
    );
  }
  const existingManifestText = await readIfExists(join(dataDir, "manifest.json"));
  const existingManifest = existingManifestText
    ? JSON.parse(existingManifestText)
    : null;
  if (existingManifest?.counts) {
    for (const key of ["emergency", "shelter"]) {
      const before = existingManifest.counts[key];
      if (typeof before === "number" && before > 0 && counts[key] < before / 2) {
        throw new Error(
          `refusing to write dataset: ${key} count dropped from ${before} to ${counts[key]} (>50% drop)`,
        );
      }
    }
  }

  const retrievedAt = new Date().toISOString();
  const prefectureCounts = {};
  const nextFiles = [];
  let totalBytes = 0;
  for (let i = 0; i < PREFECTURES.length; i++) {
    const pref = PREFECTURES[i];
    const code = String(i + 1).padStart(2, "0");
    const rows = [
      ...(emergency.byPref.get(pref) ?? []),
      ...(shelter.byPref.get(pref) ?? []),
    ];
    prefectureCounts[pref] = rows.length;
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
