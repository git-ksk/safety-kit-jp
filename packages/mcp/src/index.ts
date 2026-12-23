import {
  DISASTER_TYPES,
  GENERAL_DISCLAIMER,
  HAZARD_LAYERS,
  QUAKE_SCALES,
  WARNING_LOCALES,
  formatWarnings,
  geocodeAddress,
  getElevation,
  getHazardAt,
  getQuakes,
  quakeForDisplay,
  quakesFreshness,
  getSeismicHazard,
  getTsunami,
  getTyphoons,
  getRiverFloodForecasts,
  getTornadoBulletins,
  getShortHeavyRainBulletins,
  getVolcanoObservations,
  fetchWbgtObservationMonth,
  fetchHeatAlertArchive,
  getWarnings,
  isWarningLocale,
  selectWarningsForLimit,
  type DisasterType,
  type ElevationData,
  type ElevationPoint,
  type GeocodeAddressOptions,
  type GeocodeData,
  type GetHazardOptions,
  type GetQuakesOptions,
  type GetSeismicHazardOptions,
  type GetTsunamiOptions,
  type GetTyphoonsOptions,
  type GetWarningsOptions,
  type HazardAtPoint,
  type HazardLayerId,
  type JshisCase,
  type Quake,
  type SeismicHazardData,
  type SeismicHazardPoint,
  type TsunamiData,
  type TyphoonsData,
  type Result,
  type SourceInfo,
  type WarningLocale,
  type WarningsData,
} from "@safety-kit-jp/core";
import {
  searchShelters,
  shelterDataFreshness,
  shelterDataUpdateCheck,
  type SearchSheltersOptions,
  type ShelterSearchData,
} from "@safety-kit-jp/shelters";

/**
 * MCP (Model Context Protocol) adapter for safety-kit-jp.
 *
 * Dependency-free stdio JSON-RPC implementation of the MCP subset this
 * package needs: `initialize`, `ping`, `tools/list`, and `tools/call`.
 * Keeping it dependency-free preserves the offline-first property: the
 * shelter tool works with no network and no extra install step.
 *
 * Fail-closed rules, same as the rest of safety-kit-jp:
 * - Arguments are validated strictly (unknown keys are rejected).
 * - A failed fetch is returned as a tool error (`isError: true`) with the
 *   underlying error kind/message; data is never fabricated.
 * - Every tool result carries the disclaimer below. Results that
 *   involved a data source also carry source attribution and
 *   timestamps (inside the `source` object from core/shelters) —
 *   including error results, where `source.retrievedAt` is the
 *   attempt time. Pure argument-validation errors carry the
 *   disclaimer but no source (no data was fetched).
 * - get_warnings with an `area` that matches no forecast area in the
 *   JMA bulletin is an error, never an empty all-clear; the same
 *   holds for `municipality` at municipality granularity.
 * - get_tsunami reports "no-bulletin-in-feed" / "cancelled" /
 *   expired forecast-only bulletins as exactly that, never as an
 *   all-clear; qualitative heights （巨大/高い） stay non-numeric.
 * - get_typhoons reports "no-bulletin-in-feed" / "cancelled" /
 *   ended / stale bulletins as exactly that, never as "no typhoon /
 *   no approach"; the forecast circle is a 70% center-probability
 *   circle, not the storm's size.
 * - get_river_flood_forecasts reports no-bulletin / no-match /
 *   stale-only / incomplete reads and bulletin cancellations as
 *   exactly that, never as "no flood warning / safe"; the latest
 *   bulletin per forecast area is a current-state candidate only,
 *   and only designated rivers are covered.
 */

/** Shared general disclaimer (core GENERAL_DISCLAIMER), re-exported. */
export const DISCLAIMER = GENERAL_DISCLAIMER;

export const SERVER_INFO = { name: "safety-kit-jp", version: "0.1.0" } as const;

/** Protocol versions whose tools subset this server implements. */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
] as const;

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

/** P2P地震情報 scale values accepted by get_quakes (defined in core). */
export { QUAKE_SCALES };

export interface McpDeps {
  fetchWbgtObservationMonth?: typeof fetchWbgtObservationMonth;
  fetchHeatAlertArchive?: typeof fetchHeatAlertArchive;
  searchShelters: (options: SearchSheltersOptions) => Result<ShelterSearchData>;
  getWarnings: (options: GetWarningsOptions) => Promise<Result<WarningsData>>;
  getQuakes: (options: GetQuakesOptions) => Promise<Result<Quake[]>>;
  getTsunami: (options: GetTsunamiOptions) => Promise<Result<TsunamiData>>;
  getTyphoons: (options: GetTyphoonsOptions) => Promise<Result<TyphoonsData>>;
  getRiverFloodForecasts?: typeof getRiverFloodForecasts;
  getTornadoBulletins?: typeof getTornadoBulletins;
  getShortHeavyRainBulletins?: typeof getShortHeavyRainBulletins;
  getVolcanoObservations?: typeof getVolcanoObservations;
  getHazardAt: (options: GetHazardOptions) => Promise<Result<HazardAtPoint>>;
  geocodeAddress: (
    address: string,
    options?: GeocodeAddressOptions,
  ) => Promise<Result<GeocodeData>>;
  getElevation: (point: ElevationPoint) => Promise<Result<ElevationData>>;
  getSeismicHazard: (
    point: SeismicHazardPoint,
    options?: GetSeismicHazardOptions,
  ) => Promise<Result<SeismicHazardData>>;
}

export const defaultDeps: McpDeps = {
  fetchWbgtObservationMonth,
  fetchHeatAlertArchive,
  getTornadoBulletins,
  getShortHeavyRainBulletins,
  getVolcanoObservations,
  searchShelters,
  getWarnings,
  getQuakes,
  getTsunami,
  getTyphoons,
  getRiverFloodForecasts,
  getHazardAt,
  geocodeAddress,
  getElevation,
  getSeismicHazard,
};

/** Hazard layer ids accepted by get_hazard, in core's layer order. */
export const HAZARD_LAYER_IDS: readonly HazardLayerId[] = HAZARD_LAYERS.map(
  (l) => l.id,
);


/**
 * Common structuredContent envelope for every tool (Q-05 contract):
 * success is { ok:true, data, source, disclaimer }, failure is
 * { ok:false, error:{kind,message,code?}, source?, disclaimer }.
 * Unknown is never encoded as an empty success.
 */
export const RESULT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    data: {},
    error: {
      type: "object",
      properties: {
        kind: { type: "string" },
        message: { type: "string" },
        code: { type: "string" },
      },
      required: ["kind", "message"],
      additionalProperties: false,
    },
    source: {
      type: "object",
      properties: {
        name: { type: "string" },
        url: { type: "string" },
        retrievedAt: { type: "string" },
      },
      required: ["name", "url", "retrievedAt"],
      additionalProperties: true,
    },
    disclaimer: { type: "string" },
  },
  required: ["ok", "disclaimer"],
  additionalProperties: false,
  anyOf: [
    {
      properties: { ok: { const: true } },
      required: ["data", "source"],
      not: { required: ["error"] },
    },
    {
      properties: { ok: { const: false } },
      required: ["error"],
      not: { required: ["data"] },
    },
  ],
} as const;

const QUAKES_OUTPUT_SCHEMA = {
  ...RESULT_OUTPUT_SCHEMA,
  properties: {
    ...RESULT_OUTPUT_SCHEMA.properties,
    quakesFreshness: {
      type: "object",
      properties: {
        newestQuakeTime: { type: ["string", "null"] },
        retrievedAt: { type: "string" },
        freshness: { enum: ["known", "unknown"] },
        freshnessUnknownReason: {
          enum: ["no-quakes", "invalid-quake-time", "invalid-retrieved-at", "future-quake-time"],
        },
        ageAtRetrievalMinutes: { type: ["integer", "null"], minimum: 0 },
        stale: { type: ["boolean", "null"] },
      },
      required: ["newestQuakeTime", "retrievedAt", "freshness", "ageAtRetrievalMinutes", "stale"],
      additionalProperties: false,
      anyOf: [
        {
          properties: {
            freshness: { const: "known" },
            newestQuakeTime: { type: "string" },
            ageAtRetrievalMinutes: { type: "integer" },
            stale: { type: "boolean" },
          },
          not: { required: ["freshnessUnknownReason"] },
        },
        {
          properties: {
            freshness: { const: "unknown" },
            ageAtRetrievalMinutes: { type: "null" },
            stale: { type: "null" },
          },
          required: ["freshnessUnknownReason"],
        },
      ],
    },
  },
  anyOf: [
    { ...RESULT_OUTPUT_SCHEMA.anyOf[0], required: ["data", "source", "quakesFreshness"] },
    {
      ...RESULT_OUTPUT_SCHEMA.anyOf[1],
      not: { anyOf: [{ required: ["data"] }, { required: ["quakesFreshness"] }] },
    },
  ],
} as const;

const SHELTERS_OUTPUT_SCHEMA = {
  ...RESULT_OUTPUT_SCHEMA,
  properties: {
    ...RESULT_OUTPUT_SCHEMA.properties,
    dataFreshness: {
      type: "object",
      properties: {
        freshness: { enum: ["known", "unknown"] },
        freshnessUnknownReason: {
          enum: [
            "no-manifest",
            "invalid-retrieved-at",
            "future-retrieved-at",
            "invalid-now",
          ],
        },
        retrievedAt: { type: ["string", "null"] },
        ageDays: { type: ["integer", "null"], minimum: 0 },
        stale: { type: ["boolean", "null"] },
        staleAfterDays: { type: "integer", minimum: 0 },
      },
      required: ["freshness", "retrievedAt", "ageDays", "stale", "staleAfterDays"],
      additionalProperties: false,
      anyOf: [
        {
          properties: {
            freshness: { const: "known" },
            retrievedAt: { type: "string" },
            ageDays: { type: "integer" },
            stale: { type: "boolean" },
          },
          not: { required: ["freshnessUnknownReason"] },
        },
        {
          properties: {
            freshness: { const: "unknown" },
            ageDays: { type: "null" },
            stale: { type: "null" },
          },
          required: ["freshnessUnknownReason"],
        },
      ],
    },
    dataUpdateCheck: {
      anyOf: [
        {
          type: "object",
          properties: { status: { const: "unknown" } },
          required: ["status"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { status: { const: "never-run" } },
          required: ["status"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            status: { const: "succeeded" },
            attemptedAt: { type: "string" },
            checkedAt: { type: "string" },
            changed: { type: "boolean" },
          },
          required: ["status", "attemptedAt", "checkedAt", "changed"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            status: { const: "failed" },
            attemptedAt: { type: "string" },
            lastSucceededAt: { type: ["string", "null"] },
          },
          required: ["status", "attemptedAt", "lastSucceededAt"],
          additionalProperties: false,
        },
      ],
    },
  },
  anyOf: [
    {
      ...RESULT_OUTPUT_SCHEMA.anyOf[0],
      required: ["data", "source", "dataFreshness", "dataUpdateCheck"],
    },
    {
      ...RESULT_OUTPUT_SCHEMA.anyOf[1],
      not: {
        anyOf: [
          { required: ["data"] },
          { required: ["dataFreshness"] },
          { required: ["dataUpdateCheck"] },
        ],
      },
    },
  ],
} as const;

export const TOOLS = [
  {
    name: "search_shelters",
    description:
      "座標の近くにある指定緊急避難場所・指定避難所を距離順に検索する（同梱データでオフライン動作）。" +
      "disasterType を指定すると、その災害種別に指定された指定緊急避難場所のみを返す" +
      "（指定避難所は災害種別ごとに指定されていないため除外される）。" +
      "各結果には pet（ペット同行可否: allowed / not-allowed / unknown、出典・取得日（source.retrievedAt）付き）が付く。" +
      "pet には適用範囲（disasterTypes=この災害種別のみ、notAllowedDisasterTypes=出典が不可と明記した災害種別、" +
      "appliesTo=shelter/emergency/both）も付く場合があり、条件付きの可否を無条件と読んではならない。" +
      "petAccompanied=true は公式出典で同行可と確認できた避難所のみを返す" +
      "（disasterType 指定時はその種別に適用される可のみ。地震時のみ可・風水害時不可の施設は洪水検索では返らない）。" +
      "全国統一データはなく収録はごく一部のため、unknown・未表示は同行不可を意味しない。" +
      "各結果には conditions（指定ごとの条件: remarks=備考、acceptedPersons=受入対象者、" +
      "mayorNotes=その他市町村長が必要と認める事項）も付く。" +
      "status=stated は原文そのまま（階指定や受入対象の限定を推定・拡張せず原文で示すこと）、" +
      "not-stated は原票の空欄（記載なし。条件なし・開設中を意味しない）、" +
      "not-applicable はその指定種別に項目自体がない、" +
      "not-collected はこのデータ版が条件欄を収録しておらず不明（記載なしと読んではならない）。" +
      "条件は施設ではなく指定単位であり、共通IDだけで別指定と結合しないこと。" +
      "dataFreshness は同梱データ取得からの満日数（ageDays）と鮮度判定。staleAfterDays=30を超える満31日以上でstale=trueとなり、指定が変更されている可能性がある。" +
      "freshness=unknown（stale=null）は判定不能であり、新鮮とは読んではならない。" +
      "dataUpdateCheck は同梱版に保存された更新照合の記録で、dataFreshness（取得日からの鮮度）とは別。" +
      "status=unknown は記録なし・不正で未実行か旧記録か判定不能であり、照合成功・最新とは読んではならない。" +
      "succeeded も同梱版時点の記録にすぎず、以降の照合結果は不明。" +
      "出典：国土地理院 指定緊急避難場所・指定避難所データをもとに safety-kit-jp が加工して作成" +
      "（都道府県別JSONへの変換等の編集・加工を行っている。表示する際は出典と加工した旨を併記すること）。" +
      "ペット可否の出典は各自治体公式情報。",
    inputSchema: {
      type: "object",
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90, description: "緯度" },
        lon: { type: "number", minimum: -180, maximum: 180, description: "経度" },
        disasterType: {
          type: "string",
          enum: [...DISASTER_TYPES],
          description:
            "災害種別: flood=洪水 landslide=崖崩れ・土石流・地滑り storm-surge=高潮 " +
            "earthquake=地震 tsunami=津波 fire=大規模な火事 inland-flood=内水氾濫 volcano=火山現象",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        radiusKm: { type: "number", exclusiveMinimum: 0, description: "検索半径（km）" },
        petAccompanied: {
          type: "boolean",
          description:
            "true で公式出典によりペット同行可と確認できた避難所のみ返す。" +
            "disasterType と併用時は、その災害種別に適用される可のみ" +
            "（適用範囲外・不可明記の種別では返らない）。" +
            "可否不明（大半）と同行不可は除外される。不明は不可ではない",
        },
        prefectures: {
          type: "array",
          items: { type: "string" },
          description: "検索対象の都道府県名またはコード（例: 神奈川県 / 14）。省略時は全国",
        },
      },
      required: ["lat", "lon"],
      additionalProperties: false,
    },
    outputSchema: SHELTERS_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_warnings",
    description:
      "気象庁が現在発表中の気象警報・注意報を取得する（防災情報XML、要ネットワーク）。" +
      "area で地域名（例: 神奈川）または地域コード前方一致で絞り込める。" +
      "集約通報にない地域名（typo等）は「警報なし」ではなくエラーになる" +
      "（既知地域で警報なしの場合は空リスト＋areaFilter.matchedAreas）。" +
      "municipality で市町村単位（集約通報の市町村等ブロック）の警報を" +
      "municipalityWarnings に絞り込める（市町村名の部分一致または" +
      "市町村コード前方一致、area と併用可。同名市町村が複数都道府県に" +
      "ある場合や広すぎる指定は、一致名とコードを示すエラーになる。" +
      "area との併用で確認できるのは都道府県コードの一致までで、予報区への所属は保証しない。" +
      "県の一致を確認できなければ市町村の範囲は unknown であり、0件を警報なしと読まない）。" +
      "未知の市町村や市町村ブロックが" +
      "ない場合は予報区単位の結果で代用せずエラーになる。各項目の granularity" +
      "（forecast-area / municipality）が粒度を示す。市町村マスタ" +
      "（municipalities、約1800件）は応答サイズのため返さず、" +
      "municipalityFilter.matchedMunicipalities で対象を示す。" +
      "lang（ja/easy=やさしい日本語/en）を指定すると辞書変換した localizedWarnings も返す" +
      "（重大度順、辞書にない警報名は元の日本語＋未翻訳マーカーで推測しない。" +
      "地域名は固有名詞のため未翻訳。guidance は一般的な注意で公式の避難指示ではない）。" +
      "limit（既定200、最大1000）で切り詰める場合は特別警報＞警報＞区分不明＞注意報の順に残し" +
      "（同順位は電文順、返却順は電文順。市町村単位・localizedWarnings も同じ選別）、" +
      "totalCount / truncated / truncatedCount / omittedLevelCounts" +
      "（市町村は municipalityTotalCount / municipalityTruncated / municipalityTruncatedCount /" +
      " municipalityOmittedLevelCounts）で省略分を示す。" +
      "切り詰められた結果を対象地域の全件・警報なし・安全と読んではならない。" +
      "scope が各配列・件数・省略数の範囲を示す（warnings / totalCount 等は " +
      "scope.warnings（localizedWarnings も同じ）、" +
      "municipalityWarnings / municipalityTotalCount 等は " +
      "scope.municipalityWarnings（localizedMunicipalityWarnings も同じ）、" +
      "areas は scope.areas）。kind=nationwide は全国、" +
      "filtered は指定地域への絞り込み（query と一致した予報区／市町村付き）、" +
      "unavailable はその粒度のデータ自体がなく不明（0件・警報なしではない）、" +
      "unknown は絞り込みの証明がなく範囲を断定できないことを示す。" +
      "area のみ指定では市町村単位は全国のまま、municipality のみ指定では" +
      "予報区単位は全国のままなので、他地域の特別警報等を地元のものと読まないこと。" +
      "出典：気象庁。",
    inputSchema: {
      type: "object",
      properties: {
        area: { type: "string", description: "地域名の部分一致または地域コードの前方一致" },
        municipality: {
          type: "string",
          description:
            "市町村名の部分一致または市町村コードの前方一致（市町村単位の警報を municipalityWarnings に絞り込む）",
        },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
        lang: {
          type: "string",
          enum: [...WARNING_LOCALES],
          description:
            "localizedWarnings の言語: ja=日本語 easy=やさしい日本語 en=英語（省略時は付けない）",
        },
      },
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_quakes",
    description:
      "最近の地震情報を取得する（P2P地震情報API、要ネットワーク。レート制限のため1回1リクエスト）。" +
      "minScale は P2P の震度スケール値（10=震度1, 30=震度3, 45=震度5弱, 50=震度5強, 55=震度6弱, 60=震度6強, 70=震度7）。" +
      "震度不明（maxScale -1）の地震は閾値未満と断定できないため、minScale 指定時も除外しない。" +
      "取得した報告を統合せずに返し、issueType/issuedAt/correct は当該報告の発表種類・発表時刻・訂正区分です。" +
      "tsunami は報告時点の国内への津波区分（None=心配なし/Unknown=不明/Checking=確認中/NonEffective=若干の海面変動/Watch=津波注意報/Warning=津波予報あり・種類不明）です。" +
      "Warning だけでは警報・注意報の種類や対象沿岸は分かりません。tsunami が無い場合は不明であり、津波なしではありません。" +
      "foreignTsunami は報告時点の海外での津波区分（None=心配なし/Unknown=不明/Checking=確認中/NonEffectiveNearby=震源近傍で小さな津波の可能性・被害の心配なし/WarningNearby=震源近傍で津波の可能性/WarningPacific=太平洋で津波の可能性/WarningPacificWide=太平洋の広域で津波の可能性/WarningIndian=インド洋で津波の可能性/WarningIndianWide=インド洋の広域で津波の可能性/Potential=この規模では一般に津波の可能性）で、国内区分とは独立です。" +
      "quakesFreshness は取得・絞り込み後の一覧で最も新しい地震の発生時刻を基にし、stale=true は発生から24時間を超えたことを示します。" +
      "報告の発表・訂正時刻、最近地震がないこと、現在の状況を示すものではありません。" +
      "freshness=unknown の場合は最新状況を未確認として扱ってください。" +
      "foreignTsunami が無い場合も不明であり、海外で津波なしではありません。現在の状況は判定せず、現在の国内津波情報は get_tsunami を確認してください。depthKm=0 は「ごく浅い」を表します。lat/lon が両方そろわなければ震源位置は不明です。" +
      "出典：P2P地震情報。",
    inputSchema: {
      type: "object",
      properties: {
        minScale: { type: "integer", enum: [...QUAKE_SCALES] },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
      },
      additionalProperties: false,
    },
    outputSchema: QUAKES_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_tsunami",
    description:
      "気象庁の津波警報・注意報・予報（電文VTSE41/VTSE42）の現在状態を取得する" +
      "（防災情報XML長期フィードの最新通常電文から再構成、要ネットワーク。訓練・試験電文は除く）。" +
      "state は active（大津波警報/津波警報/津波注意報が発表中）/ forecast-only（津波予報（若干の海面変動）のみ）/" +
      "cleared（解除・津波なしのみ）/ cancelled（最新電文が取消で、解除とは異なり現在状態は不明）/" +
      "no-bulletin-in-feed（フィード期間内に電文なし。警報が発表されていない証明ではない）/ unknown。" +
      "expired=true は有効期限を過ぎた電文で、現在の状態として扱ってはならない。" +
      "stale=true は発表から24時間以上過ぎた電文（鮮度注意）で、現在の状態とは限らない。" +
      "hasUnknownGrade=true は区分不明の予報区が混在し、その予報区は安全・解除とは言えない" +
      "（active と併記される場合も全体を解除と読んではならない）。" +
      "state/globalState は電文全体の状態で、area 絞り込み後も変わらない。" +
      "絞り込み後の状態は filteredState / areaFilter.state、全体の区分別件数は gradeCounts。" +
      "area で津波予報区名の完全一致・前方一致（例: 宮城県 / 宮城）または予報区コード完全一致で絞り込める" +
      "（複数予報区に一致する場合は候補を示すエラー）。" +
      "最新の電文に載っていない沿岸は「警報なし」ではなくエラーになる" +
      "（電文なし・取消では状態を返し、areaFilter.unresolved=true で指定沿岸は不明と示す）。" +
      "limit で切り詰める場合は深刻度順（区分不明は注意報・予報・解除より先）に返し、" +
      "truncatedCount と omittedGradeCounts で省略分を示す。" +
      "各項目の grade（major-warning/warning/advisory/forecast/cleared/none/unknown）と" +
      "kindName（公式表現そのまま）、maxHeight.description（巨大/高い/１０ｍ超など公式表現。" +
      "valueMeters は電文の数値で点予測ではなく、巨大/高いでは付かない。" +
      "同じ数値10でも「１０ｍ」は5m超10m以下の区分、「１０ｍ超」は10mを超える区分。" +
      "必ず公式表現をそのまま示し、description がなければ高さ区分は不明）、" +
      "firstHeight（到達予想は予報区内で最も早い第一波の時刻、または定性表現 condition そのまま）を返す。" +
      "電文に載っていない沿岸は不明であり安全を意味しない。出典：気象庁。",
    inputSchema: {
      type: "object",
      properties: {
        area: {
          type: "string",
          description: "津波予報区名の完全一致・前方一致または予報区コードの完全一致（複数一致はエラー）",
        },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_tornado_bulletins",
    description: "気象庁の随時長期フィードに載る竜巻注意・目撃の電文（VPHW50/51）を最大8件照会。発表・訂正、記載期限と期限経過、発表区域・出典を返す。発表区域は電文の発表細分で、一次細分区域や竜巻の発生地点と同一とは限らない。未掲載・期限経過・未確認分は安全を意味しない。通知は行わない。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_short_heavy_rain_bulletins",
    description: "気象庁の随時長期フィードの新形式VPBS50と旧形式VPOA50を合わせて最大8件照会し、記録的短時間大雨の発表・訂正・取消を形式別に返す。新形式の観測・解析雨量と旧形式の原文を混ぜず、同一事象かは推定しない。発表区域は雨の観測地点ではなく、未掲載・取消は安全や降雨終了を意味しない。未取得件数・出典を保持。通知は行わない。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_volcano_observations",
    description: "気象庁の地震火山長期フィードから噴火警報・予報（VFVO50）の配信履歴を最大4件照会。対象火山、市町村等、発表官署・時刻、出典、未取得範囲を返す。市町村一覧は危険範囲そのものではなく、現在の警報や安全性を判定しない。通知しない。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_typhoons",
    description:
      "気象庁の台風解析・予報情報（電文VPTW60〜65、5日予報）の現在状態を取得する" +
      "（防災情報XML随時長期フィード extra_l.xml の台風ごとの最新通常電文から再構成、要ネットワーク。訓練・試験電文は除く）。" +
      "state は bulletins-in-feed（現在の電文が1件以上。消滅等・鮮度注意の電文のみの場合を含む）/" +
      "cancelled（最新電文が取消のみで、消滅とは異なり現在状態は不明）/" +
      "no-bulletin-in-feed（フィード期間内に電文なし。台風が存在しない・接近していない証明ではない）。" +
      "typhoons は台風ごとの最新電文で、消滅等フラグなしを先に（各群内は新しい順）返し、実況 analysis・推定1時間後 estimated1h・" +
      "予報 forecasts（予報円中心 center・半径 forecastCircleRadiusKm・暴風警戒域 stormWarningArea）を含む。" +
      "予報円は中心が入る確率70%の円で台風の大きさではなく、暴風域・強風域・暴風警戒域の記載がないことは" +
      "暴風・強風の危険がないことを意味しない。ended=true は消滅等として発表された最終電文で現在の台風ではなく、" +
      "残存する風雨等の危険がないことも意味しない。発表から6時間超の電文は staleBulletins に番号・最終発表時刻等のみを返し、" +
      "最新状況は未確認。古い実況や予報を返さず、activeCount / endedCount に含めない。" +
      "limit は typhoons にのみ適用され、フィード全体の件数や staleBulletins は変わらない。feedCoverage は確認したフィード範囲。uncheckedSlots が空でない場合は取得上限または電文の順序・内容の照合不能による部分結果で、件数は確認できた範囲のみ。" +
      "limit で切り詰める場合もこの順序で残し、totalCount / truncated /" +
      "truncatedCount / omittedActiveCount / omittedEndedCount で省略分を示す。出典：気象庁。",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "返す電文件数の上限（省略時は全件。消滅等フラグなしを優先して残す）",
        },
      },
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_river_flood_forecasts",
    description:
      "気象庁と国土交通省・都道府県が共同発表する指定河川洪水予報（レベル２氾濫注意報〜レベル５氾濫特別警報、電文VXKO50〜89）の照会" +
      "（防災情報XML随時長期フィード extra_l.xml、要ネットワーク。訓練・試験電文は除く）。" +
      "river は河川名・予報区域名の部分一致、areaCode は12桁予報区域コードの完全一致で絞り込める" +
      "（市町村・現在地との対応は推測しない）。" +
      "state は bulletins-in-feed（確認できた電文あり）/ no-bulletin-in-feed（フィード期間内に電文なし）/" +
      "no-matching-bulletin-in-feed（絞り込みに一致する電文なし）/" +
      "no-operational-bulletin-inspected（通常電文を確認できていない）/" +
      "cancellation-only（最新が電文取消のみ）で、電文なし・一致なし・取消はいずれも「氾濫警報なし」「安全」を意味しない。" +
      "currentStates は予報区域ごとの最新電文で現在状態の候補に過ぎず、stale=true（発表から24時間超）は鮮度注意、" +
      "staleOnly=true は候補が全て古い電文のみ。incomplete=true は取得上限（最大32件）で未確認の電文が残る部分結果" +
      "（uncheckedEntries 件）で、件数は確認できた範囲のみ。" +
      "レベル２氾濫注意報解除はその予報区域の当該レベル解除であって他河川・流域全体の安全を意味せず、" +
      "電文の取消（cancelledAreas）は予報の解除や安全を意味しない" +
      "（見出しのみの取消は kindDetailsAbsent: true で、区域名・レベルは不明）。" +
      "対象は指定河川の予報区域のみで、水位周知河川の水位到達情報（レベル２〜５氾濫情報）は別情報であり対象外。" +
      "結果の coverage / interpretation を必ず併記すること。通知は行わない。出典：気象庁防災情報XML（加工）。",
    inputSchema: {
      type: "object",
      properties: {
        river: {
          type: "string",
          maxLength: 100,
          description: "河川名・予報区域名の部分一致（前後の空白は除去。空文字はエラー）",
        },
        areaCode: {
          type: "string",
          pattern: "^[0-9]{12}$",
          description: "12桁予報区域コードの完全一致",
        },
      },
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_wbgt_observations",
    description: "環境省熱中症予防情報サイトの明示した1地点・終了した過去1か月の暑さ指数実況値を照会。直近から指定枠数を返し、欠測と未掲載を区別。単発照会で、警戒アラートや現在の安全を判定しない。",
    inputSchema: {
      type: "object",
      properties: {
        stationCode: { type: "string", pattern: "^[0-9]{5}$" },
        yearMonth: { type: "string", pattern: "^[1-9][0-9]{3}(0[1-9]|1[0-2])$" },
        limit: { type: "integer", minimum: 1, maximum: 168, default: 24 },
      },
      required: ["stationCode", "yearMonth"],
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_heat_alert_archive",
    description: "環境省の明示日・配信時刻の過去版だけを照会。発表、特別警戒の評価中、時間外、非発表を区別し、未取得を非発表にしない。差し替えの可能性があり、現在の安全や発表状況は示さない。",
    inputSchema:{type:"object",properties:{
      date:{type:"string",pattern:"^[0-9]{4}/[0-9]{2}/[0-9]{2}$"},
      hour:{type:"string",enum:["05","10","14","17"]},
    }, required:["date","hour"],additionalProperties:false},
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations:{readOnlyHint:true,openWorldHint:true},
  },
  {
    name: "get_hazard",
    description:
      "座標が、国土地理院ハザードマップポータルの公表レイヤー（洪水浸水想定・津波浸水想定・" +
      "高潮浸水想定。土砂災害警戒区域3種は既定で無効のopt-in、内水（雨水出水）浸水想定は layers で明示した場合のみ）で着色されているかを判定する（要ネットワーク）。" +
      "土砂災害3レイヤーは国土数値情報の規約と各都道府県の条件への同意が必要で、神奈川・京都・和歌山・広島・長崎・鳥取の6府県は条件付公開（条件本文は未確認）のため、includeLandslide=true を明示した場合のみ判定する。未判定は不明であり安全を意味しない。結果の landslideIncluded / landslideNotice を必ず併記すること。" +
      "内水（雨水出水）浸水想定レイヤーは掲載が65市町村のみでカバレッジが狭く、浸水深0〜0.1mは表示されず河川の氾濫・高潮等は考慮外のため、既定では判定せず layers に inland-flood を明示した場合のみ判定する。未判定・着色なし・タイルなしは安全を意味しない。結果の inlandFloodIncluded / inlandFloodNotice を必ず併記すること。" +
      "status は colored=着色あり / not-colored=タイルはあるが着色なし / no-tile=タイルなし（不明）/ " +
      "error=取得失敗（不明）。not-colored と no-tile は安全を意味しない（掲載範囲は自治体により異なる）。" +
      "洪水・内水・津波・高潮レイヤーは公式凡例色に完全一致した場合のみ depthBand（想定浸水深の区分。内水は専用凡例で低水深側の区分が洪水と異なる）も返し、" +
      "土砂災害3レイヤーは完全一致した場合のみ zone（土砂災害警戒区域／特別警戒区域・指定済／指定予定の区分）も返す" +
      "（生RGBAも併記。depthBand / zone が無いことは浅い・区域外・安全を意味しない）。" +
      "タイルはプロセス内に最大24時間キャッシュされるため古い場合がある。各レイヤーの tileFetchedAt / tileFromCache で鮮度を確認すること。" +
      "結果の disclaimer を必ず併記し、市町村のハザードマップ確認を促すこと。" +
      "出典：ハザードマップポータルサイト（国土地理院）の配信タイルをもとにsafety-kit-jpが加工して作成（画素の着色判定と凡例区分への変換）。",
    inputSchema: {
      type: "object",
      properties: {
        lat: {
          type: "number",
          minimum: -85.05112878,
          maximum: 85.05112878,
          description: "緯度",
        },
        lon: { type: "number", minimum: -180, maximum: 180, description: "経度" },
        layers: {
          type: "array",
          items: { type: "string", enum: [...HAZARD_LAYER_IDS] },
          minItems: 1,
          uniqueItems: true,
          description:
            "判定するレイヤー。省略時は洪水・津波・高潮の3レイヤー（includeLandslide=true なら土砂含む6レイヤー。内水は省略時には含まれず、明示した場合のみ判定）: flood-l2=洪水浸水想定（想定最大規模） " +
            "inland-flood=内水（雨水出水）浸水想定（掲載65市町村のみ・明示時のみ） " +
            "tsunami=津波浸水想定 storm-surge-l2=高潮浸水想定 " +
            "landslide-debris-flow=土砂災害警戒区域（土石流） " +
            "landslide-steep-slope=土砂災害警戒区域（急傾斜地の崩壊） " +
            "landslide-landslide=土砂災害警戒区域（地すべり）",
        },
        zoom: {
          type: "integer",
          minimum: 2,
          maximum: 17,
          default: 17,
          description: "タイルのズームレベル（公式配信範囲 2-17）",
        },
        includeLandslide: {
          type: "boolean",
          default: false,
          description:
            "土砂災害3レイヤーを判定するopt-in。国土数値情報の規約と各都道府県の条件" +
            "（神奈川・京都・和歌山・広島・長崎・鳥取は条件付公開）を確認した場合のみ true。" +
            "layers で土砂レイヤーを指定する場合も必須。省略/false では土砂は未判定（不明）",
        },
      },
      required: ["lat", "lon"],
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "geocode_address",
    description:
      "住所を座標候補に変換する（CSISシンプルジオコーディング実験を利用、要ネットワーク）。" +
      "注意: 実験のため予告なく制限・停止する場合があり、失敗時は座標をでっち上げずエラーになる。" +
      "結果は候補リスト（title / lat / lon / level）と selection、confidence（iConf）、caution を返す:" +
      "exact・normalized-match・single のときだけ selection.candidate を使ってよく、" +
      "ambiguous のときは勝手に選ばず候補と caution をユーザーに示して住所の詳細化を求めること" +
      "（iConf=4 は同名曖昧、iConf=3 は下位の住所が一致していない可能性があり、どちらも自動採用しない）。" +
      "座標が決まったら search_shelters / get_hazard / get_elevation / get_seismic_hazard に lat / lon として渡す。" +
      "出典：CSISシンプルジオコーディング実験を利用（東京大学空間情報科学研究センター）https://geocode.csis.u-tokyo.ac.jp/ 。" +
      "住所文字列は東京大学CSISへ送信される。1住所1リクエストとし大量取得しないこと。",
    inputSchema: {
      type: "object",
      properties: {
        address: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "住所（例: 神奈川県横浜市西区高島2丁目）。都道府県から書くと候補が絞れる",
        },
      },
      required: ["address"],
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_elevation",
    description:
      "座標の標高（海抜、メートル）を取得する（国土地理院・標高API、要ネットワーク）。" +
      "このAPIは試験公開で予告なく変更・停止する場合があり、失敗時は標高をでっち上げずエラーになる。" +
      "結果は elevationMeters と hsrc（DEMのデータ源: 1m（レーザ）/ 5m（レーザ）/ 5m（写真測量）/ " +
      "5m（写真測量5C）/ 10m）を返す。海上など標高データが無い地点では isError の not-found になり、" +
      "標高は不明であって 0m ではない（0mと表示・推測しないこと）。" +
      "標高は地盤面の値で浸水時の安全を保証しない。津波・洪水の文脈では get_hazard や自治体の" +
      "ハザードマップ確認と併せて使うこと。住所から引く場合は先に geocode_address で座標を決める。" +
      "過度な負荷を避けるため1地点1リクエストとし、大量の座標を連続取得しないこと。" +
      "出典：国土地理院（標高API・試験公開、PDL1.0）。",
    inputSchema: {
      type: "object",
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90, description: "緯度" },
        lon: { type: "number", minimum: -180, maximum: 180, description: "経度" },
      },
      required: ["lat", "lon"],
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_seismic_hazard",
    description:
      "座標を含む250mメッシュについて、今後30年間に震度5弱以上/5強以上/6弱以上/6強以上となる" +
      "確率を取得する（防災科学技術研究所 J-SHIS 地震ハザード情報提供API、要ネットワーク）。" +
      "地図版は2024年版（Y2024）、対象地震は全ての地震（TTL_MTTL）で、case は AVR=平均ケース（既定）/" +
      "MAX=最大ケース。結果は meshcode・version・case・eqcode と、4震度区分の probabilities" +
      "（attr / labelJa / fraction=0-1の割合 / percent=%）を返す。確率は250mメッシュの代表値で" +
      "地点そのものの値ではなく、確率が低いことは安全を意味しない（disclaimer を必ず併記すること）。" +
      "データが無い地点（海上など）では isError の not-found になり、確率は不明であって 0% ではない" +
      "（0%と表示・推測しないこと）。住所から引く場合は先に geocode_address で座標を決める。" +
      "J-SHISデータは同梱・再配布せず呼び出し時に取得して出典付きで表示するものなので、" +
      "過度な負荷を避けるため1地点1リクエストとし、大量の座標を連続取得しないこと。" +
      "出典：防災科学技術研究所 J-SHIS（地震ハザードステーション）。",
    inputSchema: {
      type: "object",
      properties: {
        lat: {
          type: "number",
          minimum: 20,
          maximum: 47,
          description: "緯度（J-SHIS position の指定可能範囲 20-47）",
        },
        lon: {
          type: "number",
          minimum: 122,
          maximum: 154,
          description: "経度（J-SHIS position の指定可能範囲 122-154）",
        },
        case: {
          type: "string",
          enum: ["AVR", "MAX"],
          default: "AVR",
          description: "確率ケース: AVR=平均ケース MAX=最大ケース",
        },
      },
      required: ["lat", "lon"],
      additionalProperties: false,
    },
    outputSchema: RESULT_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
] as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string };
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
}

function toolResult(structured: Record<string, unknown>, isError: boolean): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError,
  };
}

function toolError(
  kind: string,
  message: string,
  source?: SourceInfo,
  code?: string,
): ToolResult {
  return toolResult(
    {
      ok: false,
      // Preserve core's machine-readable sub-reason (e.g.
      // unknown-area vs bulletin-missing) when present.
      error: { kind, message, ...(code ? { code } : {}) },
      ...(source ? { source } : {}),
      disclaimer: DISCLAIMER,
    },
    true,
  );
}

function resultToTool<T>(res: Result<T>): ToolResult {
  if (!res.ok)
    return toolError(res.error.kind, res.error.message, res.source, res.error.code);
  return toolResult(
    { ok: true, data: res.data, source: res.source, disclaimer: DISCLAIMER },
    false,
  );
}

type Args = Record<string, unknown>;

function checkArgs(
  args: unknown,
  allowed: readonly string[],
): { args: Args } | { error: string } {
  if (args === undefined) return { args: {} };
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { error: "arguments must be an object" };
  }
  const obj = args as Args;
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return { error: `unknown argument: ${key}` };
  }
  return { args: obj };
}

function numArg(
  args: Args,
  key: string,
  opts: { required?: boolean; min?: number; max?: number; integer?: boolean },
): { value?: number } | { error: string } {
  const v = args[key];
  if (v === undefined) {
    return opts.required ? { error: `${key} is required` } : {};
  }
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return { error: `${key} must be a finite number` };
  }
  if (opts.integer && !Number.isInteger(v)) {
    return { error: `${key} must be an integer` };
  }
  if (opts.min !== undefined && v < opts.min) {
    return { error: `${key} must be >= ${opts.min}` };
  }
  if (opts.max !== undefined && v > opts.max) {
    return { error: `${key} must be <= ${opts.max}` };
  }
  return { value: v };
}

async function callTool(
  name: unknown,
  rawArgs: unknown,
  deps: McpDeps,
): Promise<ToolResult | { rpcErrorMessage: string }> {
  if (name === "search_shelters") {
    const checked = checkArgs(rawArgs, [
      "lat", "lon", "disasterType", "limit", "radiusKm", "prefectures",
      "petAccompanied",
    ]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    const lat = numArg(args, "lat", { required: true, min: -90, max: 90 });
    if ("error" in lat) return toolError("invalid-input", lat.error);
    const lon = numArg(args, "lon", { required: true, min: -180, max: 180 });
    if ("error" in lon) return toolError("invalid-input", lon.error);
    const limit = numArg(args, "limit", { integer: true, min: 1, max: 100 });
    if ("error" in limit) return toolError("invalid-input", limit.error);
    const radiusKm = numArg(args, "radiusKm", { min: 0 });
    if ("error" in radiusKm) return toolError("invalid-input", radiusKm.error);
    if (radiusKm.value !== undefined && radiusKm.value <= 0) {
      return toolError("invalid-input", "radiusKm must be > 0");
    }
    let disasterType: DisasterType | undefined;
    if (args.disasterType !== undefined) {
      if (
        typeof args.disasterType !== "string" ||
        !(DISASTER_TYPES as readonly string[]).includes(args.disasterType)
      ) {
        return toolError(
          "invalid-input",
          `disasterType must be one of: ${DISASTER_TYPES.join(", ")}`,
        );
      }
      disasterType = args.disasterType as DisasterType;
    }
    let petAccompanied: boolean | undefined;
    if (args.petAccompanied !== undefined) {
      if (typeof args.petAccompanied !== "boolean") {
        return toolError("invalid-input", "petAccompanied must be a boolean");
      }
      petAccompanied = args.petAccompanied;
    }
    let prefectures: string[] | undefined;
    if (args.prefectures !== undefined) {
      if (
        !Array.isArray(args.prefectures) ||
        args.prefectures.length === 0 ||
        !args.prefectures.every((p) => typeof p === "string" && p.trim().length > 0)
      ) {
        return toolError(
          "invalid-input",
          "prefectures must be a non-empty array of strings",
        );
      }
      prefectures = (args.prefectures as string[]).map((p) => p.trim());
    }
    const res = deps.searchShelters({
      lat: lat.value!,
      lon: lon.value!,
      disasterType,
      petAccompanied,
      limit: limit.value,
      radiusKm: radiusKm.value,
      prefectures,
    });
    if (!res.ok) return resultToTool(res);
    // Same additive freshness judgment as CLI shelters --json
    // (Q-05 slice 23): stale bundled data must not read as current,
    // and unknown stays explicit instead of fresh. The update-check
    // record saved with the bundle is likewise explicit (Q-04
    // slice 6): unknown for missing/malformed, never success, and a
    // malformed record is dropped from the manifest copy so it
    // cannot leak as apparent success.
    const updateCheck = shelterDataUpdateCheck(res.data.manifest);
    const manifest = res.data.manifest
      ? updateCheck.status === "unknown"
        ? (() => {
            const copy = { ...res.data.manifest };
            delete copy.updateCheck;
            return copy;
          })()
        : { ...res.data.manifest, updateCheck }
      : res.data.manifest;
    return toolResult(
      {
        ok: true,
        data: { ...res.data, manifest },
        source: res.source,
        disclaimer: DISCLAIMER,
        dataFreshness: shelterDataFreshness(res.data.manifest),
        dataUpdateCheck: updateCheck,
      },
      false,
    );
  }

  if (name === "get_warnings") {
    const checked = checkArgs(rawArgs, ["area", "municipality", "limit", "lang"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    if (
      args.area !== undefined &&
      (typeof args.area !== "string" || args.area.trim().length === 0)
    ) {
      return toolError("invalid-input", "area must be a non-empty string");
    }
    if (
      args.municipality !== undefined &&
      (typeof args.municipality !== "string" ||
        args.municipality.trim().length === 0)
    ) {
      return toolError(
        "invalid-input",
        "municipality must be a non-empty string",
      );
    }
    let lang: WarningLocale | undefined;
    if (args.lang !== undefined) {
      if (!isWarningLocale(args.lang)) {
        return toolError("invalid-input", "lang must be one of ja | easy | en");
      }
      lang = args.lang;
    }
    const limit = numArg(args, "limit", { integer: true, min: 1, max: 1000 });
    if ("error" in limit) return toolError("invalid-input", limit.error);
    const res = await deps.getWarnings({
      area: args.area as string | undefined,
      municipality: args.municipality as string | undefined,
    });
    if (!res.ok) return resultToTool(res);
    const max = limit.value ?? 200;
    const totalCount = res.data.warnings.length;
    // Severity-first retention (special > warning > unknown >
    // advisory) so limit never drops a severe or unknown-level
    // item that sits late in the bulletin while keeping advisories;
    // kept items stay in source order. localizedWarnings below is
    // formatted from the same selection, never a different set.
    const selection = selectWarningsForLimit(res.data.warnings, max);
    const municipalitySelection =
      res.data.municipalityWarnings !== undefined
        ? selectWarningsForLimit(res.data.municipalityWarnings, max)
        : undefined;
    // The municipality master (~1,800 entries) is dropped from the
    // tool response for size; municipalityFilter still names what
    // was checked, and municipalityWarnings is sliced like warnings
    // with its own total/truncated pair. Absent municipality data
    // (bulletin without the block) stays absent, never an empty
    // list that would read as a municipality-level all-clear.
    const { municipalities: _municipalities, ...restData } = res.data;
    const municipalityTotalCount = res.data.municipalityWarnings?.length;
    // Scope labels for every array/count/omission figure below
    // (B4): the two granularities filter independently in core —
    // `area` alone leaves municipalityWarnings nationwide, and
    // `municipality` alone leaves warnings nationwide — so a bare
    // totalCount must never be readable as "the whole country" or
    // as "only my area". The label is derived from the filter
    // proof core returns, not from the request alone: a requested
    // filter without its matching proof is "unknown", never
    // asserted as filtered, and absent municipality data is
    // "unavailable" (unknown), never a zero count. `areas` is
    // always the bulletin-wide master, filtered or not.
    const areaQuery =
      typeof args.area === "string" ? args.area.trim() : undefined;
    const municipalityQuery =
      typeof args.municipality === "string"
        ? args.municipality.trim()
        : undefined;
    const warningsScope =
      res.data.areaFilter !== undefined &&
      (areaQuery === undefined ||
        res.data.areaFilter.query.trim() === areaQuery)
        ? {
            kind: "filtered",
            query: res.data.areaFilter.query,
            matchedAreas: res.data.areaFilter.matchedAreas,
          }
        : areaQuery !== undefined
          ? { kind: "unknown", query: areaQuery }
          : { kind: "nationwide" };
    // Core can resolve a city nationwide when forecast-area codes
    // are missing. A city match alone does not prove the joint scope.
    const prefecturePrefix = (code: string | undefined) =>
      typeof code === "string" && /^(?:0[1-9]|[1-3][0-9]|4[0-7])[0-9]+$/.test(code)
        ? code.slice(0, 2)
        : undefined;
    const areasForMunicipality = res.data.areaFilter?.matchedAreas ?? [];
    const cities = res.data.municipalityFilter?.matchedMunicipalities ?? [];
    const prefixes = areasForMunicipality.map((a) => prefecturePrefix(a.code));
    const combined = areaQuery !== undefined && municipalityQuery !== undefined;
    const prefectureScopeProven =
      warningsScope.kind === "filtered" &&
      prefixes.length > 0 &&
      prefixes.every((prefix) => prefix !== undefined) &&
      cities.length > 0 &&
      cities.every((city) => {
        const prefix = prefecturePrefix(city.code);
        return prefix !== undefined && prefixes.includes(prefix);
      });
    const municipalityScope =
      res.data.municipalityWarnings === undefined
        ? { kind: "unavailable" }
        : res.data.municipalityFilter !== undefined &&
            (municipalityQuery === undefined ||
              res.data.municipalityFilter.query.trim() ===
                municipalityQuery) &&
            (!combined || prefectureScopeProven)
          ? {
              kind: "filtered",
              query: res.data.municipalityFilter.query,
              ...(combined ? { areaConstraint: "prefecture-prefix-only" } : {}),
              matchedMunicipalities:
                res.data.municipalityFilter.matchedMunicipalities,
            }
          : municipalityQuery !== undefined
            ? { kind: "unknown", query: municipalityQuery }
            : { kind: "nationwide" };
    const scope = {
      warnings: warningsScope,
      municipalityWarnings: municipalityScope,
      areas:
        res.data.areas !== undefined
          ? { kind: "nationwide" }
          : { kind: "unavailable" },
    };
    return resultToTool({
      ok: true,
      data: {
        ...restData,
        warnings: selection.items,
        scope,
        totalCount,
        truncated: totalCount > max,
        truncatedCount: selection.omitted.length,
        omittedLevelCounts: selection.omittedLevelCounts,
        ...(municipalitySelection !== undefined
          ? {
              municipalityWarnings: municipalitySelection.items,
              municipalityTotalCount,
              municipalityTruncated: (municipalityTotalCount ?? 0) > max,
              municipalityTruncatedCount: municipalitySelection.omitted.length,
              municipalityOmittedLevelCounts:
                municipalitySelection.omittedLevelCounts,
            }
          : {}),
        ...(lang
          ? {
              locale: lang,
              // Severity order （特別警報 first); original `warnings`
              // above keeps source order and wording unchanged.
              localizedWarnings: formatWarnings(selection.items, lang),
              ...(municipalitySelection !== undefined
                ? {
                    localizedMunicipalityWarnings: formatWarnings(
                      municipalitySelection.items,
                      lang,
                    ),
                  }
                : {}),
            }
          : {}),
      },
      source: res.source,
      disclaimer: res.disclaimer,
    });
  }

  if (name === "get_quakes") {
    const checked = checkArgs(rawArgs, ["minScale", "limit"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    const minScale = numArg(args, "minScale", { integer: true });
    if ("error" in minScale) return toolError("invalid-input", minScale.error);
    if (
      minScale.value !== undefined &&
      !(QUAKE_SCALES as readonly number[]).includes(minScale.value)
    ) {
      return toolError(
        "invalid-input",
        `minScale must be one of: ${QUAKE_SCALES.join(", ")}`,
      );
    }
    const limit = numArg(args, "limit", { integer: true, min: 1, max: 100 });
    if ("error" in limit) return toolError("invalid-input", limit.error);
    const res = await deps.getQuakes({ minScale: minScale.value, limit: limit.value });
    if (!res.ok) return resultToTool(res);
    const displayQuakes = res.data.map(quakeForDisplay);
    // resultToTool would strip the additive freshness field, so build
    // the same envelope explicitly (ok/data/source/disclaimer unchanged).
    return toolResult(
      {
        ok: true,
        data: displayQuakes,
        source: res.source,
        disclaimer: DISCLAIMER,
        quakesFreshness: quakesFreshness(displayQuakes, res.source.retrievedAt),
      },
      false,
    );
  }

  if (name === "get_tsunami") {
    const checked = checkArgs(rawArgs, ["area", "limit"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    if (
      args.area !== undefined &&
      (typeof args.area !== "string" || args.area.trim().length === 0)
    ) {
      return toolError("invalid-input", "area must be a non-empty string");
    }
    const limit = numArg(args, "limit", { integer: true, min: 1, max: 1000 });
    if ("error" in limit) return toolError("invalid-input", limit.error);
    const res = await deps.getTsunami({
      area: args.area as string | undefined,
    });
    if (!res.ok) return resultToTool(res);
    const max = limit.value ?? 100;
    const items = res.data.bulletin?.items ?? [];
    // Severity order before truncation (unknown above advisory/
    // forecast/cleared) so limit never drops a major/unknown area
    // while keeping cleared ones; omitted grades are summarized.
    const gradeOrder = [
      "major-warning",
      "warning",
      "unknown",
      "advisory",
      "forecast",
      "cleared",
      "none",
    ] as const;
    const sorted = [...items].sort(
      (a, b) =>
        gradeOrder.indexOf(a.grade) - gradeOrder.indexOf(b.grade) ||
        a.areaName.localeCompare(b.areaName),
    );
    const omitted = sorted.slice(max);
    const omittedGradeCounts: Record<string, number> = {};
    for (const i of omitted) {
      omittedGradeCounts[i.grade] = (omittedGradeCounts[i.grade] ?? 0) + 1;
    }
    return resultToTool({
      ok: true,
      data: {
        ...res.data,
        ...(res.data.bulletin
          ? {
              bulletin: {
                ...res.data.bulletin,
                items: sorted.slice(0, max),
              },
              totalCount: items.length,
              truncated: items.length > max,
              truncatedCount: omitted.length,
              omittedGradeCounts,
            }
          : {}),
      },
      source: res.source,
      disclaimer: res.disclaimer,
    });
  }

  if (name === "get_tornado_bulletins") {
    const checked = checkArgs(rawArgs, []);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    if (!deps.getTornadoBulletins) return toolError("unavailable", "bulletin reader dependency unavailable");
    return resultToTool(await deps.getTornadoBulletins());
  }

  if (name === "get_short_heavy_rain_bulletins") {
    const checked = checkArgs(rawArgs, []);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    if (!deps.getShortHeavyRainBulletins) return toolError("unavailable", "bulletin reader dependency unavailable");
    return resultToTool(await deps.getShortHeavyRainBulletins());
  }

  if (name === "get_volcano_observations") {
    const checked = checkArgs(rawArgs, []);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    if (!deps.getVolcanoObservations) return toolError("unavailable", "bulletin reader dependency unavailable");
    return resultToTool(await deps.getVolcanoObservations());
  }

  if (name === "get_river_flood_forecasts") {
    const checked = checkArgs(rawArgs, ["river", "areaCode"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    // Validate before any fetch, mirroring core's limits: an invalid
    // filter must never reach the network or read as "no match".
    let river: string | undefined;
    if (args.river !== undefined) {
      if (typeof args.river !== "string" || args.river.trim().length === 0 || args.river.trim().length > 100) {
        return toolError("invalid-input", "river must be a non-empty string of at most 100 characters");
      }
      river = args.river.trim();
    }
    if (
      args.areaCode !== undefined &&
      (typeof args.areaCode !== "string" || !/^\d{12}$/u.test(args.areaCode))
    ) {
      return toolError("invalid-input", "areaCode must be an exact 12-digit forecast-area code");
    }
    if (!deps.getRiverFloodForecasts) return toolError("unavailable", "bulletin reader dependency unavailable");
    return resultToTool(
      await deps.getRiverFloodForecasts({
        river,
        areaCode: args.areaCode as string | undefined,
      }),
    );
  }

  if (name === "get_typhoons") {
    const checked = checkArgs(rawArgs, ["limit"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const limit = numArg(checked.args, "limit", {
      integer: true,
      min: 1,
      max: 100,
    });
    if ("error" in limit) return toolError("invalid-input", limit.error);
    const res = await deps.getTyphoons({});
    if (!res.ok) return resultToTool(res);
    const all = res.data.typhoons;
    const max = limit.value ?? all.length;
    // Not-ended bulletins come first (stable within each group, so
    // core's newest-first order is preserved there): an ended
    // bulletin never leads the list, and limit never drops a
    // current cyclone while keeping an ended one. Omitted counts
    // are reported by ended flag; feed-level counts (activeCount
    // etc.) stay as core computed them.
    const ordered = [...all].sort(
      (a, b) => Number(a.ended) - Number(b.ended),
    );
    const omitted = ordered.slice(max);
    return resultToTool({
      ok: true,
      data: {
        ...res.data,
        typhoons: ordered.slice(0, max),
        totalCount: all.length,
        truncated: all.length > max,
        truncatedCount: omitted.length,
        omittedActiveCount: omitted.filter((b) => !b.ended).length,
        omittedEndedCount: omitted.filter((b) => b.ended).length,
      },
      source: res.source,
      disclaimer: res.disclaimer,
    });
  }

  if (name === "get_wbgt_observations") {
    const checked = checkArgs(rawArgs, ["stationCode", "yearMonth", "limit"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const { stationCode, yearMonth } = checked.args;
    const limit = numArg(checked.args, "limit", { integer: true, min: 1, max: 168 });
    if ("error" in limit) return toolError("invalid-input", limit.error);
    if (typeof stationCode !== "string" || !/^[0-9]{5}$/.test(stationCode) ||
        typeof yearMonth !== "string" || !/^[1-9][0-9]{3}(?:0[1-9]|1[0-2])$/.test(yearMonth)) {
      return toolError("invalid-input", "5桁の地点番号と年月 (YYYYMM) が必要です。");
    }
    if (!deps.fetchWbgtObservationMonth) return toolError("unavailable", "実況値の取得が構成されていません。");
    const res = await deps.fetchWbgtObservationMonth({ stationCode, yearMonth });
    if (!res.ok) return resultToTool(res);
    const totalRows = res.data.rows.length;
    const rows = res.data.rows.slice(-(limit.value ?? 24));
    return resultToTool({ ...res, data: { ...res.data, rows, totalRows, omittedRows: totalRows - rows.length } });
  }

  if (name === "get_heat_alert_archive") {
    const checked=checkArgs(rawArgs,["date","hour"]);
    if ("error" in checked) return toolError("invalid-input",checked.error);
    const {date,hour}=checked.args;
    if (typeof date!=="string" || !/^\d{4}\/\d{2}\/\d{2}$/u.test(date) ||
        (hour!=="05" && hour!=="10" && hour!=="14" && hour!=="17")) {
      return toolError("invalid-input","過去の発表日（YYYY/MM/DD）と配信時刻（05、10、14、17）が必要です。");
    }
    if (!deps.fetchHeatAlertArchive) return toolError("unavailable","過去配信の取得が構成されていません。");
    return resultToTool(await deps.fetchHeatAlertArchive({date,hour}));
  }

  if (name === "get_hazard") {
    const checked = checkArgs(rawArgs, ["lat", "lon", "layers", "zoom", "includeLandslide"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    const lat = numArg(args, "lat", {
      required: true,
      min: -85.05112878,
      max: 85.05112878,
    });
    if ("error" in lat) return toolError("invalid-input", lat.error);
    const lon = numArg(args, "lon", { required: true, min: -180, max: 180 });
    if ("error" in lon) return toolError("invalid-input", lon.error);
    const zoom = numArg(args, "zoom", { integer: true, min: 2, max: 17 });
    if ("error" in zoom) return toolError("invalid-input", zoom.error);
    let layers: HazardLayerId[] | undefined;
    if (args.layers !== undefined) {
      if (
        !Array.isArray(args.layers) ||
        args.layers.length === 0 ||
        !args.layers.every(
          (l) =>
            typeof l === "string" &&
            (HAZARD_LAYER_IDS as readonly string[]).includes(l),
        )
      ) {
        return toolError(
          "invalid-input",
          `layers must be a non-empty array of: ${HAZARD_LAYER_IDS.join(", ")}`,
        );
      }
      if (new Set(args.layers).size !== args.layers.length) {
        return toolError("invalid-input", "layers must not contain duplicates");
      }
      layers = args.layers as HazardLayerId[];
    }
    if (
      args.includeLandslide !== undefined &&
      typeof args.includeLandslide !== "boolean"
    ) {
      return toolError("invalid-input", "includeLandslide must be a boolean");
    }
    return resultToTool(
      await deps.getHazardAt({
        lat: lat.value!,
        lon: lon.value!,
        layers,
        zoom: zoom.value,
        includeLandslide: args.includeLandslide as boolean | undefined,
      }),
    );
  }

  if (name === "geocode_address") {
    const checked = checkArgs(rawArgs, ["address"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const address = checked.args.address;
    if (typeof address !== "string" || address.trim().length === 0) {
      return toolError("invalid-input", "address must be a non-empty string");
    }
    if (address.trim().length > 200) {
      return toolError("invalid-input", "address must be at most 200 characters");
    }
    return resultToTool(await deps.geocodeAddress(address));
  }

  if (name === "get_elevation") {
    const checked = checkArgs(rawArgs, ["lat", "lon"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    const lat = numArg(args, "lat", { required: true, min: -90, max: 90 });
    if ("error" in lat) return toolError("invalid-input", lat.error);
    const lon = numArg(args, "lon", { required: true, min: -180, max: 180 });
    if ("error" in lon) return toolError("invalid-input", lon.error);
    return resultToTool(
      await deps.getElevation({ lat: lat.value!, lon: lon.value! }),
    );
  }

  if (name === "get_seismic_hazard") {
    const checked = checkArgs(rawArgs, ["lat", "lon", "case"]);
    if ("error" in checked) return toolError("invalid-input", checked.error);
    const args = checked.args;
    const lat = numArg(args, "lat", { required: true, min: 20, max: 47 });
    if ("error" in lat) return toolError("invalid-input", lat.error);
    const lon = numArg(args, "lon", { required: true, min: 122, max: 154 });
    if ("error" in lon) return toolError("invalid-input", lon.error);
    let probabilityCase: JshisCase | undefined;
    if (args.case !== undefined) {
      if (args.case !== "AVR" && args.case !== "MAX") {
        return toolError(
          "invalid-input",
          'case must be "AVR" （平均ケース） or "MAX" （最大ケース）',
        );
      }
      probabilityCase = args.case;
    }
    return resultToTool(
      await deps.getSeismicHazard(
        { lat: lat.value!, lon: lon.value! },
        { case: probabilityCase },
      ),
    );
  }

  return { rpcErrorMessage: `unknown tool: ${String(name)}` };
}

/**
 * Handle one parsed JSON-RPC message. Returns the response to write, or
 * null for notifications (which must not be answered).
 */
export async function handleMessage(
  message: unknown,
  deps: McpDeps = defaultDeps,
): Promise<JsonRpcResponse | null> {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return rpcError(null, -32600, "invalid request: expected a JSON-RPC object");
  }
  const msg = message as Record<string, unknown>;
  const hasId = "id" in msg;
  // JSON-RPC ids are string/number/null; anything else (boolean,
  // object, array, fractional number) is an invalid request, not a
  // silent coercion to null that the client cannot correlate.
  const idValid =
    !hasId ||
    msg.id === null ||
    typeof msg.id === "string" ||
    (typeof msg.id === "number" && Number.isInteger(msg.id));
  const id: JsonRpcId =
    typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
  if (!idValid || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return hasId
      ? rpcError(
          idValid ? id : null,
          -32600,
          "invalid request: jsonrpc must be \"2.0\", method a string, id a string/integer/null",
        )
      : null;
  }
  const method = msg.method;
  // params, when present, must be an object: a string/array params was
  // previously ignored, so e.g. tools/list silently succeeded and
  // tools/call reported a misleading "unknown tool: undefined".
  if (
    msg.params !== undefined &&
    (typeof msg.params !== "object" || msg.params === null || Array.isArray(msg.params))
  ) {
    return hasId ? rpcError(id, -32602, "invalid params: expected an object") : null;
  }
  const params = (msg.params ?? {}) as Record<string, unknown>;

  // Notifications (no id) are never answered.
  if (!hasId) return null;

  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const protocolVersion =
        typeof requested === "string" &&
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: DISCLAIMER,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      try {
        const outcome = await callTool(params.name, params.arguments, deps);
        if ("rpcErrorMessage" in outcome) {
          return rpcError(id, -32602, outcome.rpcErrorMessage);
        }
        return rpcResult(id, outcome);
      } catch {
        // Fail closed: report the failure, never fabricate data.
        // The exception text is not echoed: it can embed upstream
        // URLs or user input (address/coordinates) that the host
        // does not need in an error string (Q-09).
        return rpcResult(id, toolError("io", "tool call failed"));
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}
