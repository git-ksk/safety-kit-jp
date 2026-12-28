import {
  DISASTER_TYPES,
  DISASTER_TYPE_BIT,
  disasterTypesFromMask,
  err,
  isShelterConditions,
  ok,
  resolveShelterConditions,
  type DisasterType,
  type Result,
  type ShelterConditions,
  type ShelterRecord,
  type SourceInfo,
} from "@safety-kit-jp/core";
import {
  DATA_STALE_AFTER_DAYS,
  PREFECTURES,
  dataFreshness,
  dataUpdateCheck,
  getDataDir,
  loadManifest,
  loadPetStatus,
  loadPrefectureRows,
  parseDataRetrievalTime,
  petStatusForShelter,
  shelterConditionsFromRow,
  type DataManifest,
  type DataUpdateCheck,
  type PetAccompaniment,
  type PetStatusRecord,
} from "@safety-kit-jp/data";

export type {
  ShelterConditionField,
  ShelterConditions,
  SourceInfo,
} from "@safety-kit-jp/core";
export type {
  PetAccompaniment,
  PetAccompanimentStatus,
  PetStatusRecord,
} from "@safety-kit-jp/data";

/**
 * Offline shelter search over the bundled GSI dataset.
 * No network access: reads per-prefecture JSON from @safety-kit-jp/data.
 *
 * Semantics of disasterType filter: only 指定緊急避難場所 designated for
 * that disaster type are returned. 指定避難所 are not designated per
 * disaster type, so they are excluded when a type filter is given
 * (a generic shelter may not be safe for e.g. tsunami).
 */

export interface ShelterHit extends ShelterRecord {
  distanceKm: number;
  /**
   * Designation conditions （備考・受入対象者・その他市町村長が
   * 必要と認める事項） of this designation, always present on a hit:
   * "stated" carries the verbatim source text, "not-stated" is a
   * blank source field （記載なし — not "no condition" and not
   * "open"), "not-applicable" is a field the official schema does
   * not have for this kind, and "not-collected" means this dataset
   * generation did not carry the field (unknown). Conditions are
   * per designation: hits sharing a facility or commonId keep
   * separate conditions and must not be merged by commonId alone.
   */
  conditions: ShelterConditions;
  /**
   * Pet-accompaniment （ペット同行） status from the sourced overlay in
   * @safety-kit-jp/data. "unknown" means no official record was found —
   * it is neither allowed nor not-allowed and must be shown as unknown.
   */
  pet: PetAccompaniment;
}

export interface ShelterSearchData {
  hits: ShelterHit[];
  /**
   * Bundled-dataset manifest, or null when records were injected via
   * `records`: injected data has no bundled manifest, and borrowing
   * the GSI manifest (or its retrieval date) would misattribute it.
   */
  manifest: DataManifest | null;
  /** How many sourced pet-status records the overlay currently holds. */
  petCoverage: { records: number; allowed: number; notAllowed: number };
  /**
   * Attribution of the pet-status overlay as a whole: the bundled
   * overlay's source, or the caller-supplied `petStatusSource` for
   * injected records. Null when injected pet records came without a
   * source (per-hit sources still apply) or no overlay was used —
   * never borrow the bundled overlay's attribution for injected data.
   */
  petSource: SourceInfo | null;
}

/**
 * RFC 7946 GeoJSON projection of a bundled-data shelter search.
 * One Feature per designation (hits sharing a commonId stay separate).
 * Coordinates are [lon, lat] using the unchanged ordinates of the
 * reviewed GSI bundle, suitable for ordinary WGS84 map display, not
 * survey-grade datum conversion. See the package README for the basis.
 * Pet-accompaniment attributes, distanceKm and any search origin are
 * deliberately omitted: pet reuse terms are not confirmed for most
 * records (absence must not read as unknown/not-allowed), and distance
 * plus facility coordinates could reveal the search origin.
 */
export interface ShelterGeoJsonFeature {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: {
    name: string;
    address: string;
    prefecture: string;
    municipality: string;
    commonId: string;
    kind: ShelterRecord["kind"];
    kindLabel: string;
    disasterTypes: DisasterType[];
    conditions: ShelterConditions;
    source: {
      name: string;
      url: string;
      retrievedAt: string;
      attribution: string;
      licenseNote: string;
    };
    dataFreshness: ShelterDataFreshness;
    dataUpdateCheck: ShelterDataUpdateCheck;
    processing: string;
    disclaimer: string;
  };
}

export interface ShelterGeoJsonFeatureCollection {
  type: "FeatureCollection";
  features: ShelterGeoJsonFeature[];
  /** Foreign member (RFC 7946 §6.1); per-Feature properties repeat it. */
  safetyKitJp: {
    coordinateOrder: "[lon, lat] (WGS84, RFC 7946)";
    coordinateBasis: string;
    source: ShelterGeoJsonFeature["properties"]["source"];
    dataFreshness: ShelterDataFreshness;
    dataUpdateCheck: ShelterDataUpdateCheck;
    processing: string;
    disclaimer: string;
    notes: string[];
  };
}

const GEOJSON_PROCESSING =
  "safety-kit-jp が加工して作成（検索結果のGeoJSON変換。ペット同行属性・距離・検索起点は含みません）";
const GEOJSON_NOTES = [
  "ペット同行属性は出力対象外です。属性がないことは同行可否が不明・不可であることを意味しません。",
  "距離と検索起点（利用者座標・入力住所・geocode結果）は含みません。施設座標の並びから検索起点が推定される場合があるため、外部共有前にご確認ください。",
  "形式変換や外部共有で properties の出典・免責が失われる場合があります。出典（加工明記を含む）と取得日、免責を併せて保持してください。",
  "国土地理院のデータを再共有するときは更新状況も確認してください。",
];
const GEOJSON_USE_CAUTION =
  "指定緊急避難場所と指定避難所は異なります。避難場所は対象の災害種別を確認してください。" +
  "データは最新でない・未掲載の場合があり、安全・開設・受入を保証しません。" +
  "最新の指定や受入条件は各市町村にご確認ください。";
const GEOJSON_COORDINATE_BASIS =
  "国土地理院の同梱データの経緯度を変更せず、一般のWGS84地図表示向けに経度・緯度順で出力しています。" +
  "CSVには測地系の個別記載がなく、測量精度での座標変換や一致を保証しません。";
const GEOJSON_GSI_ORIGIN = "https://hinanmap.gsi.go.jp/hinanjocp/";
const GEOJSON_GSI_NAME = "国土地理院 指定緊急避難場所・指定避難所データ";
const GEOJSON_SEARCH_KEYS = [
  "lat", "lon", "disasterType", "limit", "radiusKm", "prefectures",
] as const;

export type SearchSheltersGeoJsonOptions = Pick<
  SearchSheltersOptions,
  (typeof GEOJSON_SEARCH_KEYS)[number]
>;

/** Search only the package's reviewed GSI bundle and project the result.
 * A caller can neither supply the source nor pass in a mutable search
 * Result. In particular, no externally filtered pet selection can enter
 * the projection, even if its pet properties have already been removed.
 */
export function searchSheltersGeoJson(
  options: SearchSheltersGeoJsonOptions,
  now: Date = new Date(),
): Result<ShelterGeoJsonFeatureCollection> {
  if (
    !options || typeof options !== "object" ||
    (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null) ||
    Reflect.ownKeys(options).some(
      (key) => !(GEOJSON_SEARCH_KEYS as readonly PropertyKey[]).includes(key),
    )
  ) {
    return err("invalid-input", "GeoJSONは同梱データの検索条件のみ指定できます");
  }
  // Pass only the supported fields; do not spread caller options. This
  // also excludes inherited or non-enumerable data/overlay overrides.
  const result = searchShelters({
    lat: options.lat,
    lon: options.lon,
    disasterType: options.disasterType,
    limit: options.limit,
    radiusKm: options.radiusKm,
    prefectures: options.prefectures,
  });
  if (!result.ok) {
    return err(
      result.error.kind,
      result.error.kind === "invalid-input"
        ? "GeoJSONの避難場所検索条件が正しくありません"
        : "GeoJSON出力に必要な同梱避難場所データを読み込めません",
    );
  }
  return projectShelterGeoJson(result, now);
}

function projectShelterGeoJson(
  result: Extract<Result<ShelterSearchData>, { ok: true }>,
  now: Date,
): Result<ShelterGeoJsonFeatureCollection> {
  const manifest = result.data.manifest;
  if (!manifest) {
    return err(
      "invalid-input",
      "GeoJSON出力は出典・座標基準を確認した同梱データの検索結果に限ります（manifestなし・注入データは対象外）",
    );
  }
  const src = manifest.source;
  const text = (v: unknown): v is string =>
    typeof v === "string" && v.trim().length > 0;
  if (
    !src || src.name !== GEOJSON_GSI_NAME ||
    src.publicPageUrl !== GEOJSON_GSI_ORIGIN + "hinanbasho/koukaidate.html" ||
    src.emergencyCsvUrl !== GEOJSON_GSI_ORIGIN + "defaultFtpData/csv/mergeFromCity_2.csv" ||
    src.shelterCsvUrl !== GEOJSON_GSI_ORIGIN + "defaultFtpData/csv/mergeFromCity_1.csv" ||
    !text(src.attribution) || !text(src.licenseNote) || !text(manifest.retrievedAt) ||
    !text(result.disclaimer) || !Array.isArray(result.data.hits) ||
    result.source?.name !== src.name ||
    result.source?.url !== src.publicPageUrl ||
    result.source?.retrievedAt !== manifest.retrievedAt
  ) {
    return err(
      "invalid-input",
      "GeoJSON出力に必要な出典・取得日・免責が同梱manifestと一致しません",
    );
  }
  const source = {
    name: src.name,
    url: src.publicPageUrl,
    retrievedAt: manifest.retrievedAt,
    attribution: src.attribution,
    licenseNote: src.licenseNote,
  };
  const freshness = shelterDataFreshness(manifest, now);
  const updateCheck = shelterDataUpdateCheck(manifest, now);
  const disclaimer = result.disclaimer + " " + GEOJSON_USE_CAUTION;
  const features: ShelterGeoJsonFeature[] = [];
  for (const hit of result.data.hits) {
    if (
      !hit || (hit.kind !== "emergency" && hit.kind !== "shelter") ||
      !text(hit.name) || typeof hit.address !== "string" ||
      !text(hit.prefecture) || !text(hit.municipality) ||
      !text(hit.commonId) || !isShelterConditions(hit.conditions, hit.kind) ||
      !Array.isArray(hit.disasterTypes) ||
      hit.disasterTypes.some(
        (t) => !(DISASTER_TYPES as readonly string[]).includes(t),
      ) ||
      !Number.isFinite(hit.lat) || hit.lat < -90 || hit.lat > 90 ||
      !Number.isFinite(hit.lon) || hit.lon < -180 || hit.lon > 180
    ) {
      return err(
        "invalid-input",
        "GeoJSON出力できない避難場所レコード（座標・指定種別等が不正）を含みます。推測や補正は行いません",
      );
    }
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [hit.lon, hit.lat] },
      properties: {
        name: hit.name,
        address: hit.address,
        prefecture: hit.prefecture,
        municipality: hit.municipality,
        commonId: hit.commonId,
        kind: hit.kind,
        kindLabel: hit.kind === "emergency" ? "指定緊急避難場所" : "指定避難所",
        disasterTypes: [...hit.disasterTypes],
        conditions: resolveShelterConditions(hit),
        source: { ...source },
        dataFreshness: freshness,
        dataUpdateCheck: updateCheck,
        processing: GEOJSON_PROCESSING,
        disclaimer,
      },
    });
  }
  return ok(
    {
      type: "FeatureCollection",
      features,
      safetyKitJp: {
        coordinateOrder: "[lon, lat] (WGS84, RFC 7946)",
        coordinateBasis: GEOJSON_COORDINATE_BASIS,
        source,
        dataFreshness: freshness,
        dataUpdateCheck: updateCheck,
        processing: GEOJSON_PROCESSING,
        disclaimer,
        notes: [...GEOJSON_NOTES],
      },
    },
    result.source,
  );
}

/**
 * Freshness projection of the bundled dataset for machine-readable
 * surfaces (CLI JSON / MCP), where the human stale warning does not
 * reach. Unknown is explicit (stale: null), never encoded as fresh:
 * injected records have no bundled manifest, and a future or
 * unparseable retrievedAt must not read as age 0.
 */
export type ShelterDataFreshness =
  | {
      freshness: "known";
      retrievedAt: string;
      ageDays: number;
      stale: boolean;
      staleAfterDays: number;
    }
  | {
      freshness: "unknown";
      freshnessUnknownReason:
        | "no-manifest"
        | "invalid-retrieved-at"
        | "future-retrieved-at"
        | "invalid-now";
      retrievedAt: string | null;
      ageDays: null;
      stale: null;
      staleAfterDays: number;
    };

export function shelterDataFreshness(
  manifest: Pick<DataManifest, "retrievedAt"> | null | undefined,
  now: Date = new Date(),
): ShelterDataFreshness {
  const retrievedAt =
    typeof manifest?.retrievedAt === "string" && manifest.retrievedAt !== ""
      ? manifest.retrievedAt
      : null;
  const unknown = (
    freshnessUnknownReason: Extract<
      ShelterDataFreshness,
      { freshness: "unknown" }
    >["freshnessUnknownReason"],
  ): ShelterDataFreshness => ({
    freshness: "unknown",
    freshnessUnknownReason,
    retrievedAt,
    ageDays: null,
    stale: null,
    staleAfterDays: DATA_STALE_AFTER_DAYS,
  });
  if (!manifest) return unknown("no-manifest");
  const retrievedMs = parseDataRetrievalTime(retrievedAt);
  if (retrievedMs === null) return unknown("invalid-retrieved-at");
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return unknown("invalid-now");
  }
  if (retrievedMs > now.getTime()) return unknown("future-retrieved-at");
  const fresh = dataFreshness(manifest, now);
  if (!fresh) return unknown("invalid-retrieved-at");
  return { freshness: "known", ...fresh };
}

/**
 * Update-check projection of the bundled dataset for machine-readable
 * surfaces (CLI JSON / MCP), separate from `shelterDataFreshness`:
 * freshness judges the bundled generation's retrieval date, while
 * this reports the check record saved with that generation. A
 * missing or malformed record (legacy bundle, injected records) is
 * explicit `unknown` — never a successful or never-run check — and
 * even a succeeded record says nothing about checks after it.
 */
export type ShelterDataUpdateCheck = DataUpdateCheck;

export function shelterDataUpdateCheck(
  manifest: Pick<DataManifest, "retrievedAt" | "updateCheck"> | null | undefined,
  now: Date = new Date(),
): ShelterDataUpdateCheck {
  return dataUpdateCheck(manifest, now);
}

export interface SearchSheltersOptions {
  lat: number;
  lon: number;
  disasterType?: DisasterType;
  /**
   * true: return only shelters with a sourced "allowed" pet-accompaniment
   * record *in scope for this query*: when `disasterType` is given, a
   * record limited to other disaster types （地震時のみ可・風水害時×等）
   * does not pass, and a record limited to designated shelters does
   * not pass for an emergency-site row. Shelters whose status is
   * unknown (the vast majority — there is no official unified
   * dataset) and sourced "not-allowed" shelters are excluded.
   * Unknown does NOT mean not-allowed; check the municipality.
   * Omit/false applies no pet filter.
   */
  petAccompanied?: boolean;
  /**
   * Max hits to return (default 10). Must be a positive integer;
   * values above 1000 are clamped to 1000 (documented behavior).
   * NaN/Infinity/0/negative/fractional values are invalid-input.
   */
  limit?: number;
  /** Only hits within this radius. Must be finite and > 0. */
  radiusKm?: number;
  /** Limit search to these prefecture names/codes (default: all, cached) */
  prefectures?: string[];
  /** Override data directory (tests) */
  dataDir?: string;
  /** Inject records directly (tests); bypasses bundled data */
  records?: ShelterRecord[];
  /** Inject pet-status overlay records directly (tests) */
  petStatusRecords?: PetStatusRecord[];
  /**
   * Real attribution for injected `records` (name, http(s) url,
   * retrievedAt date). When given, it becomes the result source
   * instead of the generic injected-records label, so real datasets
   * injected by callers display their actual source and retrieval
   * date. Only valid together with `records`: attributing the
   * bundled GSI data to a caller source would misattribute it.
   */
  recordsSource?: SourceInfo;
  /**
   * Real attribution for injected `petStatusRecords`, returned as
   * `petSource`. Only valid together with `petStatusRecords`.
   */
  petStatusSource?: SourceInfo;
}

export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371.0088;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

let cache: {
  dataDir: string;
  generation: string;
  records: ShelterRecord[];
} | null = null;

function loadAllRecords(
  dataDir: string,
  prefectures: string[] | undefined,
  manifest: DataManifest,
): Result<ShelterRecord[]> {
  // Internal result, but still fully attributed (manifest source +
  // data retrieval date) so it can never surface with empty fields.
  const source = {
    name: manifest.source.name,
    url: manifest.source.publicPageUrl,
    retrievedAt: manifest.retrievedAt,
  };
  const wanted = prefectures
    ? PREFECTURES.filter(
        (p) => prefectures.includes(p.name) || prefectures.includes(p.code),
      )
    : PREFECTURES;
  if (wanted.length === 0) {
    return err("invalid-input", `unknown prefecture(s): ${prefectures?.join(",")}`);
  }
  // Use the entire manifest, not just its date: changed counts or
  // attribution must not reuse records read under a different snapshot.
  const generation = JSON.stringify(manifest);
  if (!prefectures && cache?.dataDir === dataDir && cache.generation === generation) {
    return ok(cache.records, source);
  }
  const changedDuringRead = () =>
    err<ShelterRecord[]>("parse", "shelter dataset changed during the read; retry after the update completes");
  const records: ShelterRecord[] = [];
  for (const pref of wanted) {
    const res = loadPrefectureRows(pref.code, dataDir);
    if (!res.ok) return res;
    if (res.source.retrievedAt !== source.retrievedAt ||
        res.source.name !== source.name || res.source.url !== source.url) {
      return changedDuringRead();
    }
    for (const row of res.data.rows) {
      records.push({
        kind: row[0] === 0 ? "emergency" : "shelter",
        name: row[1],
        address: row[2],
        lat: row[3],
        lon: row[4],
        disasterTypes: disasterTypesFromMask(row[5]),
        prefecture: res.data.prefecture,
        municipality: row[6],
        commonId: row[7],
        conditions: shelterConditionsFromRow(row),
      });
    }
  }
  // The updater can replace files while we read. Verify that the
  // starting manifest is still current before publishing or caching.
  const latest = loadManifest(dataDir);
  if (!latest.ok) return latest;
  if (JSON.stringify(latest.data) !== generation) return changedDuringRead();
  if (!prefectures) cache = { dataDir, generation, records };
  return ok(records, source);
}

// C0 control characters other than tab/LF/CR, and DEL (Q-09 slices
// 53-57): injected record/source text is printed to terminals
// verbatim, so a raw ESC there is invalid input, never a hit.
const DISALLOWED_TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
const hasDisallowedTextControl = (v: unknown): boolean =>
  typeof v === "string" && DISALLOWED_TEXT_CONTROL.test(v);

export function searchShelters(
  options: SearchSheltersOptions,
): Result<ShelterSearchData> {
  // Validate every option before touching the filesystem: an invalid
  // filter must be an invalid-input error, never a silent empty (or
  // unfiltered) ok that reads as "no shelters".
  if (typeof options !== "object" || options === null) {
    return err("invalid-input", "options must be an object");
  }
  const { lat, lon } = options;
  if (
    typeof lat !== "number" || typeof lon !== "number" ||
    !Number.isFinite(lat) || !Number.isFinite(lon) ||
    lat < -90 || lat > 90 || lon < -180 || lon > 180
  ) {
    return err("invalid-input", `invalid coordinates: lat=${lat} lon=${lon}`);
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
  const limit = Math.min(options.limit ?? 10, 1000);
  if (
    options.radiusKm !== undefined &&
    (typeof options.radiusKm !== "number" ||
      !Number.isFinite(options.radiusKm) || options.radiusKm <= 0)
  ) {
    return err(
      "invalid-input",
      `radiusKm must be a finite number > 0, got ${options.radiusKm}`,
    );
  }
  if (
    options.disasterType !== undefined &&
    !(DISASTER_TYPES as readonly string[]).includes(options.disasterType)
  ) {
    return err(
      "invalid-input",
      `unknown disasterType: ${JSON.stringify(options.disasterType)} ` +
        `(expected one of ${DISASTER_TYPES.join(", ")})`,
    );
  }
  if (
    options.petAccompanied !== undefined &&
    typeof options.petAccompanied !== "boolean"
  ) {
    return err(
      "invalid-input",
      `petAccompanied must be a boolean, got ${typeof options.petAccompanied}`,
    );
  }
  let prefectureNames: string[] | undefined;
  if (options.prefectures !== undefined) {
    if (!Array.isArray(options.prefectures) || options.prefectures.length === 0) {
      return err(
        "invalid-input",
        "prefectures must be a non-empty array of prefecture names/codes",
      );
    }
    const unknown = options.prefectures.filter(
      (p) => !PREFECTURES.some((pref) => pref.name === p || pref.code === p),
    );
    if (unknown.length > 0) {
      return err(
        "invalid-input",
        `unknown prefecture(s): ${unknown.map((p) => JSON.stringify(p)).join(", ")}`,
      );
    }
    prefectureNames = PREFECTURES.filter(
      (pref) =>
        options.prefectures!.includes(pref.name) ||
        options.prefectures!.includes(pref.code),
    ).map((pref) => pref.name);
  }
  if (options.records !== undefined && !Array.isArray(options.records)) {
    return err("invalid-input", "records must be an array");
  }
  if (options.records !== undefined) {
    // Injected records are an entry point too: a malformed element
    // (null, NaN coordinates, unknown disaster type, ...) must be
    // invalid-input, never a crash or an ok hit with distanceKm NaN
    // that silently bypasses the radius filter.
    for (const [i, r] of options.records.entries()) {
      const bad = (field: string) =>
        err<ShelterSearchData>(
          "invalid-input",
          `records[${i}].${field} is invalid`,
        );
      if (typeof r !== "object" || r === null) return bad("(record)");
      if (r.kind !== "emergency" && r.kind !== "shelter") return bad("kind");
      if (typeof r.name !== "string" || r.name.length === 0 ||
          hasDisallowedTextControl(r.name)) return bad("name");
      for (const field of ["address", "prefecture", "municipality", "commonId"] as const) {
        if (typeof r[field] !== "string" ||
            hasDisallowedTextControl(r[field])) return bad(field);
      }
      if (
        typeof r.lat !== "number" || !Number.isFinite(r.lat) ||
        r.lat < -90 || r.lat > 90
      ) return bad("lat");
      if (
        typeof r.lon !== "number" || !Number.isFinite(r.lon) ||
        r.lon < -180 || r.lon > 180
      ) return bad("lon");
      if (
        !Array.isArray(r.disasterTypes) ||
        r.disasterTypes.some(
          (t) => !(DISASTER_TYPES as readonly string[]).includes(t),
        )
      ) return bad("disasterTypes");
      // Conditions, when injected, must be a valid shape for the
      // kind: a malformed field must not read as 記載なし or hide an
      // acceptance limit behind not-applicable.
      if (
        r.conditions !== undefined &&
        !isShelterConditions(r.conditions, r.kind)
      ) return bad("conditions");
    }
  }
  if (
    options.petStatusRecords !== undefined &&
    !Array.isArray(options.petStatusRecords)
  ) {
    return err("invalid-input", "petStatusRecords must be an array");
  }
  const validateInjectedSource = (
    source: SourceInfo | undefined,
    field: "recordsSource" | "petStatusSource",
    recordsField: "records" | "petStatusRecords",
  ): Result<ShelterSearchData> | null => {
    if (source === undefined) return null;
    if (options[recordsField] === undefined) {
      return err(
        "invalid-input",
        `${field} is only valid together with ${recordsField}`,
      );
    }
    if (
      typeof source !== "object" || source === null ||
      typeof source.name !== "string" || source.name.trim().length === 0 ||
      typeof source.url !== "string" || !/^https?:\/\//.test(source.url) ||
      typeof source.retrievedAt !== "string" ||
      hasDisallowedTextControl(source.name) ||
      hasDisallowedTextControl(source.url) ||
      hasDisallowedTextControl(source.retrievedAt) ||
      Number.isNaN(Date.parse(source.retrievedAt)) ||
      (source.publishedAt !== undefined &&
        (typeof source.publishedAt !== "string" || hasDisallowedTextControl(source.publishedAt)))
    ) {
      return err(
        "invalid-input",
        `${field} needs a non-empty name, an http(s) url, a valid retrievedAt date and well-formed optional publishedAt text`,
      );
    }
    return null;
  };
  const badRecordsSource = validateInjectedSource(
    options.recordsSource, "recordsSource", "records",
  );
  if (badRecordsSource) return badRecordsSource;
  const badPetSource = validateInjectedSource(
    options.petStatusSource, "petStatusSource", "petStatusRecords",
  );
  if (badPetSource) return badPetSource;
  if (
    options.dataDir !== undefined &&
    (typeof options.dataDir !== "string" || options.dataDir.length === 0)
  ) {
    return err("invalid-input", "dataDir must be a non-empty string");
  }
  const dataDir = options.dataDir ?? getDataDir();

  // Injected records: do not even load the bundled manifest, so its
  // attribution/retrieval date can never leak into the result.
  let manifest: DataManifest | null = null;
  if (!options.records) {
    const manifestRes = loadManifest(dataDir);
    if (!manifestRes.ok) return manifestRes;
    manifest = manifestRes.data;
  }

  let records: ShelterRecord[];
  if (options.records) {
    // The prefecture filter applies to injected records too.
    records = prefectureNames
      ? options.records.filter((r) => prefectureNames.includes(r.prefecture))
      : options.records;
  } else {
    const loaded = loadAllRecords(dataDir, options.prefectures, manifest!);
    if (!loaded.ok) return loaded;
    records = loaded.data;
  }

  const typeBit = options.disasterType
    ? DISASTER_TYPE_BIT[options.disasterType]
    : 0;

  // Pet overlay: injected records win; injected shelter records without
  // an overlay stay all-unknown; otherwise load the bundled overlay.
  // A malformed overlay fails the search instead of guessing statuses.
  let petRecords: PetStatusRecord[];
  let petSource: SourceInfo | null;
  if (options.petStatusRecords) {
    petRecords = options.petStatusRecords;
    // Copy: the returned petSource must not alias the caller's
    // object, or mutating either side rewrites the attribution.
    petSource = options.petStatusSource ? { ...options.petStatusSource } : null;
  } else if (options.records) {
    petRecords = [];
    petSource = null;
  } else {
    const petRes = loadPetStatus(dataDir);
    if (!petRes.ok) return petRes;
    petRecords = petRes.data.records;
    // Empty overlay = no overlay used: petSource is null (per type
    // doc), never a check-time date dressed as a data date. With
    // records, attribution is the overlay file in this repo (http),
    // never a local absolute path that would leak via MCP/CLI.
    petSource = petRecords.length
      ? {
          ...petRes.source,
          url: "https://github.com/git-ksk/safety-kit-jp/blob/main/packages/data/data/pet-status.json",
        }
      : null;
  }

  // Index the overlay once (commonId and name) instead of scanning
  // every pet record for every shelter row: nationwide search over
  // ~200k rows against the full overlay took seconds. Candidates for
  // a row are the union of its commonId and name buckets, which is
  // exactly the set petStatusForShelter could match (or be poisoned
  // by), so its semantics — including contradiction -> unknown — are
  // unchanged.
  const petByCommonId = new Map<string, PetStatusRecord[]>();
  const petByName = new Map<string, PetStatusRecord[]>();
  for (const rec of petRecords) {
    if (typeof rec !== "object" || rec === null) continue;
    if (typeof rec.commonId === "string" && rec.commonId) {
      const bucket = petByCommonId.get(rec.commonId) ?? [];
      bucket.push(rec);
      petByCommonId.set(rec.commonId, bucket);
    }
    if (typeof rec.name === "string") {
      const bucket = petByName.get(rec.name) ?? [];
      bucket.push(rec);
      petByName.set(rec.name, bucket);
    }
  }
  const petCandidates = (r: ShelterRecord): PetStatusRecord[] => {
    const byId = r.commonId ? petByCommonId.get(r.commonId) : undefined;
    const byName = petByName.get(r.name);
    if (!byId) return byName ?? [];
    if (!byName) return byId;
    return [...new Set([...byId, ...byName])];
  };

  const hits: ShelterHit[] = [];
  for (const r of records) {
    if (options.disasterType) {
      if (r.kind !== "emergency") continue;
      const mask = r.disasterTypes.reduce(
        (m, t) => m | DISASTER_TYPE_BIT[t],
        0,
      );
      if ((mask & typeBit) === 0) continue;
    }
    const distanceKm = haversineKm(lat, lon, r.lat, r.lon);
    if (options.radiusKm !== undefined && distanceKm > options.radiusKm) {
      continue;
    }
    const pet = petStatusForShelter(r, petCandidates(r), {
      disasterType: options.disasterType,
    });
    if (options.petAccompanied && pet.status !== "allowed") continue;
    // Copy disasterTypes: hits must not alias the (possibly cached
    // or caller-owned) record array, or mutating a hit would
    // rewrite the designation later searches filter on. Conditions
    // are likewise resolved to a fresh copy, with absence becoming
    // explicit not-collected (never 記載なし）.
    hits.push({
      ...r,
      disasterTypes: [...r.disasterTypes],
      conditions: resolveShelterConditions(r),
      distanceKm,
      pet,
    });
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);

  return ok(
    {
      hits: hits.slice(0, limit),
      manifest,
      petSource,
      petCoverage: {
        records: petRecords.length,
        allowed: petRecords.filter((r) => r?.status === "allowed").length,
        notAllowed: petRecords.filter((r) => r?.status === "not-allowed").length,
      },
    },
    options.records
      ? // Copy a caller-supplied recordsSource, never alias it.
        options.recordsSource
        ? { ...options.recordsSource }
        : {
            // Injected records were not retrieved from the bundled GSI
            // dataset, so do not attribute them to it or borrow its
            // retrieval date. retrievedAt is the search/assembly time.
            name: "注入された避難所レコード（同梱データ未使用）",
            url: "injected-records",
            retrievedAt: new Date().toISOString(),
          }
      : {
          name: manifest!.source.name,
          url: manifest!.source.publicPageUrl,
          retrievedAt: manifest!.retrievedAt,
        },
  );
}
