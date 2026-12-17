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
  tsunami?: string;
  /**
   * Kind of the latest report merged into this entry (issue.type),
   * when the API provided a known value. A ScalePrompt-only entry
   * has no hypocenter yet; that is "not yet reported", never a
   * location. Absent when the API omitted it or sent an unknown
   * value (dropped like other malformed optional fields).
   */
  issueType?: QuakeIssueType;
  /** Issue time of the latest merged report (issue.time). */
  issuedAt?: string;
  /** Correction kind of the latest merged report (issue.correct). */
  correct?: QuakeCorrectKind;
  /**
   * How many API reports were merged into this entry (1 for a
   * single report). Follow-up reports of one earthquake collapse
   * into one entry; see parseQuakes. Absent on Quake objects built
   * by callers rather than parseQuakes.
   */
  reports?: number;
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
function isValidQuakeTime(time: string): boolean {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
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
    doc = JSON.parse(jsonText);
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
  const seenIds = new Set<string>();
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
    if (!isValidQuakeTime(time)) {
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
    // The specification recommends de-duplicating redeliveries by
    // id. Only a validated entry claims its id, so a malformed
    // first copy still fails closed above instead of swallowing a
    // later valid copy.
    const id = nonEmpty(item?.id);
    if (id !== undefined) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    const issue = item?.issue;
    const issueType = (QUAKE_ISSUE_TYPES as readonly string[]).includes(
      issue?.type,
    )
      ? (issue.type as QuakeIssueType)
      : undefined;
    const correct = (QUAKE_CORRECT_KINDS as readonly string[]).includes(
      issue?.correct,
    )
      ? (issue.correct as QuakeCorrectKind)
      : undefined;
    const issuedAt =
      typeof issue?.time === "string" && isValidQuakeTime(issue.time.trim())
        ? issue.time.trim()
        : undefined;
    reports.push({
      time,
      hypocenterName: nonEmpty(eq.hypocenter?.name),
      magnitude: finiteIn(eq.hypocenter?.magnitude, 0, Number.MAX_VALUE),
      depthKm: finiteIn(eq.hypocenter?.depth, 0, Number.MAX_VALUE),
      lat: finiteIn(eq.hypocenter?.latitude, -90, 90),
      lon: finiteIn(eq.hypocenter?.longitude, -180, 180),
      maxScale: eq.maxScale,
      maxScaleLabel: scaleLabel(eq.maxScale),
      tsunami: nonEmpty(eq.domesticTsunami),
      ...(issueType !== undefined ? { issueType } : {}),
      ...(issuedAt !== undefined ? { issuedAt } : {}),
      ...(correct !== undefined ? { correct } : {}),
    });
  }
  return ok(collapseQuakeReports(reports), source);
}

/**
 * Hypocenter identity of one report, or null when the report does
 * not identify a hypocenter at all (a ScalePrompt first report).
 * A revised name or coordinate is a different key on purpose:
 * merging on a guess could hide a distinct earthquake, while a
 * duplicate entry only repeats information.
 */
function hypocenterKey(q: Quake): string | null {
  if (
    q.hypocenterName === undefined &&
    q.lat === undefined &&
    q.lon === undefined
  ) {
    return null;
  }
  return `${q.hypocenterName ?? ""}|${q.lat ?? ""}|${q.lon ?? ""}`;
}

/**
 * Merge the reports of one earthquake into a single entry. The
 * latest report (by issue time; reports without one count as the
 * oldest) wins field by field, so a correction supersedes the
 * values it corrects, while fields a later report does not carry
 * (a Destination report has no intensity, a ScalePrompt has no
 * hypocenter) are filled from earlier reports instead of being
 * lost. maxScale likewise comes from the latest report that
 * actually knows it.
 */
function mergeQuakeReports(reports: Quake[]): Quake {
  const sorted = [...reports].sort((a, b) =>
    (a.issuedAt ?? "").localeCompare(b.issuedAt ?? ""),
  );
  const merged: Quake = { ...sorted[0] };
  for (const r of sorted.slice(1)) {
    if (r.hypocenterName !== undefined) merged.hypocenterName = r.hypocenterName;
    if (r.magnitude !== undefined) merged.magnitude = r.magnitude;
    if (r.depthKm !== undefined) merged.depthKm = r.depthKm;
    if (r.lat !== undefined) merged.lat = r.lat;
    if (r.lon !== undefined) merged.lon = r.lon;
    if (r.tsunami !== undefined) merged.tsunami = r.tsunami;
    if (r.issueType !== undefined) merged.issueType = r.issueType;
    if (r.issuedAt !== undefined) merged.issuedAt = r.issuedAt;
    if (r.correct !== undefined) merged.correct = r.correct;
    if (r.maxScale !== UNKNOWN_MAX_SCALE) {
      merged.maxScale = r.maxScale;
      merged.maxScaleLabel = r.maxScaleLabel;
    }
  }
  merged.reports = reports.length;
  return merged;
}

/**
 * Collapse follow-up reports of the same earthquake into one
 * entry. Reports share an occurrence time (minute precision in
 * the API) and a hypocenter identity. A report without a
 * hypocenter (ScalePrompt) joins the named reports of its minute
 * only when exactly one hypocenter is named there; with two or
 * more distinct hypocenters in the same minute it cannot be
 * attributed without guessing, so it stays a separate entry
 * rather than being merged into -- and possibly hiding -- one of
 * them. Distinct named hypocenters in one minute likewise stay
 * separate. Input order (newest first from the API) is preserved
 * by first appearance.
 */
function collapseQuakeReports(reports: Quake[]): Quake[] {
  const byTime = new Map<string, { index: number; reports: Quake[] }[]>();
  const placed: { index: number; quake: Quake }[] = [];
  reports.forEach((report, index) => {
    const group = byTime.get(report.time);
    if (group) group.push({ index, reports: [report] });
    else byTime.set(report.time, [{ index, reports: [report] }]);
  });
  for (const group of byTime.values()) {
    const named = new Map<string, { index: number; reports: Quake[] }>();
    const unnamed: { index: number; reports: Quake[] }[] = [];
    for (const entry of group) {
      const key = hypocenterKey(entry.reports[0]);
      if (key === null) {
        unnamed.push(entry);
        continue;
      }
      const existing = named.get(key);
      if (existing) existing.reports.push(entry.reports[0]);
      else named.set(key, { index: entry.index, reports: [...entry.reports] });
    }
    if (named.size === 1 && unnamed.length > 0) {
      const [only] = named.values();
      for (const entry of unnamed) {
        only.reports.push(entry.reports[0]);
        only.index = Math.min(only.index, entry.index);
      }
      unnamed.length = 0;
    }
    for (const entry of [...named.values(), ...unnamed]) {
      placed.push({ index: entry.index, quake: mergeQuakeReports(entry.reports) });
    }
  }
  return placed.sort((a, b) => a.index - b.index).map((entry) => entry.quake);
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
    // Keep unknown-intensity quakes (maxScale -1, e.g. a ScalePrompt
    // first report): they cannot be shown to be below the threshold,
    // and dropping one would hide a possibly large quake.
    parsed.data = parsed.data.filter(
      (q) => q.maxScale === UNKNOWN_MAX_SCALE || q.maxScale >= options.minScale!,
    );
  }
  return parsed;
}
