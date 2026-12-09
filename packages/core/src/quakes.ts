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
  /** P2P scale value: 10=震度1 ... 45=震度5弱, 50=震度5強, 55=震度6弱, 60=震度6強, 70=震度7 */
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
    if (!eq || typeof eq.maxScale !== "number" || !Number.isFinite(eq.maxScale)) {
      // This endpoint returns quake entries only, so an entry without a
      // numeric maxScale means schema drift. Dropping it silently would
      // present an incomplete list as complete (worst case: an empty ok
      // that reads as "no earthquakes"), so fail closed instead.
      return err(
        "parse",
        "P2P quake entry had no numeric earthquake.maxScale; refusing to return a partial list",
        source,
      );
    }
    quakes.push({
      time: String(eq.time ?? ""),
      hypocenterName: eq.hypocenter?.name,
      magnitude:
        typeof eq.hypocenter?.magnitude === "number" && eq.hypocenter.magnitude >= 0
          ? eq.hypocenter.magnitude
          : undefined,
      depthKm:
        typeof eq.hypocenter?.depth === "number" && eq.hypocenter.depth >= 0
          ? eq.hypocenter.depth
          : undefined,
      lat: eq.hypocenter?.latitude,
      lon: eq.hypocenter?.longitude,
      maxScale: eq.maxScale,
      maxScaleLabel: scaleLabel(eq.maxScale),
      tsunami: eq.domesticTsunami,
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
