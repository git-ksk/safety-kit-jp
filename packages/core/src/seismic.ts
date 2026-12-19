import {
  cancelResponseBody,
  err,
  isOptionsObject,
  isTimeoutError,
  ok,
  readFetchResponseMetadata,
  readResponseBytes,
  ResponseByteLimitError,
  resolveTimeoutMs,
  USER_AGENT,
  type FetchFn,
  type FetchError,
  type Result,
  type SourceInfo,
} from "./types.js";
import { parseJsonStrict } from "./json-text.js";

/**
 * Seismic hazard probabilities via the J-SHIS (地震ハザードステーション,
 * 防災科学技術研究所 / NIED) Web API — 地震ハザード情報提供API
 * (250mメッシュ):
 *   GET https://www.j-shis.bosai.go.jp/map/api/pshm/{version}/{case}/{eqcode}/meshinfo.geojson?position={lon},{lat}&epsg=4326
 *   -> GeoJSON FeatureCollection; features[0].properties carries the
 *      250m meshcode and hazard attributes as strings (e.g.
 *      "T30_I45_PS": "0.999005"), metaData carries version/case/eqcode.
 *
 * Official spec (verified 2026-12-09):
 * https://www.j-shis.bosai.go.jp/api-list
 * https://www.j-shis.bosai.go.jp/api-pshm-meshinfo
 * - No API key. `version` is the map edition (Y2024 is the latest
 *   listed, 2024年(NIED作成版)); `case` is the probability case
 *   (AVR = 平均ケース, MAX = 最大ケース); `eqcode` selects the
 *   earthquake set. TTL_MTTL = 全ての地震 (all earthquakes considered
 *   in the 全国地震動予測地図), per the 地震コード規約 table 2-1 in
 *   the J-SHIS データ規約集 (2023-12):
 *   https://www.j-shis.bosai.go.jp/map/JSHIS2/data/DOC/DataFileRule/A-RULES.pdf
 * - `position` is "{lon},{lat}" with a documented valid range of
 *   122.0 <= lon <= 154.0, 20.0 <= lat <= 47.0; epsg=4326 is WGS84.
 * - `attr` accepts a single attribute only (comma-separated or
 *   repeated values are rejected with HTTP 400, verified live
 *   2026-12-09). Omitting `attr` returns all attributes, so this
 *   client omits it and extracts the four 30-year exceedance
 *   probabilities in ONE request instead of four.
 * - Errors return HTTP 400/403/404/500/503 with a GeoJSON body whose
 *   `status` is "Error" and `error.code` is one of INVALID_REQUEST /
 *   NOT_FOUND / DB_CONNECT_ERROR / UNKNOWN_ERROR. A point with no
 *   mesh data (e.g. far offshore) is HTTP 404 / NOT_FOUND.
 *
 * License constraint (important): J-SHIS data itself must NOT be
 * bundled or redistributed by this package. This client only calls
 * the API from the caller's own environment at lookup time and
 * returns the values for display with attribution （防災科研 J-SHIS).
 * Do not bulk-query coordinates, cache the dataset wholesale, or
 * ship the returned values as a dataset. One request per call.
 *
 * No-data is explicit, never zero: a NOT_FOUND error, an empty /
 * missing `features` array, or a feature without properties maps to
 * a `not-found` error — the probability is unknown, not 0%. Showing
 * 0% for "no data" would falsely claim safety, which is exactly the
 * misreading this module must not enable. Likewise a low probability
 * never means "safe": these are 30-year model probabilities for the
 * representative value of a 250m mesh, and they change with the map
 * edition and probability case.
 */

export const JSHIS_PSHM_API_BASE =
  "https://www.j-shis.bosai.go.jp/map/api/pshm";

/** Latest map edition listed on the official API page (2026-12-09). */
export const JSHIS_DEFAULT_VERSION = "Y2024";

/** Map editions accepted by the API, per the official parameter table. */
export const JSHIS_VERSIONS = [
  "Y2008",
  "Y2009",
  "Y2010",
  "Y2011",
  "Y2012",
  "Y2012_M2",
  "Y2013",
  "Y2013_M2",
  "Y2013_M3",
  "Y2014",
  "Y2016",
  "Y2017",
  "Y2018",
  "Y2019",
  "Y2020",
  "Y2021",
  "Y2022",
  "Y2023",
  "Y2024",
] as const;

export type JshisVersion = (typeof JSHIS_VERSIONS)[number];

/** Probability case: AVR = 平均ケース (average), MAX = 最大ケース (maximum). */
export type JshisCase = "AVR" | "MAX";

export const JSHIS_CASE_LABELS_JA: Record<JshisCase, string> = {
  AVR: "平均ケース",
  MAX: "最大ケース",
};

/**
 * Default eqcode: TTL_MTTL = 全ての地震 (all earthquakes), per the
 * 地震コード規約 in the J-SHIS データ規約集 (see module header).
 */
export const JSHIS_DEFAULT_EQCODE = "TTL_MTTL";

/** Documented valid `position` range of the API (Japan area). */
export const JSHIS_POSITION_RANGE = {
  minLon: 122.0,
  maxLon: 154.0,
  minLat: 20.0,
  maxLat: 47.0,
} as const;

/**
 * The four 30-year exceedance-probability attributes this client
 * returns, weakest intensity first. Values are 0-1 fractions
 * (official output format %.6f, as strings in GeoJSON properties).
 */
export const SEISMIC_INTENSITY_BANDS = [
  { attr: "T30_I45_PS", intensityJa: "震度5弱", labelJa: "震度5弱以上" },
  { attr: "T30_I50_PS", intensityJa: "震度5強", labelJa: "震度5強以上" },
  { attr: "T30_I55_PS", intensityJa: "震度6弱", labelJa: "震度6弱以上" },
  { attr: "T30_I60_PS", intensityJa: "震度6強", labelJa: "震度6強以上" },
] as const;

export type SeismicIntensityAttr =
  (typeof SEISMIC_INTENSITY_BANDS)[number]["attr"];

export interface SeismicHazardPoint {
  lat: number;
  lon: number;
}

export interface SeismicBandProbability {
  /** J-SHIS attribute name, e.g. "T30_I45_PS" */
  attr: SeismicIntensityAttr;
  /** e.g. "震度5弱" */
  intensityJa: string;
  /** e.g. "震度5弱以上" */
  labelJa: string;
  /** 30-year exceedance probability as a 0-1 fraction */
  fraction: number;
  /** Same probability as a percent (fraction * 100) */
  percent: number;
}

export interface SeismicHazardData {
  lat: number;
  lon: number;
  /** 250m mesh code containing the point, as returned by J-SHIS */
  meshcode: string;
  /** Map edition actually returned, e.g. "Y2024" */
  version: string;
  /** Probability case actually returned: "AVR" | "MAX" */
  case: JshisCase;
  /** Earthquake code actually returned, e.g. "TTL_MTTL" */
  eqcode: string;
  /** "全ての地震" when eqcode is TTL_MTTL; absent for other eqcodes */
  eqcodeLabelJa?: string;
  /** Mesh size the probabilities represent (250m mesh) */
  meshSizeMeters: 250;
  /** 30-year exceedance probabilities, weakest intensity first */
  probabilities: SeismicBandProbability[];
  /** Always-present caution: low probability never means safe */
  disclaimer: string;
}

export const SEISMIC_HAZARD_DISCLAIMER =
  "確率は250mメッシュの代表値で、地点そのものの値ではありません。" +
  "確率が低いことは安全を意味しません（想定外の地震・モデルや地図版の更新で変わります）。" +
  "防災の判断には自治体のハザードマップと最新の公式情報を確認してください。";

export const JSHIS_SOURCE_NAME =
  "防災科学技術研究所 J-SHIS（地震ハザードステーション）";
const SOURCE_NAME = JSHIS_SOURCE_NAME;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse one probability attribute: official form is a "%.6f" string. */
function parseProbability(raw: unknown): number | undefined {
  let value: number;
  if (typeof raw === "string") {
    if (!/^\d+(\.\d+)?$/.test(raw.trim())) return undefined;
    value = Number(raw);
  } else if (typeof raw === "number") {
    value = raw;
  } else {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0 || value > 1) return undefined;
  return value;
}

export interface ExpectedSeismicQuery {
  version: string;
  case: JshisCase;
  eqcode: string;
}

/**
 * Parse a J-SHIS meshinfo GeoJSON response. Exported for tests.
 *
 * Fail-closed rules:
 * - `status: "Error"` with code NOT_FOUND, or a Success response
 *   with missing/empty features or a feature without properties, is
 *   an explicit `not-found` (probability unknown, never 0).
 * - Other `status: "Error"` bodies are `http` errors carrying only
 *   known upstream codes, not free-form messages; a non-200 status
 *   without an Error body is also `http`.
 * - Success requires metaData echoing the requested
 *   version/case/eqcode and a meshcode; a mismatch is a `parse`
 *   error (never silently present data for a different query).
 * - A point query asks for the 250m mesh containing the point.
 *   Multiple features are ambiguous — which mesh's probabilities
 *   belong to the point cannot be told — so they are a `parse`
 *   error, never silently resolved by taking the first feature.
 * - Each of the four probabilities must be present and a 0-1
 *   fraction, and must not increase with intensity; anything else
 *   is a `parse` error.
 */
export function parseSeismicHazardResponse(
  jsonText: string,
  lat: number,
  lon: number,
  expected: ExpectedSeismicQuery,
  sourceUrl: string,
  httpStatus = 200,
): Result<SeismicHazardData> {
  const source: SourceInfo = {
    name: SOURCE_NAME,
    // Endpoint without the queried coordinate: user input is
    // deliberately not echoed back inside the source URL.
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  const fail = (
    kind: FetchError["kind"],
    message: string,
  ): Result<SeismicHazardData> => err(kind, message, source);
  let doc: unknown;
  try {
    doc = parseJsonStrict(jsonText);
  } catch {
    if (httpStatus !== 200) {
      return fail("http", `HTTP ${httpStatus} fetching J-SHIS meshinfo`);
    }
    return fail(
      "parse",
      "failed to parse J-SHIS meshinfo JSON",
    );
  }
  if (!isRecord(doc)) {
    return fail("parse", "J-SHIS meshinfo response was not an object");
  }

  if (doc.status === "Error") {
    const error = isRecord(doc.error) ? doc.error : {};
    if (error.code === "NOT_FOUND") {
      return fail(
        "not-found",
        "no J-SHIS seismic hazard data: NOT_FOUND; probability is unknown, not 0%",
      );
    }
    // The upstream message and unknown error codes are opaque and may
    // echo request input. Keep the known code and numeric HTTP status only.
    const code = error.code === "INVALID_REQUEST" ||
      error.code === "DB_CONNECT_ERROR" || error.code === "UNKNOWN_ERROR"
      ? ` ${error.code}`
      : "";
    return fail("http", `J-SHIS meshinfo error (HTTP ${httpStatus})${code}`);
  }
  if (httpStatus !== 200) {
    return fail("http", `HTTP ${httpStatus} fetching J-SHIS meshinfo`);
  }
  if (doc.status !== "Success") {
    return fail(
      "parse",
      'J-SHIS meshinfo status was not "Success"',
    );
  }

  const features = doc.features;
  if (!Array.isArray(features) || features.length === 0) {
    return fail(
      "not-found",
      `no J-SHIS seismic hazard data: ` +
        `response had no features; probability is unknown, not 0%`,
    );
  }
  if (features.length > 1) {
    return fail(
      "parse",
      `J-SHIS meshinfo response had ${features.length} features for a ` +
        `point query; refusing to guess which mesh contains the point`,
    );
  }
  const feature = features[0];
  const properties = isRecord(feature) ? feature.properties : undefined;
  if (!isRecord(properties)) {
    return fail(
      "not-found",
      `no J-SHIS seismic hazard data: ` +
        `feature had no properties; probability is unknown, not 0%`,
    );
  }
  const meshcode = properties.meshcode;
  if (typeof meshcode !== "string" || meshcode.trim().length === 0) {
    return fail("parse", "J-SHIS meshinfo properties had no meshcode");
  }

  const meta = doc.metaData;
  if (!isRecord(meta)) {
    return fail("parse", "J-SHIS meshinfo response had no metaData");
  }
  for (const key of ["version", "case", "eqcode"] as const) {
    if (meta[key] !== expected[key]) {
      return fail(
        "parse",
        `J-SHIS metaData.${key} did not match the request; ` +
          `expected ${JSON.stringify(expected[key])}; refusing mismatched data`,
      );
    }
  }
  if (meta.meshcode !== undefined && meta.meshcode !== meshcode) {
    return fail(
      "parse",
      "J-SHIS metaData.meshcode did not match properties.meshcode",
    );
  }

  const probabilities: SeismicBandProbability[] = [];
  for (const band of SEISMIC_INTENSITY_BANDS) {
    const fraction = parseProbability(properties[band.attr]);
    if (fraction === undefined) {
      return fail(
        "parse",
        `J-SHIS attribute ${band.attr} was not a 0-1 fraction`,
      );
    }
    const prev = probabilities[probabilities.length - 1];
    if (prev && fraction > prev.fraction + 1e-9) {
      return fail(
        "parse",
        `J-SHIS probabilities increased with intensity ` +
          `(${prev.attr}=${prev.fraction} < ${band.attr}=${fraction}); ` +
          `refusing inconsistent data`,
      );
    }
    probabilities.push({
      attr: band.attr,
      intensityJa: band.intensityJa,
      labelJa: band.labelJa,
      fraction,
      percent: fraction * 100,
    });
  }

  return ok(
    {
      lat,
      lon,
      meshcode: meshcode.trim(),
      version: expected.version,
      case: expected.case,
      eqcode: expected.eqcode,
      ...(expected.eqcode === JSHIS_DEFAULT_EQCODE
        ? { eqcodeLabelJa: "全ての地震" }
        : {}),
      meshSizeMeters: 250,
      probabilities,
      disclaimer: SEISMIC_HAZARD_DISCLAIMER,
    },
    source,
  );
}

export interface GetSeismicHazardOptions {
  fetchFn?: FetchFn;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
  /** Map edition (default JSHIS_DEFAULT_VERSION = Y2024) */
  version?: JshisVersion;
  /** Probability case (default "AVR" 平均ケース) */
  case?: JshisCase;
  /** Earthquake code (default "TTL_MTTL" 全ての地震) */
  eqcode?: string;
}

/**
 * Get the 30-year seismic intensity exceedance probabilities
 * （震度5弱/5強/6弱/6強以上） for the 250m mesh containing a
 * coordinate, from J-SHIS （防災科学技術研究所）.
 *
 * Fail-closed: coordinates outside the API's documented Japan-area
 * range (lon 122-154, lat 20-47) and invalid version/case/eqcode
 * are rejected without fetching; no mesh data is a `not-found`
 * error rather than 0%; network/HTTP/parse failures return an
 * error Result. Success carries 防災科研 J-SHIS attribution and
 * `retrievedAt` in `source`, plus meshcode, version/case/eqcode
 * and a disclaimer. One request per call — do not bulk-query, and
 * do not bundle or redistribute the returned J-SHIS data (see
 * module header).
 */
export async function getSeismicHazard(
  point: SeismicHazardPoint,
  options: GetSeismicHazardOptions = {},
): Promise<Result<SeismicHazardData>> {
  // Only `undefined` means "omitted": an explicit null (or any
  // non-object) is invalid input, never a raw TypeError.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if ((options as { fetchFn?: unknown }).fetchFn !== undefined &&
      typeof (options as { fetchFn?: unknown }).fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  const { lat, lon } = point ?? ({} as SeismicHazardPoint);
  const { minLat, maxLat, minLon, maxLon } = JSHIS_POSITION_RANGE;
  if (
    typeof lat !== "number" ||
    !Number.isFinite(lat) ||
    lat < minLat ||
    lat > maxLat
  ) {
    return err(
      "invalid-input",
      `lat must be a finite number in [${minLat}, ${maxLat}] ` +
        `(J-SHIS position range)`,
    );
  }
  if (
    typeof lon !== "number" ||
    !Number.isFinite(lon) ||
    lon < minLon ||
    lon > maxLon
  ) {
    return err(
      "invalid-input",
      `lon must be a finite number in [${minLon}, ${maxLon}] ` +
        `(J-SHIS position range)`,
    );
  }
  // Only `undefined` means "omitted" (see entry validation above):
  // a null version/case/eqcode must be rejected below, not silently
  // replaced with the default edition/case/earthquake code.
  const version = options.version === undefined ? JSHIS_DEFAULT_VERSION : options.version;
  if (!(JSHIS_VERSIONS as readonly string[]).includes(version)) {
    return err(
      "invalid-input",
      `version must be one of: ${JSHIS_VERSIONS.join(", ")}`,
    );
  }
  const probabilityCase = options.case === undefined ? "AVR" : options.case;
  if (probabilityCase !== "AVR" && probabilityCase !== "MAX") {
    return err(
      "invalid-input",
      `case must be "AVR" （平均ケース） or "MAX" （最大ケース）`,
    );
  }
  const eqcode = options.eqcode === undefined ? JSHIS_DEFAULT_EQCODE : options.eqcode;
  if (typeof eqcode !== "string" || !/^[A-Z0-9_]+$/.test(eqcode)) {
    return err(
      "invalid-input",
      `eqcode must match /^[A-Z0-9_]+$/ (e.g. TTL_MTTL)`,
    );
  }
  const timeout = resolveTimeoutMs(options.timeoutMs);
  if (!timeout.ok) return timeout;

  const sourceUrl =
    `${JSHIS_PSHM_API_BASE}/${version}/${probabilityCase}/${eqcode}` +
    `/meshinfo.geojson`;
  // No `attr`: it accepts a single attribute only, and omitting it
  // returns all attributes in one request (see module header).
  const url = `${sourceUrl}?position=${lon},${lat}&epsg=4326`;
  const attemptSource: SourceInfo = {
    name: SOURCE_NAME,
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  const fetchFn = options.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeout.data),
      // Redirects are refused, never followed to another origin
      // (see fetchText in types.ts).
      redirect: "error",
    });
  } catch (e) {
    if (isTimeoutError(e)) {
      return err(
        "network",
        `timed out after ${timeout.data}ms fetching J-SHIS meshinfo`,
        attemptSource,
      );
    }
    return err(
      "network",
      // No exception text: it may embed the request URL, which
      // carries the exact coordinates.
      "failed to fetch J-SHIS meshinfo",
      attemptSource,
    );
  }
  const response = readFetchResponseMetadata(res);
  if (!response) {
    if (typeof res === "object" && res !== null) cancelResponseBody(res);
    return err(
      "network",
      "fetch returned a malformed response fetching J-SHIS meshinfo",
      attemptSource,
    );
  }
  if (response.redirected) {
    // As in fetchText: a body obtained by following a 3xx is not
    // J-SHIS data, whatever its error code claims.
    cancelResponseBody(res);
    return err(
      "network",
      "refused redirected response fetching J-SHIS meshinfo",
      attemptSource,
    );
  }
  let text: string;
  try {
    // Read the body even on HTTP errors: J-SHIS returns a GeoJSON
    // Error body whose code distinguishes NOT_FOUND (unknown, not
    // 0%) from other failures.
    // A single-mesh GeoJSON answer is a few KB; 4MiB is generous
    // headroom and still bounds memory (see readResponseBytes).
    const bytes = await readResponseBytes(res, 4 * 1024 * 1024);
    text = new TextDecoder().decode(bytes);
  } catch (e) {
    if (isTimeoutError(e)) {
      return err(
        "network",
        `timed out after ${timeout.data}ms reading body of J-SHIS meshinfo`,
        attemptSource,
      );
    }
    // Only the byte-cap error constructed by readResponseBytes carries
    // trusted diagnostics. Do not classify opaque errors by their text.
    return err(
      "network",
      e instanceof ResponseByteLimitError
        ? `failed to read body of J-SHIS meshinfo: ${e.message}`
        : "failed to read body of J-SHIS meshinfo",
      attemptSource,
    );
  }
  return parseSeismicHazardResponse(
    text,
    lat,
    lon,
    { version, case: probabilityCase, eqcode },
    sourceUrl,
    response.status,
  );
}
