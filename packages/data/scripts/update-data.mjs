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
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SHELTER_CSV_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_1.csv";
const EMERGENCY_CSV_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/defaultFtpData/csv/mergeFromCity_2.csv";
const PUBLIC_PAGE_URL =
  "https://hinanmap.gsi.go.jp/hinanjocp/hinanbasho/koukaidate.html";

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

async function downloadCsv(url) {
  const res = await fetch(url, {
    headers: { "user-agent": "safety-kit-jp/0.1 data updater" },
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

  const prefectureCounts = {};
  let totalBytes = 0;
  for (let i = 0; i < PREFECTURES.length; i++) {
    const pref = PREFECTURES[i];
    const code = String(i + 1).padStart(2, "0");
    const rows = [
      ...(emergency.byPref.get(pref) ?? []),
      ...(shelter.byPref.get(pref) ?? []),
    ];
    prefectureCounts[pref] = rows.length;
    const json = JSON.stringify({ prefecture: pref, code, rows });
    totalBytes += Buffer.byteLength(json);
    await writeFile(join(dataDir, `${code}.json`), json);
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
    retrievedAt: new Date().toISOString(),
    counts: {
      emergency: [...emergency.byPref.values()].reduce((a, r) => a + r.length, 0),
      shelter: [...shelter.byPref.values()].reduce((a, r) => a + r.length, 0),
      skippedEmergency: emergency.skipped,
      skippedShelter: shelter.skipped,
    },
    prefectureCounts,
    rowFormat:
      "[kind(0=指定緊急避難場所,1=指定避難所), name, address, lat, lon, disasterMask, municipality, commonId]",
    disasterMaskOrder: [
      "flood","landslide","storm-surge","earthquake","tsunami","fire","inland-flood","volcano",
    ],
  };
  await writeFile(join(dataDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  console.log(
    `done: emergency=${manifest.counts.emergency} shelter=${manifest.counts.shelter} ` +
      `skipped=${emergency.skipped + shelter.skipped} dataBytes=${totalBytes}`,
  );
}

main().catch((e) => {
  console.error(`update-data failed: ${e.message}`);
  process.exit(1);
});
