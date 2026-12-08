import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { err, ok, type Result } from "@safety-kit-jp/core";

/**
 * Bundled shelter dataset (offline-first).
 * Data files live in ../data/<JIS prefecture code>.json and are generated
 * by scripts/update-data.mjs from the official GSI datasets.
 * See manifest.json for source, retrieval date and record counts.
 */

export const PREFECTURES: { code: string; name: string }[] = [
  "北海道","青森県","岩手県","宮城県","秋田県","山形県","福島県","茨城県","栃木県","群馬県",
  "埼玉県","千葉県","東京都","神奈川県","新潟県","富山県","石川県","福井県","山梨県","長野県",
  "岐阜県","静岡県","愛知県","三重県","滋賀県","京都府","大阪府","兵庫県","奈良県","和歌山県",
  "鳥取県","島根県","岡山県","広島県","山口県","徳島県","香川県","愛媛県","高知県","福岡県",
  "佐賀県","長崎県","熊本県","大分県","宮崎県","鹿児島県","沖縄県",
].map((name, i) => ({ code: String(i + 1).padStart(2, "0"), name }));

/** [kind(0=emergency,1=shelter), name, address, lat, lon, disasterMask, municipality, commonId] */
export type ShelterRow = [number, string, string, number, number, number, string, string];

export interface DataManifest {
  source: {
    name: string;
    publicPageUrl: string;
    emergencyCsvUrl: string;
    shelterCsvUrl: string;
    attribution: string;
    licenseNote: string;
  };
  retrievedAt: string;
  counts: {
    emergency: number;
    shelter: number;
    skippedEmergency: number;
    skippedShelter: number;
  };
  prefectureCounts: Record<string, number>;
  rowFormat: string;
  disasterMaskOrder: string[];
}

export function getDataDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "data");
}

export function loadManifest(dataDir: string = getDataDir()): Result<DataManifest> {
  const path = join(dataDir, "manifest.json");
  if (!existsSync(path)) {
    return err(
      "not-found",
      `bundled shelter data not found at ${path}. Run update-data first.`,
    );
  }
  try {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as DataManifest;
    return ok(manifest, {
      name: manifest.source.name,
      url: manifest.source.publicPageUrl,
      retrievedAt: manifest.retrievedAt,
    });
  } catch (e) {
    return err("io", `failed to read manifest: ${(e as Error).message}`);
  }
}

export function loadPrefectureRows(
  code: string,
  dataDir: string = getDataDir(),
): Result<{ prefecture: string; rows: ShelterRow[] }> {
  const path = join(dataDir, `${code}.json`);
  if (!existsSync(path)) {
    return err("not-found", `prefecture data file not found: ${path}`);
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return ok(
      { prefecture: parsed.prefecture, rows: parsed.rows as ShelterRow[] },
      { name: "国土地理院 指定緊急避難場所・指定避難所データ", url: path, retrievedAt: "" },
    );
  } catch (e) {
    return err("io", `failed to read ${path}: ${(e as Error).message}`);
  }
}
