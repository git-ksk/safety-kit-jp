/**
 * Shared types for safety-kit-jp.
 *
 * Design rule (fail-closed): every fetch returns a discriminated Result.
 * On failure we return { ok: false, error } and never fabricate data.
 * On success we always carry source attribution + timestamps so callers
 * can show how fresh the data is.
 */

export interface SourceInfo {
  /** Human-readable source name, e.g. "気象庁" */
  name: string;
  /** URL the data came from */
  url: string;
  /** ISO 8601 timestamp of when we retrieved the data */
  retrievedAt: string;
  /** ISO 8601 timestamp of when the source published the data, if known */
  publishedAt?: string;
}

export interface FetchError {
  kind: "network" | "http" | "parse" | "not-found" | "invalid-input" | "io";
  message: string;
}

export type Result<T> =
  | { ok: true; data: T; source: SourceInfo }
  | { ok: false; error: FetchError };

export function ok<T>(data: T, source: SourceInfo): Result<T> {
  return { ok: true, data, source };
}

export function err<T>(kind: FetchError["kind"], message: string): Result<T> {
  return { ok: false, error: { kind, message } };
}

/**
 * Disaster categories used by 指定緊急避難場所 (designated emergency
 * evacuation sites). Mapping to the source CSV columns of the GSI
 * (国土地理院) dataset:
 *   flood        -> 洪水
 *   landslide    -> 崖崩れ、土石流及び地滑り
 *   storm-surge  -> 高潮
 *   earthquake   -> 地震
 *   tsunami      -> 津波
 *   fire         -> 大規模な火事
 *   inland-flood -> 内水氾濫
 *   volcano      -> 火山現象
 */
export const DISASTER_TYPES = [
  "flood",
  "landslide",
  "storm-surge",
  "earthquake",
  "tsunami",
  "fire",
  "inland-flood",
  "volcano",
] as const;

export type DisasterType = (typeof DISASTER_TYPES)[number];

/** Bit positions in the bundled shelter dataset mask, same order as DISASTER_TYPES. */
export const DISASTER_TYPE_BIT: Record<DisasterType, number> = {
  flood: 1 << 0,
  landslide: 1 << 1,
  "storm-surge": 1 << 2,
  earthquake: 1 << 3,
  tsunami: 1 << 4,
  fire: 1 << 5,
  "inland-flood": 1 << 6,
  volcano: 1 << 7,
};

export function disasterTypesFromMask(mask: number): DisasterType[] {
  return DISASTER_TYPES.filter((t) => (mask & DISASTER_TYPE_BIT[t]) !== 0);
}

export type ShelterKind = "emergency" | "shelter";

export interface ShelterRecord {
  kind: ShelterKind;
  name: string;
  address: string;
  lat: number;
  lon: number;
  /** Disaster types this site is designated for (emergency sites only; [] for shelters) */
  disasterTypes: DisasterType[];
  prefecture: string;
  municipality: string;
  /** 全国共通避難所・避難場所ID */
  commonId: string;
}

export type FetchFn = typeof fetch;

export async function fetchText(
  url: string,
  fetchFn: FetchFn,
): Promise<Result<string>> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { "user-agent": "safety-kit-jp/0.1 (+https://github.com/)" },
    });
  } catch (e) {
    return err("network", `failed to fetch ${url}: ${(e as Error).message}`);
  }
  if (!res.ok) {
    return err("http", `HTTP ${res.status} fetching ${url}`);
  }
  try {
    const text = await res.text();
    return ok(text, {
      name: "",
      url,
      retrievedAt: new Date().toISOString(),
    });
  } catch (e) {
    return err("network", `failed to read body of ${url}: ${(e as Error).message}`);
  }
}
