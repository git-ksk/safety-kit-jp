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
  const quakes: Quake[] = [];
  for (const item of doc as any[]) {
    const eq = item?.earthquake;
    if (
      !eq ||
      typeof eq.maxScale !== "number" ||
      !Number.isInteger(eq.maxScale) ||
      eq.maxScale < -1 ||
      eq.maxScale > 70
    ) {
      // This endpoint returns quake entries only, so an entry without a
      // valid maxScale means schema drift. Dropping it silently would
      // present an incomplete list as complete (worst case: an empty ok
      // that reads as "no earthquakes"), so fail closed instead.
      // Valid range is the P2P scale domain: -1 (unknown, e.g. a
      // ScalePrompt first report) through 70 （震度7), integers only;
      // 1e999 (Infinity), fractions and out-of-range values are drift.
      return err(
        "parse",
        "P2P quake entry had no valid earthquake.maxScale " +
          "(integer -1..70); refusing to return a partial list",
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
    quakes.push({
      time,
      hypocenterName: nonEmpty(eq.hypocenter?.name),
      magnitude: finiteIn(eq.hypocenter?.magnitude, 0, Number.MAX_VALUE),
      depthKm: finiteIn(eq.hypocenter?.depth, 0, Number.MAX_VALUE),
      lat: finiteIn(eq.hypocenter?.latitude, -90, 90),
      lon: finiteIn(eq.hypocenter?.longitude, -180, 180),
      maxScale: eq.maxScale,
      maxScaleLabel: scaleLabel(eq.maxScale),
      tsunami: nonEmpty(eq.domesticTsunami),
    });
  }
  return ok(quakes, source);
}

export interface GetQuakesOptions {
  /** Minimum P2P scale value (10=震度1, 30=震度3, 45=震度5弱, ...) */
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
    (typeof options.minScale !== "number" ||
      !Number.isFinite(options.minScale) || options.minScale < 0)
  ) {
    return err(
      "invalid-input",
      `minScale must be a finite number >= 0, got ${options.minScale}`,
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
    parsed.data = parsed.data.filter((q) => q.maxScale >= options.minScale!);
  }
  return parsed;
}
