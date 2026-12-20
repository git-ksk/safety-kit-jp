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
 * Elevation lookup via the GSI (国土地理院) elevation API:
 *   GET https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php?lon=<lon>&lat=<lat>&outtype=JSON
 *   -> { "elevation": 3.6, "hsrc": "1m（レーザ）" }
 *
 * Official spec / terms (verified 2026-12-09):
 * https://cyberjapandata.gsi.go.jp/development/elevation_s.html
 * - 試験公開 (trial publication): the API may change or stop, so
 *   callers must treat it as best-effort. On any failure this module
 *   fails closed ({ ok: false }) and never fabricates an elevation.
 * - No API key. Attribution is required under PDL1.0
 *   (出典：国土地理院); the Result `source` carries that attribution.
 * - Avoid excessive load: make a single request per lookup and do
 *   not bulk-query coordinates against it.
 *
 * No-data is explicit, never zero: where there is no elevation data
 * (e.g. at sea or outside coverage) the API returns the string
 * "-----" for BOTH `elevation` and `hsrc`. That maps to a
 * `not-found` error — the elevation is unknown, not 0 m. Treating
 * no-data as 0 m would be actively dangerous in a tsunami / flood
 * context, which is exactly where this value gets displayed.
 */

export const GSI_ELEVATION_URL =
  "https://cyberjapandata2.gsi.go.jp/general/dem/scripts/getelevation.php";

export const GSI_ELEVATION_SOURCE_NAME = "国土地理院（標高API・試験公開）";

/**
 * `hsrc` values documented by GSI: the DEM mesh / survey method the
 * elevation came from (finer mesh = finer-grained source data).
 * The raw `hsrc` string is preserved as returned; an unlisted value
 * is passed through rather than rejected, so a future GSI addition
 * does not break lookups — but it is never invented when absent.
 * Control characters are the exception: `hsrc` is a short provenance
 * label that callers print (CLI), so a value carrying terminal
 * controls is not a label this module will pass on; the lookup
 * fails closed as a parse error instead.
 */
export const ELEVATION_HSRC_KNOWN = [
  "1m（レーザ）",
  "5m（レーザ）",
  "5m（写真測量）",
  "5m（写真測量5C）",
  "10m",
] as const;

export interface ElevationPoint {
  lat: number;
  lon: number;
}

export interface ElevationData {
  lat: number;
  lon: number;
  /** Elevation in meters (標高). May be negative below the datum. */
  elevationMeters: number;
  /** DEM source as returned by GSI, e.g. "1m（レーザ）" (see ELEVATION_HSRC_KNOWN) */
  hsrc: string;
}

/** GSI's explicit no-data marker for both fields. */
const NO_DATA = "-----";

/**
 * Parse a GSI elevation API response. Exported for tests.
 * "-----" / "-----" = explicit not-found (unknown, not 0 m);
 * anything malformed or inconsistent = parse error.
 */
export function parseElevationResponse(
  jsonText: string,
  lat: number,
  lon: number,
  sourceUrl: string,
): Result<ElevationData> {
  const source: SourceInfo = {
    name: GSI_ELEVATION_SOURCE_NAME,
    // Base endpoint only: the queried coordinate is user input and
    // is deliberately not echoed back inside the source URL.
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  const fail = (
    kind: "parse" | "not-found",
    message: string,
  ): Result<ElevationData> => err(kind, message, source);
  let doc: unknown;
  try {
    doc = parseJsonStrict(jsonText);
  } catch {
    return fail("parse", "failed to parse GSI elevation JSON");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return fail("parse", "GSI elevation response was not an object");
  }
  const { elevation, hsrc } = doc as { elevation?: unknown; hsrc?: unknown };
  if (elevation === NO_DATA && hsrc === NO_DATA) {
    return fail(
      "not-found",
      `no elevation data: GSI returned "${NO_DATA}" ` +
        `(sea or outside coverage); elevation is unknown, not 0m`,
    );
  }
  if (elevation === NO_DATA || (typeof hsrc === "string" && hsrc.trim() === NO_DATA)) {
    return fail(
      "parse",
      "GSI elevation response had inconsistent no-data fields",
    );
  }
  if (typeof elevation !== "number" || !Number.isFinite(elevation)) {
    return fail(
      "parse",
      "GSI elevation response had no finite numeric elevation",
    );
  }
  // Japan's land elevation spans a few meters below sea level to
  // Mt. Fuji (3776m). A generous -500..4500m bound still refuses
  // sentinel-like or unit-confused values instead of displaying
  // them as a real elevation.
  if (elevation < -500 || elevation > 4500) {
    return fail(
      "parse",
      "GSI elevation response elevation was outside the plausible range",
    );
  }
  if (typeof hsrc !== "string" || hsrc.trim().length === 0) {
    return fail(
      "parse",
      "GSI elevation response had no hsrc",
    );
  }
  if (
    hsrc.trim().length > 64 ||
    /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u
      .test(hsrc.trim())
  ) {
    return fail(
      "parse",
      "GSI elevation response hsrc contained control characters",
    );
  }
  return ok({ lat, lon, elevationMeters: elevation, hsrc: hsrc.trim() }, source);
}

export interface GetElevationOptions {
  fetchFn?: FetchFn;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

/**
 * Get the elevation (標高, meters) at a coordinate from GSI.
 *
 * Fail-closed: invalid coordinates are rejected without fetching,
 * no-data ("-----", e.g. at sea) is a `not-found` error rather than
 * 0 m, and network/HTTP/parse failures return an error Result.
 * Success carries 出典：国土地理院 attribution and `retrievedAt` in
 * `source`, plus the DEM source (`hsrc`). One request per call —
 * do not bulk-query (see module header).
 */
export async function getElevation(
  point: ElevationPoint,
  options: GetElevationOptions = {},
): Promise<Result<ElevationData>> {
  // Only `undefined` means "omitted": an explicit null (or any
  // non-object) is invalid input, never a raw TypeError.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if ((options as { fetchFn?: unknown }).fetchFn !== undefined &&
      typeof (options as { fetchFn?: unknown }).fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  const { lat, lon } = point ?? ({} as ElevationPoint);
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    return err("invalid-input", `lat must be a finite number in [-90, 90]`);
  }
  if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return err("invalid-input", `lon must be a finite number in [-180, 180]`);
  }
  const fetchFn = options.fetchFn ?? fetch;
  const url = `${GSI_ELEVATION_URL}?lon=${lon}&lat=${lat}&outtype=JSON`;
  const res = await fetchText(url, fetchFn, options.timeoutMs, GSI_ELEVATION_URL);
  if (!res.ok)
    return withErrorSource(res, GSI_ELEVATION_SOURCE_NAME, GSI_ELEVATION_URL);
  return parseElevationResponse(res.data, lat, lon, GSI_ELEVATION_URL);
}
