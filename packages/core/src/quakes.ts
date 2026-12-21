import {
  err,
  fetchText,
  isOptionsObject,
  ok,
  withErrorSource,
  type FetchFn,
  type Result,
  type SourceInfo,
} from "./types.js";
import { parseJsonStrict } from "./json-text.js";

/**
 * Recent earthquakes via the P2P地震情報 API.
 * https://api.p2pquake.net/v2/jma/quake
 * Rate limit: 10 requests/minute — we make a single request per call.
 */

export const P2P_QUAKE_URL = "https://api.p2pquake.net/v2/jma/quake";

/**
 * P2P scale values for known intensities (10=震度1 ... 70=震度7).
 * The only other value the API reports is -1 (震度不明, e.g. a
 * ScalePrompt first report); anything else is schema drift.
 */
export const QUAKE_SCALES = [10, 20, 30, 40, 45, 50, 55, 60, 70] as const;

/** P2P maxScale value meaning the intensity is not yet known. */
const UNKNOWN_MAX_SCALE = -1;

/**
 * Report kinds (issue.type) in the P2P JSON API v2 specification.
 * One earthquake normally produces a sequence of reports: 震度速報
 * (ScalePrompt, intensity only, hypocenter unknown), then 震源に
 * 関する情報 (Destination, hypocenter only, maxScale -1), then
 * 各地の震度に関する情報 (DetailScale). Foreign is 遠地地震に
 * 関する情報 and may also repeat for one event. Verified against
 * the official specification and the live feed on 2026-12-17.
 */
export const QUAKE_ISSUE_TYPES = [
  "ScalePrompt",
  "Destination",
  "ScaleAndDestination",
  "DetailScale",
  "Foreign",
  "Other",
] as const;
export type QuakeIssueType = (typeof QUAKE_ISSUE_TYPES)[number];

/** Correction kinds (issue.correct) in the P2P specification. */
export const QUAKE_CORRECT_KINDS = [
  "None",
  "Unknown",
  "ScaleOnly",
  "DestinationOnly",
  "ScaleAndDestination",
] as const;
export type QuakeCorrectKind = (typeof QUAKE_CORRECT_KINDS)[number];

/**
 * Domestic tsunami assessments (earthquake.domesticTsunami) in the
 * P2P specification: None / Unknown / Checking / NonEffective /
 * Watch / Warning. "Warning" means a tsunami forecast of unknown
 * category, not proof of a current warning or advisory. Anything else is schema drift, not an assessment:
 * it must never be read as "None" (no tsunami concern).
 */
export const QUAKE_TSUNAMI_KINDS = [
  "None",
  "Unknown",
  "Checking",
  "NonEffective",
  "Watch",
  "Warning",
] as const;
export type QuakeTsunamiKind = (typeof QUAKE_TSUNAMI_KINDS)[number];

/**
 * Overseas tsunami assessments (earthquake.foreignTsunami) in the
 * P2P specification. This is a separate axis from domesticTsunami:
 * a report can say "None" domestically while a tsunami is possible
 * overseas (typical for a Foreign report), so dropping it would let
 * the domestic value read as a global all-clear. Anything outside
 * this enum is schema drift and reads as unknown, never "None".
 */
export const QUAKE_FOREIGN_TSUNAMI_KINDS = [
  "None",
  "Unknown",
  "Checking",
  "NonEffectiveNearby",
  "WarningNearby",
  "WarningPacific",
  "WarningPacificWide",
  "WarningIndian",
  "WarningIndianWide",
  "Potential",
] as const;
export type QuakeForeignTsunamiKind =
  (typeof QUAKE_FOREIGN_TSUNAMI_KINDS)[number];

export interface Quake {
  /** ISO 8601-ish occurrence time as reported by the API */
  time: string;
  hypocenterName?: string;
  magnitude?: number;
  depthKm?: number;
  lat?: number;
  lon?: number;
  /** P2P scale value: -1=不明, 10=震度1 ... 45=震度5弱, 50=震度5強, 55=震度6弱, 60=震度6強, 70=震度7 */
  maxScale: number;
  /** Human label, e.g. 震度5弱 */
  maxScaleLabel: string;
  /**
   * Domestic tsunami assessment (earthquake.domesticTsunami), only
   * when it is one of QUAKE_TSUNAMI_KINDS. It is report-specific and
   * neither a current status nor an overseas assessment. Undefined means unknown
   * or unrecognized — never "no tsunami concern".
   */
  tsunami?: string;
  /**
   * Overseas tsunami assessment (earthquake.foreignTsunami), only
   * when it is one of QUAKE_FOREIGN_TSUNAMI_KINDS. Report-specific,
   * like tsunami; undefined means unknown or unrecognized — never
   * "no tsunami concern" overseas, and it says nothing about Japan.
   */
  foreignTsunami?: string;
  /**
   * Kind of this report (issue.type), if recognized. A missing hypocenter
   * is not a reported location.
   */
  issueType?: QuakeIssueType;
  /** Issue time of this report (issue.time). */
  issuedAt?: string;
  /** Correction kind of this report (issue.correct). */
  correct?: QuakeCorrectKind;
}

const SCALE_LABELS: Record<number, string> = {
  10: "震度1",
  20: "震度2",
  30: "震度3",
  40: "震度4",
  45: "震度5弱",
  50: "震度5強",
  55: "震度6弱",
  60: "震度6強",
  70: "震度7",
};

export function scaleLabel(scale: number): string {
  if (scale === UNKNOWN_MAX_SCALE) return "震度不明";
  return SCALE_LABELS[scale] ?? `震度不明(${scale})`;
}

/**
 * True only for a real calendar date/time in the API's
 * YYYY/MM/DD HH:MM:SS form (leap days included; 24:00:00 and
 * 2026/02/30 are not real).
 */
function parseQuakeTime(time: string): number | null {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return d.getTime() - 9 * 60 * 60_000;
}

type QuakeFreshnessUnknownReason =
  | "no-quakes"
  | "invalid-quake-time"
  | "invalid-retrieved-at"
  | "future-quake-time";

/** Age of the newest occurrence within the returned list, not the age of its
 * report, of upstream data generally, or an assessment of current safety. */
export function quakesFreshness(
  quakes: readonly Pick<Quake, "time">[],
  retrievedAt: string,
): {
  newestQuakeTime: string | null;
  retrievedAt: string;
  freshness: "known" | "unknown";
  freshnessUnknownReason?: QuakeFreshnessUnknownReason;
  ageAtRetrievalMinutes: number | null;
  stale: boolean | null;
} {
  const unknown = (reason: QuakeFreshnessUnknownReason, newestQuakeTime: string | null) => ({
    newestQuakeTime,
    retrievedAt,
    freshness: "unknown" as const,
    freshnessUnknownReason: reason,
    ageAtRetrievalMinutes: null,
    stale: null,
  });
  if (!quakes.length) return unknown("no-quakes", null);
  let newestMs = -Infinity;
  let newestTime: string | null = null;
  for (const quake of quakes) {
    const ms = parseQuakeTime(quake.time);
    if (ms === null) return unknown("invalid-quake-time", null);
    if (ms > newestMs) {
      newestMs = ms;
      newestTime = quake.time;
    }
  }
  const retrievedMs = Date.parse(retrievedAt);
  if (!Number.isFinite(retrievedMs)) return unknown("invalid-retrieved-at", newestTime);
  if (newestMs > retrievedMs) return unknown("future-quake-time", newestTime);
  const ageMs = retrievedMs - newestMs;
  return {
    newestQuakeTime: newestTime,
    retrievedAt,
    freshness: "known",
    ageAtRetrievalMinutes: Math.floor(ageMs / 60_000),
    stale: ageMs > 24 * 60 * 60_000,
  };
}

// Core retains the trimmed upstream name for report identity. Apply
// this single-line display policy only when projecting a report for
// user-facing text or its CLI/MCP JSON equivalents.
const HYPOCENTER_NAME_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;

/**
 * Omit a display-unsafe hypocenter name without hiding the report or
 * mutating the source data. Do not use this projection for identity.
 */
export function quakeForDisplay(quake: Quake): Quake {
  if (quake.hypocenterName === undefined || !HYPOCENTER_NAME_CONTROLS.test(quake.hypocenterName)) return quake;
  const { hypocenterName: _name, ...display } = quake;
  return display;
}

/** Parse the P2P地震情報 quake response JSON. Exported for tests. */
export function parseQuakes(jsonText: string, sourceUrl: string): Result<Quake[]> {
  const source: SourceInfo = {
    name: "P2P地震情報",
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  let doc: unknown;
  try {
    doc = parseJsonStrict(jsonText);
  } catch (e) {
    return err(
      "parse",
      `failed to parse P2P quake JSON: ${(e as Error).message}`,
      source,
    );
  }
  if (!Array.isArray(doc)) {
    return err("parse", "P2P quake response was not an array", source);
  }
  const reports: Quake[] = [];
  for (const item of doc as any[]) {
    const eq = item?.earthquake;
    if (
      !eq ||
      typeof eq.maxScale !== "number" ||
      (eq.maxScale !== UNKNOWN_MAX_SCALE &&
        !(QUAKE_SCALES as readonly number[]).includes(eq.maxScale))
    ) {
      // This endpoint returns quake entries only, so an entry without a
      // valid maxScale means schema drift. Dropping it silently would
      // present an incomplete list as complete (worst case: an empty ok
      // that reads as "no earthquakes"), so fail closed instead.
      // The P2P scale domain is discrete: -1 (unknown, e.g. a
      // ScalePrompt first report) or one of QUAKE_SCALES. In-between
      // integers (0, 35, 46, 65, ...) have no intensity meaning, yet
      // numeric comparisons downstream would rank 46 above 震度5弱
      // and 0 below 震度1, so they are drift, not data. Fractions,
      // 1e999 (Infinity) and out-of-range values are drift too.
      return err(
        "parse",
        "P2P quake entry had no valid earthquake.maxScale " +
          `(-1 or one of ${QUAKE_SCALES.join(", ")}); ` +
          "refusing to return a partial list",
        source,
      );
    }
    const time = typeof eq.time === "string" ? eq.time.trim() : "";
    if (parseQuakeTime(time) === null) {
      // Occurrence time is part of a quake's identity (watcher
      // de-duplication keys on it); an entry without a real
      // YYYY/MM/DD HH:MM:SS time is schema drift, not a quake at an
      // invented or impossible time (2026/02/30, 24:00:00, ...).
      return err(
        "parse",
        "P2P quake entry had no valid earthquake.time " +
          "(YYYY/MM/DD HH:MM:SS); refusing to return a partial list",
        source,
      );
    }
    // Optional fields are adopted only when they are the type and
    // range the Quake type promises; anything else is unknown
    // (undefined), never passed through or stringified. This also
    // drops upstream unknown-value sentinels outside the valid
    // coordinate range instead of presenting them as a location,
    // and non-finite magnitudes (JSON 1e999 parses to Infinity).
    const finiteIn = (v: unknown, min: number, max: number) =>
      typeof v === "number" && Number.isFinite(v) && v >= min && v <= max
        ? v
        : undefined;
    // Trim adopted strings: "Warning " must stay the Warning
    // tsunami assessment downstream, not an unknown value that
    // downgrades urgency.
    const nonEmpty = (v: unknown) =>
      typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
    const issue = item?.issue;
    // Edge whitespace trims like every other adopted string here
    // (name, tsunami assessments, issue time): a padded
    // " ScaleAndDestination " must not silently lose the report kind
    // or the correction flag. Internal controls or case drift still
    // cannot match an official enum value and read as unknown.
    const issueTypeRaw = nonEmpty(issue?.type);
    const issueType = (QUAKE_ISSUE_TYPES as readonly string[]).includes(
      issueTypeRaw ?? "",
    )
      ? (issueTypeRaw as QuakeIssueType)
      : undefined;
    const correctRaw = nonEmpty(issue?.correct);
    const correct = (QUAKE_CORRECT_KINDS as readonly string[]).includes(
      correctRaw ?? "",
    )
      ? (correctRaw as QuakeCorrectKind)
      : undefined;
    // Adopt the tsunami assessment only when it is an official
    // value. An unrecognized string (schema drift, a future value,
    // or text with embedded newlines) becomes undefined = unknown,
    // which downstream treats as unknown at normal urgency — the
    // same handling as a missing value — instead of passing raw
    // upstream text into notifications and logs, and never as
    // "None". The report itself is kept: dropping the whole quake
    // over an unrecognized assessment would hide the shaking.
    // Preserve the previous whitespace normalization at the edges.
    // Only the canonical token is exposed; internal controls cannot
    // match any enum value.
    const tsunamiRaw = nonEmpty(eq.domesticTsunami);
    const tsunami = (QUAKE_TSUNAMI_KINDS as readonly string[]).includes(
      tsunamiRaw ?? "",
    )
      ? (tsunamiRaw as QuakeTsunamiKind)
      : undefined;
    // Same adoption rule for the overseas assessment: official enum
    // only, edge whitespace trimmed, anything else unknown. The two
    // axes are independent; neither substitutes for the other.
    const foreignRaw = nonEmpty(eq.foreignTsunami);
    const foreignTsunami = (
      QUAKE_FOREIGN_TSUNAMI_KINDS as readonly string[]
    ).includes(foreignRaw ?? "")
      ? (foreignRaw as QuakeForeignTsunamiKind)
      : undefined;
    const issuedAt =
      typeof issue?.time === "string" && parseQuakeTime(issue.time.trim()) !== null
        ? issue.time.trim()
        : undefined;
    reports.push({
      time,
      hypocenterName: nonEmpty(eq.hypocenter?.name),
      magnitude: finiteIn(eq.hypocenter?.magnitude, 0, Number.MAX_VALUE),
      // Depth is an integer number of km in the specification
      // (0 = ごく浅い, -1 = unknown, dropped by the range check).
      // A fractional depth is schema drift, not a measurement to
      // round or display as-is.
      depthKm:
        Number.isInteger(eq.hypocenter?.depth) &&
        (eq.hypocenter.depth as number) >= 0 &&
        (eq.hypocenter.depth as number) <= 0x7fffffff
          ? (eq.hypocenter.depth as number)
          : undefined,
      lat: finiteIn(eq.hypocenter?.latitude, -90, 90),
      lon: finiteIn(eq.hypocenter?.longitude, -180, 180),
      maxScale: eq.maxScale,
      maxScaleLabel: scaleLabel(eq.maxScale),
      tsunami,
      foreignTsunami,
      ...(issueType !== undefined ? { issueType } : {}),
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(correct !== undefined ? { correct } : {}),
    });
  }
  return ok(reports, source);
}

export interface GetQuakesOptions {
  /**
   * Minimum intensity, as a P2P scale value: one of QUAKE_SCALES
   * (10=震度1, 30=震度3, 45=震度5弱, ...). Quakes whose intensity
   * is not yet known (maxScale -1) are kept: unknown is not below
   * the threshold.
   */
  minScale?: number;
  limit?: number;
  fetchFn?: FetchFn;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

export async function getQuakes(
  options: GetQuakesOptions = {},
): Promise<Result<Quake[]>> {
  // Only `undefined` means "omitted": an explicit null (or any
  // non-object) is invalid input, never a raw TypeError.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if ((options as { fetchFn?: unknown }).fetchFn !== undefined &&
      typeof (options as { fetchFn?: unknown }).fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1)
  ) {
    return err(
      "invalid-input",
      `limit must be a positive integer, got ${options.limit}`,
    );
  }
  if (
    options.minScale !== undefined &&
    !(QUAKE_SCALES as readonly number[]).includes(options.minScale)
  ) {
    // A threshold outside the discrete scale domain (0, 4.5, 46,
    // 999, NaN, ...) would silently widen or empty the list; an
    // empty ok then reads as "no earthquakes".
    return err(
      "invalid-input",
      `minScale must be one of: ${QUAKE_SCALES.join(", ")}, ` +
        `got ${options.minScale}`,
    );
  }
  const fetchFn = options.fetchFn ?? fetch;
  // Values above 100 are clamped to the API page size (documented).
  const limit = Math.min(options.limit ?? 10, 100);
  const url = `${P2P_QUAKE_URL}?limit=${limit}`;
  const res = await fetchText(url, fetchFn, options.timeoutMs);
  if (!res.ok) return withErrorSource(res, "P2P地震情報", url);
  const parsed = parseQuakes(res.data, url);
  if (!parsed.ok) return parsed;
  if (options.minScale !== undefined) {
    // Keep unknown-intensity quakes (maxScale -1, e.g. a Destination
    // report): they cannot be shown to be below the threshold,
    // and dropping one would hide a possibly large quake.
    parsed.data = parsed.data.filter(
      (q) => q.maxScale === UNKNOWN_MAX_SCALE || q.maxScale >= options.minScale!,
    );
  }
  return parsed;
}
