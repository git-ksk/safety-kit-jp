import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { err, ok, type Result, type SourceInfo } from "@safety-kit-jp/core";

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

/** Attribution for the bundled shelter dataset, also on error results. */
export const SHELTER_DATA_SOURCE_NAME =
  "国土地理院 指定緊急避難場所・指定避難所データ";

function bundledSource(url: string): SourceInfo {
  return {
    name: SHELTER_DATA_SOURCE_NAME,
    url,
    // Attempt time: the bundled data itself was not read on an error
    // path, so this must not be presented as the data's retrieval date.
    retrievedAt: new Date().toISOString(),
  };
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
      bundledSource(path),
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
    return err(
      "io",
      `failed to read manifest: ${(e as Error).message}`,
      bundledSource(path),
    );
  }
}

export function loadPrefectureRows(
  code: string,
  dataDir: string = getDataDir(),
): Result<{ prefecture: string; rows: ShelterRow[] }> {
  const path = join(dataDir, `${code}.json`);
  if (!existsSync(path)) {
    return err(
      "not-found",
      `prefecture data file not found: ${path}`,
      bundledSource(path),
    );
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return ok(
      { prefecture: parsed.prefecture, rows: parsed.rows as ShelterRow[] },
      { name: SHELTER_DATA_SOURCE_NAME, url: path, retrievedAt: "" },
    );
  } catch (e) {
    return err(
      "io",
      `failed to read ${path}: ${(e as Error).message}`,
      bundledSource(path),
    );
  }
}

/**
 * Pet-accompaniment （ペット同行避難） overlay.
 *
 * There is no official unified national dataset of per-shelter pet
 * acceptance (checked 2026-12-09): the GSI shelter CSVs bundled here have
 * no pet field, the Ministry of the Environment guideline
 * （人とペットの災害対策ガイドライン） is guidance, not data, and the
 * Digital Agency GIF data model defines a ペットの同行避難可否 field but
 * no populated national dataset was found. Acceptance is decided and
 * published municipality by municipality, so this overlay
 * (data/pet-status.json) collects sourced records one by one.
 *
 * Fail-closed rules:
 * - Only "allowed" / "not-allowed" records backed by an official source
 *   (name + URL + retrieval date) are stored. "unknown" is never stored;
 *   it is the derived status of every shelter with no matching record.
 *   Unknown must never be presented as allowed OR as not-allowed.
 * - Matching prefers the 全国共通避難所・避難場所ID (commonId). Without
 *   it, a record matches only on exact name + coordinates within 0.5 km.
 * - If matching records disagree, the status is "unknown", not a guess.
 * - A malformed overlay file is an error, never silently treated as
 *   "no data" (a missing file, e.g. a custom dataDir, is empty/unknown).
 */
export type PetAccompanimentStatus = "allowed" | "not-allowed" | "unknown";

export interface PetStatusSource {
  /** Official source name, e.g. 松戸市「風水害時の避難所開設基準について」 */
  name: string;
  url: string;
  /** Date the source page/document was last updated, if stated (YYYY-MM-DD) */
  updatedAt?: string;
  /** Date we verified the record against the source (YYYY-MM-DD) */
  retrievedAt: string;
}

export interface PetStatusRecord {
  /** 全国共通避難所・避難場所ID of the bundled shelter row (preferred key) */
  commonId?: string;
  /** Facility name as in the bundled dataset */
  name: string;
  prefecture?: string;
  municipality?: string;
  lat?: number;
  lon?: number;
  status: "allowed" | "not-allowed";
  /** Scope/conditions exactly as the source states them （風水害時のみ等） */
  note?: string;
  source: PetStatusSource;
}

export interface PetStatusOverlay {
  version: 1;
  records: PetStatusRecord[];
}

export interface PetAccompaniment {
  status: PetAccompanimentStatus;
  /** Present only when status is sourced (allowed / not-allowed) */
  source?: PetStatusSource;
  note?: string;
}

const PET_UNKNOWN: PetAccompaniment = { status: "unknown" };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Validate a parsed pet-status.json. Any defect is a parse error. */
export function parsePetStatusOverlay(parsed: unknown): Result<PetStatusOverlay> {
  const bad = (msg: string) => err<PetStatusOverlay>("parse", `pet-status.json: ${msg}`);
  if (typeof parsed !== "object" || parsed === null) return bad("not an object");
  const o = parsed as Record<string, unknown>;
  if (o.version !== 1) return bad(`unsupported version: ${String(o.version)}`);
  if (!Array.isArray(o.records)) return bad("records must be an array");
  const seenCommonIds = new Set<string>();
  for (const [i, raw] of o.records.entries()) {
    const at = `records[${i}]`;
    if (typeof raw !== "object" || raw === null) return bad(`${at} is not an object`);
    const r = raw as Record<string, unknown>;
    if (!isNonEmptyString(r.name)) return bad(`${at}.name must be a non-empty string`);
    if (r.status !== "allowed" && r.status !== "not-allowed") {
      return bad(`${at}.status must be "allowed" or "not-allowed" (unknown is derived, never stored)`);
    }
    const hasId = isNonEmptyString(r.commonId);
    const hasCoords =
      typeof r.lat === "number" && Number.isFinite(r.lat) && r.lat >= -90 && r.lat <= 90 &&
      typeof r.lon === "number" && Number.isFinite(r.lon) && r.lon >= -180 && r.lon <= 180;
    if (!hasId && !hasCoords) {
      return bad(`${at} needs a commonId or valid lat/lon to match a shelter`);
    }
    if (hasId) {
      if (seenCommonIds.has(r.commonId as string)) {
        return bad(`duplicate commonId: ${r.commonId as string}`);
      }
      seenCommonIds.add(r.commonId as string);
    }
    const src = r.source as Record<string, unknown> | undefined;
    if (
      typeof src !== "object" || src === null ||
      !isNonEmptyString(src.name) ||
      !isNonEmptyString(src.url) || !/^https?:\/\//.test(src.url) ||
      !isNonEmptyString(src.retrievedAt) ||
      Number.isNaN(Date.parse(src.retrievedAt))
    ) {
      return bad(`${at}.source needs name, http(s) url and a valid retrievedAt date`);
    }
  }
  return ok(
    { version: 1, records: o.records as PetStatusRecord[] },
    { name: "ペット同行可否オーバーレイ", url: "pet-status.json", retrievedAt: "" },
  );
}

export function loadPetStatus(
  dataDir: string = getDataDir(),
): Result<PetStatusOverlay> {
  const path = join(dataDir, "pet-status.json");
  if (!existsSync(path)) {
    // No overlay bundled (e.g. custom dataDir): every shelter is unknown.
    return ok(
      { version: 1, records: [] },
      { name: "ペット同行可否オーバーレイ（未収録）", url: path, retrievedAt: "" },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return err("parse", `failed to parse ${path}: ${(e as Error).message}`, {
      name: "ペット同行可否オーバーレイ",
      url: path,
      retrievedAt: new Date().toISOString(),
    });
  }
  const res = parsePetStatusOverlay(parsed);
  if (!res.ok) {
    return {
      ...res,
      source: {
        name: "ペット同行可否オーバーレイ",
        url: path,
        retrievedAt: new Date().toISOString(),
      },
    };
  }
  return ok(res.data, { ...res.source, url: path });
}

/**
 * Resolve one shelter's pet-accompaniment status from overlay records.
 * No match, or disagreeing matches, yields explicit "unknown".
 */
export function petStatusForShelter(
  shelter: { commonId: string; name: string; lat: number; lon: number },
  records: PetStatusRecord[],
): PetAccompaniment {
  let matches = shelter.commonId
    ? records.filter((r) => r.commonId === shelter.commonId)
    : [];
  if (matches.length === 0) {
    matches = records.filter((r) => {
      if (r.commonId || r.name !== shelter.name) return false;
      if (typeof r.lat !== "number" || typeof r.lon !== "number") return false;
      const dKm = Math.hypot(
        (r.lat - shelter.lat) * 111.0,
        (r.lon - shelter.lon) * 91.0,
      );
      return dKm <= 0.5;
    });
  }
  if (matches.length === 0) return PET_UNKNOWN;
  if (new Set(matches.map((m) => m.status)).size > 1) return PET_UNKNOWN;
  const m = matches[0];
  return { status: m.status, source: m.source, note: m.note };
}
