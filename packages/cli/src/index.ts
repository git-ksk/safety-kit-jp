/**
 * Library entry of @safety-kit-jp/cli.
 *
 * Importing this module must NOT run the CLI or exit the host
 * process: the executable is ./cli.ts (package.json "bin"), which
 * calls main() and owns process.exit. Embedders may call main(argv)
 * themselves and use the returned exit code.
 */
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import {
  DISASTER_TYPES,
  GENERAL_DISCLAIMER,
  HAZARD_LAYERS,
  JSHIS_CASE_LABELS_JA,
  LOCALIZED_WARNINGS_DISCLAIMER,
  QUAKE_SCALES,
  err,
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
  getTornadoBulletins,
  getShortHeavyRainBulletins,
  getVolcanoObservations,
  getRiverFloodForecasts,
  fetchWbgtObservationMonth,
  fetchHeatAlertArchive,
  getWarnings,
  isWarningLocale,
  selectWarningsForLimit,
  type DisasterType,
  type HazardLayerId,
  type HazardStatus,
  type JshisCase,
  type Result,
  type ShelterConditions,
  type TsunamiGrade,
  type TsunamiMaxHeight,
  type TyphoonAnalysisPoint,
  type TyphoonWindArea,
  type SourceInfo,
  type WarningLevel,
  type WarningLimitSelection,
  type WarningLocale,
} from "@safety-kit-jp/core";
import {
  searchShelters,
  searchSheltersGeoJson,
  shelterDataFreshness,
} from "@safety-kit-jp/shelters";
import {
  dataUpdateCheck,
  dataUpdateCheckLabel,
} from "@safety-kit-jp/data";
import {
  createDiscordSink,
  createMacOsSink,
  createNtfySink,
  createSlackSink,
  createStdoutSink,
  loadStateFile,
  parseRegisteredPlace,
  pollOnce,
  resolveIntervalSec,
  saveStateFile,
  isNotificationUrgency,
  sendTestNotification,
  TYPHOON_POLL_INTERVAL_SEC,
  watchLoop,
  withMinUrgency,
  type NotificationSink,
  type NotificationUrgency,
  type PollOutcome,
  type RegisteredPlace,
} from "@safety-kit-jp/watcher";

const DISASTER_LABELS: Record<DisasterType, string> = {
  flood: "洪水",
  landslide: "崖崩れ・土石流・地滑り",
  "storm-surge": "高潮",
  earthquake: "地震",
  tsunami: "津波",
  fire: "大規模な火事",
  "inland-flood": "内水氾濫",
  volcano: "火山現象",
};

/**
 * Japanese aliases accepted for shelters --type, in addition to the
 * English DISASTER_TYPES ids. The short forms （土砂災害・火災・火山）
 * are what users naturally type; the full designation labels
 * （崖崩れ・土石流・地滑り / 大規模な火事 / 火山現象, as printed in
 * results and used by the source dataset) are accepted too. Matching
 * is exact (after trimming): anything else is a usage error, never a
 * guessed nearest type.
 */
const DISASTER_TYPE_ALIASES_JA = new Map<string, DisasterType>([
  ["洪水", "flood"],
  ["土砂災害", "landslide"],
  ["崖崩れ・土石流・地滑り", "landslide"],
  ["崖崩れ、土石流及び地滑り", "landslide"],
  ["高潮", "storm-surge"],
  ["地震", "earthquake"],
  ["津波", "tsunami"],
  ["火災", "fire"],
  ["大規模な火事", "fire"],
  ["内水氾濫", "inland-flood"],
  ["火山", "volcano"],
  ["火山現象", "volcano"],
]);

/** Short Japanese names for --type, for help and error messages. */
const DISASTER_TYPE_NAMES_JA =
  "洪水 | 土砂災害 | 高潮 | 地震 | 津波 | 火災 | 内水氾濫 | 火山";

/** Parse a --type value (English id or Japanese alias); undefined if unknown. */
function parseDisasterType(raw: string): DisasterType | undefined {
  const value = raw.trim();
  if ((DISASTER_TYPES as readonly string[]).includes(value)) {
    return value as DisasterType;
  }
  return DISASTER_TYPE_ALIASES_JA.get(value);
}

/** Scope label for a sourced pet status （地震時のみ／指定避難所のみ等）. */
function petScopeLabel(pet: {
  disasterTypes?: DisasterType[];
  notAllowedDisasterTypes?: DisasterType[];
  appliesTo?: "emergency" | "shelter" | "both";
}): string {
  const parts: string[] = [];
  if (pet.disasterTypes?.length) {
    parts.push(`${pet.disasterTypes.map((d) => DISASTER_LABELS[d]).join("・")}時のみ`);
  }
  if (pet.notAllowedDisasterTypes?.length) {
    parts.push(
      `${pet.notAllowedDisasterTypes.map((d) => DISASTER_LABELS[d]).join("・")}時は不可`,
    );
  }
  if (pet.appliesTo === "shelter") parts.push("指定避難所のみ");
  if (pet.appliesTo === "emergency") parts.push("指定緊急避難場所のみ");
  return parts.join("／");
}

/**
 * Designation-condition label for one shelter hit, shown on the hit
 * line itself so a floor restriction or acceptance limit is visible
 * without opening any detail. Stated text is the verbatim source
 * wording (plain text, never interpreted or widened); blank source
 * fields read 記載なし and fields this dataset generation did not
 * carry read 未収録 — the two are never collapsed, and neither means
 * "no condition" or "currently open". Not-applicable fields (the
 * official schema has no such column for this kind) are omitted.
 */
function shelterConditionsLabel(conditions: ShelterConditions): string {
  const fields: [string, ShelterConditions[keyof ShelterConditions]][] = [
    ["備考", conditions.remarks],
    ["受入対象者", conditions.acceptedPersons],
    ["その他市町村長が必要と認める事項", conditions.mayorNotes],
  ];
  const parts = fields
    .filter(([, f]) => f.status !== "not-applicable")
    .map(([label, f]) =>
      f.status === "stated"
        ? `${label}: ${f.text}`
        : f.status === "not-stated"
          ? `${label}: 記載なし`
          : `${label}: 未収録（このデータ版では条件欄を収録していません）`,
    );
  return parts.join("／");
}

const HAZARD_STATUS_LABELS: Record<HazardStatus, string> = {
  colored: "着色あり（公表レイヤー上の該当区域）",
  "not-colored": "着色なし（安全を意味しません）",
  "no-tile": "タイルなし（不明・安全を意味しません）",
  error: "取得エラー（不明・安全を意味しません）",
};

/**
 * Short form of GENERAL_DISCLAIMER for --quiet (query subcommands
 * only). It keeps the load-bearing points — not a substitute for
 * official emergency alerts, check official information — and says
 * the full text is shown without --quiet. Source and retrieval /
 * publication timestamps are printed separately and are never
 * shortened away. Domain-specific disclaimers (hazard coloring,
 * seismic probability) and the already-short localized warnings
 * disclaimer stay in full even with --quiet.
 */
const SHORT_GENERAL_DISCLAIMER =
  "公式の緊急速報（緊急地震速報・Jアラート等）の代替ではありません。" +
  "緊急時は自治体・気象庁・報道機関の公式情報を確認してください" +
  "（免責の全文は --quiet なしで表示されます）。";

function generalDisclaimer(quiet = false): string {
  return quiet ? SHORT_GENERAL_DISCLAIMER : GENERAL_DISCLAIMER;
}

/** Flags that may repeat; values collect in ParsedArgs.multi. */
const REPEATABLE_FLAGS = new Set(["place"]);

/** Flags that take no value (watch subcommand). */
const BOOLEAN_FLAGS = new Set([
  "pet",
  "once",
  "dry-run",
  "notify-initial",
  "test-notification",
  "macos",
  "stdout",
  "include-landslide",
  "json",
  "geojson",
  "quiet",
]);

/** Flags accepted by each subcommand; anything else is rejected. */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  shelters: ["lat", "lon", "address", "type", "pet", "limit", "radius", "json", "geojson", "quiet"],
  warnings: ["area", "municipality", "limit", "lang", "json", "quiet"],
  quakes: ["min-scale", "limit", "json", "quiet"],
  tsunami: ["area", "limit", "json", "quiet"],
  typhoon: ["limit", "json", "quiet"],
  tornado: ["json", "quiet"],
  "short-heavy-rain": ["json", "quiet"],
  volcano: ["json", "quiet"],
  "river-flood": ["river", "area-code", "json", "quiet"],
  wbgt: ["station", "month", "json", "quiet"],
  "heat-alert-archive": ["date", "hour", "json", "quiet"],
  hazard: ["lat", "lon", "address", "layers", "zoom", "include-landslide", "json", "quiet"],
  elevation: ["lat", "lon", "address", "json", "quiet"],
  seismic: ["lat", "lon", "address", "case", "json", "quiet"],
  watch: [
    "once",
    "interval",
    "area",
    "municipality",
    "place",
    "min-scale",
    "lang",
    "state",
    "notify-initial",
    "test-notification",
    "dry-run",
    "stdout",
    "ntfy",
    "discord",
    "slack",
    "macos",
    "min-urgency",
  ],
  "update-data": [],
};

interface ParsedArgs {
  cmd?: string;
  opts: Map<string, string>;
  /** Values of repeatable flags (--place), in argv order. */
  multi: Map<string, string[]>;
  error?: string;
}

/**
 * Parse argv strictly (fail-closed): unknown flags, flags not valid
 * for the subcommand, missing values, values that look like another
 * flag, `--flag=value` on boolean flags, and extra positional
 * arguments are all errors instead of being silently ignored or
 * misparsed (e.g. `--lat --lon 139` used to set lat="--lon").
 */
function parseArgs(argv: string[]): ParsedArgs {
  const opts = new Map<string, string>();
  const multi = new Map<string, string[]>();
  const put = (name: string, value: string) => {
    if (REPEATABLE_FLAGS.has(name)) {
      const list = multi.get(name) ?? [];
      list.push(value);
      multi.set(name, list);
    } else {
      opts.set(name, value);
    }
  };
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      opts.set("help", "true");
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (!name) return { cmd, opts, multi, error: `不明なフラグ: ${a}` };
      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) {
          return { cmd, opts, multi, error: `--${name} は値を取りません: ${a}` };
        }
        opts.set(name, "true");
      } else if (eq !== -1) {
        put(name, a.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          return { cmd, opts, multi, error: `--${name} には値が必要です` };
        }
        put(name, next);
        i++;
      }
    } else if (cmd === undefined) {
      cmd = a;
    } else {
      return { cmd, opts, multi, error: `不明な引数: ${a}` };
    }
  }
  if (cmd !== undefined && Object.hasOwn(COMMAND_FLAGS, cmd)) {
    const allowed = new Set([...COMMAND_FLAGS[cmd], "help"]);
    for (const name of [...opts.keys(), ...multi.keys()]) {
      if (!allowed.has(name)) {
        return {
          cmd,
          opts,
          multi,
          error: `${cmd} では使えないフラグです: --${name}`,
        };
      }
    }
  } else if (cmd === undefined) {
    for (const name of [...opts.keys(), ...multi.keys()]) {
      if (name !== "help") {
        return { cmd, opts, multi, error: `サブコマンドが必要です: --${name}` };
      }
    }
  }
  return { cmd, opts, multi };
}

type NumOpt =
  | { ok: true; value: number | undefined }
  | { ok: false; error: string };

/**
 * Parse a numeric flag strictly: empty, non-numeric, NaN/Infinity,
 * non-integer (when `integer`), and out-of-range values are errors
 * instead of flowing downstream as NaN/0 (Number("") === 0 and
 * slice(0, NaN) silently yields an empty list).
 */
function numOpt(
  opts: Map<string, string>,
  name: string,
  rules: { integer?: boolean; min?: number; max?: number; exclusiveMin?: boolean } = {},
): NumOpt {
  const raw = opts.get(name);
  if (raw === undefined) return { ok: true, value: undefined };
  const value = raw.trim() === "" ? NaN : Number(raw);
  const range =
    rules.min !== undefined && rules.max !== undefined
      ? `${rules.min}〜${rules.max}`
      : rules.min !== undefined
        ? `${rules.exclusiveMin ? ">" : ">="} ${rules.min}`
        : rules.max !== undefined
          ? `<= ${rules.max}`
          : undefined;
  if (
    !Number.isFinite(value) ||
    (rules.integer && !Number.isInteger(value)) ||
    (rules.min !== undefined &&
      (rules.exclusiveMin ? value <= rules.min : value < rules.min)) ||
    (rules.max !== undefined && value > rules.max)
  ) {
    return {
      ok: false,
      error:
        `不明な数値: --${name} ${raw}` +
        (rules.integer ? "（整数で指定してください）" : "") +
        (range ? `（範囲: ${range}）` : ""),
    };
  }
  return { ok: true, value };
}

/**
 * Parse --min-scale: a P2P scale value (QUAKE_SCALES), or the 震度
 * shorthand where it is unambiguous (1-4 and 7). 5 and 6 split into
 * 弱/強, so a bare 5/6 must not silently mean 震度5強/6強 and drop
 * 震度5弱/6弱 quakes; fractions and off-domain values (8, 46, 999)
 * must not silently widen or empty the list either.
 */
function minScaleOpt(opts: Map<string, string>): NumOpt {
  const parsed = numOpt(opts, "min-scale", {
    integer: true,
    min: 0,
    exclusiveMin: true,
  });
  if (!parsed.ok || parsed.value === undefined) return parsed;
  const v = parsed.value;
  if ((QUAKE_SCALES as readonly number[]).includes(v)) {
    return { ok: true, value: v };
  }
  if (v === 1 || v === 2 || v === 3 || v === 4 || v === 7) {
    return { ok: true, value: v * 10 };
  }
  return {
    ok: false,
    error:
      `不明な数値: --min-scale ${v}` +
      `（震度1〜4・7、またはP2P scale値 ${QUAKE_SCALES.join("/")} で` +
      "指定してください。震度5弱は45、5強は50、6弱は55、6強は60）",
  };
}

/** Display labels for the effective watch --min-scale threshold. */
const WATCH_SCALE_LABELS: Record<number, string> = {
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

const WATCH_MAX_SCALE = Math.max(...QUAKE_SCALES);

function watchMinScaleLabel(scale: number): string {
  const firstMatchingScale = Math.min(...QUAKE_SCALES.filter((s) => s >= scale));
  const label = WATCH_SCALE_LABELS[firstMatchingScale];
  return firstMatchingScale === scale
    ? `${label}（scale ${scale}）以上`
    : `${label}以上（指定閾値: scale ${scale}）`;
}

/** Keep the legacy numeric threshold (including values between real
 * intensities) for filtering and persisted state. Only a threshold
 * above the maximum can never match any known quake intensity. */
function watchMinScaleOpt(opts: Map<string, string>): NumOpt {
  const parsed = numOpt(opts, "min-scale", { min: 0, exclusiveMin: true });
  if (!parsed.ok || parsed.value === undefined) return parsed;
  const v = parsed.value;
  const effective = v >= 10 ? v : v * 10;
  if (effective <= WATCH_MAX_SCALE) return { ok: true, value: effective };
  return {
    ok: false,
    error:
      `不明な数値: --min-scale ${opts.get("min-scale")}` +
      `（換算後の閾値は scale ${WATCH_MAX_SCALE} 以下で指定してください。` +
      "watch では従来どおり 5 は震度5強（scale 50）、" +
      "6 は震度6強（scale 60）として扱います）",
  };
}

function tsunamiHeightLabel(height?: TsunamiMaxHeight): string {
  const description = height?.description;
  if (!description) return "予想高さ: 不明（公式表現の記載なし）";
  const label = `予想高さ: ${description}`;
  if (height?.condition === "不明" || description === "巨大" || description === "高い") {
    return label + "（定性表現・数値未発表）";
  }
  // Only the four closed-top JMA warning bands have this meaning.
  // Never infer it from valueMeters: １０ｍ and １０ｍ超 both carry 10.
  return label + (/^(?:1|3|5|10)m$/.test(description.normalize("NFKC"))
    ? "（区分の上限表現で、点予測ではありません）"
    : "（公式表現。点予測ではありません）");
}

function usage(): void {
  console.log(`safety-kit-jp — 日本の防災データ基盤 (offline-first)

使い方:
  safety-kit-jp shelters (--lat <緯度> --lon <経度> | --address <住所>) [--type <災害種別>] [--pet] [--limit <件数>] [--radius <km>] [--json | --geojson] [--quiet]
  safety-kit-jp warnings [--area <地域名またはコード>] [--municipality <市町村名またはコード>] [--limit <件数>] [--lang ja|easy|en] [--json] [--quiet]
  safety-kit-jp quakes [--min-scale <震度>] [--limit <件数>] [--json] [--quiet]
  safety-kit-jp tsunami [--area <津波予報区名またはコード>] [--limit <件数>] [--json] [--quiet]
  safety-kit-jp typhoon [--limit <件数>] [--json] [--quiet]
  safety-kit-jp tornado [--json] [--quiet]
  safety-kit-jp short-heavy-rain [--json] [--quiet]
  safety-kit-jp volcano [--json] [--quiet]
  safety-kit-jp river-flood [--river <河川名または予報区域名>] [--area-code <12桁予報区域コード>] [--json] [--quiet]
  safety-kit-jp wbgt --station <5桁地点番号> --month <YYYYMM> [--json] [--quiet]
  safety-kit-jp heat-alert-archive --date <YYYY/MM/DD> --hour <05|10|14|17> [--json] [--quiet]
  safety-kit-jp hazard (--lat <緯度> --lon <経度> | --address <住所>) [--layers <レイヤー,レイヤー>] [--zoom <2-17>] [--include-landslide] [--json] [--quiet]
  safety-kit-jp elevation (--lat <緯度> --lon <経度> | --address <住所>) [--json] [--quiet]
  safety-kit-jp seismic (--lat <緯度> --lon <経度> | --address <住所>) [--case AVR|MAX] [--json] [--quiet]
  safety-kit-jp watch [--once] [--interval <秒>] [--area <地域> | --municipality <市町村>] [--min-scale <震度>] [--lang ja|easy|en]
                      [--place <名前,緯度,経度,予報区[,半径km[,市町村]]>]... [--state <パス>]
                      [--notify-initial] [--dry-run] [--test-notification]
                      [--stdout] [--ntfy <URL>] [--discord <URL>] [--slack <URL>] [--macos]
                      [--min-urgency <通知先>=<quiet|normal|critical>[,...]]
  safety-kit-jp update-data

ハザードレイヤー (--layers): ${HAZARD_LAYERS.map((l) => l.id).join(" | ")}
  flood-l2=洪水浸水想定（想定最大規模） inland-flood=内水（雨水出水）浸水想定
  tsunami=津波浸水想定 storm-surge-l2=高潮浸水想定
  landslide-debris-flow=土砂災害警戒区域（土石流）
  landslide-steep-slope=土砂災害警戒区域（急傾斜地の崩壊）
  landslide-landslide=土砂災害警戒区域（地すべり）
  土砂災害3レイヤーは既定で無効（未判定＝不明で、安全を意味しません）。
  国土数値情報の規約と各都道府県の条件への同意が必要で、神奈川・京都・
  和歌山・広島・長崎・鳥取の6府県は条件付公開（条件本文は未確認）のため
  です。利用条件を確認したうえで --include-landslide を付けた場合のみ
  判定します（--layers で土砂レイヤーを指定する場合も必須）。
  内水（inland-flood）も既定では判定しません（掲載は65市町村のみで
  カバレッジが狭く、浸水深0〜0.1mは表示されず、河川の氾濫・高潮等は
  考慮外のため）。--layers inland-flood と明示した場合のみ判定し、
  未判定・着色なし・タイルなしは安全を意味しません。

災害種別 (--type): ${DISASTER_TYPES.join(" | ")}
  flood=洪水 landslide=土砂災害 storm-surge=高潮 earthquake=地震
  tsunami=津波 fire=大規模な火事（火災） inland-flood=内水氾濫
  volcano=火山現象（火山）
  日本語でも指定できます: ${DISASTER_TYPE_NAMES_JA}

--address はCSISシンプルジオコーディング実験を利用
（https://geocode.csis.u-tokyo.ac.jp/ 、東京大学空間情報科学研究センター）
して座標に変換します。実験のため予告なく制限・停止する場合があります。
同名候補で曖昧な場合（iConf=4）や下位の住所が一致していない可能性が
ある場合（iConf=3）は勝手に選ばず、候補と注意を表示して終了します
（都道府県から詳しく指定してください）。--lat/--lon 指定時は住所検索の
通信をしません（shelters はオフライン、hazard はタイル取得のみ、
elevation は国土地理院・標高API（試験公開）への1リクエストのみ、
seismic は防災科学技術研究所J-SHISへの1リクエストのみ）。

seismic は今後30年間に震度5弱/5強/6弱/6強以上となる確率（250m
メッシュの代表値、2024年版・全ての地震、--case 省略時は平均ケース）
を表示します。確率が低いことは安全を意味しません。データが無い地点
では確率不明と表示し、0%とは表示しません。

--pet は、公式出典でペット同行可と確認できた避難所だけを表示します。
ペット同行可否の全国統一データはなく、収録は出典のある分だけのため
（現在はごく一部）、表示されない避難所が同行不可とは限りません。
各避難所の可否は不明なものが大半で、その場合は「不明」と表示します。
最新の可否は各市町村にご確認ください。

shelters の --geojson は検索結果（--limit / --radius で絞った分）を
RFC 7946 GeoJSON FeatureCollection（座標は [経度, 緯度]）で標準出力へ
出します。指定単位ごとに1 Featureで、各Featureに施設名・住所・指定種別・
災害種別・条件原文・出典（加工明記を含む）・取得日・鮮度・免責を保持します。
ペット同行属性・距離・検索起点（利用者座標・入力住所・geocode結果）は
含みません（ペット属性がないことは不明・不可を意味しません）。
--pet / --json / --quiet とは併用できません。--address は入力住所を
CSISへ直接送信し、GeoJSONには出典と精度の注意を付けます（候補や座標は含めません）。
エラー時は入力値を含まないエラーResultをJSONで出します。終了コードで
成否を判定してください。
外部共有前に、施設座標の並びから検索起点が推定され得ることと、
形式変換で出典・免責が失われ得ることにご注意ください。

warnings / watch の --area は、気象庁の集約通報に載っている予報区名
（部分一致）または地域コード（前方一致）で指定してください。一致する
予報区がない場合（typo等）は「警報なし」ではなくエラーになります。
既知の予報区で警報・注意報がない場合は、その旨と対象地域を表示します。
--municipality は同じ集約通報の市町村等ブロックによる市町村単位の
指定です（市町村名の部分一致または市町村コードの前方一致）。同名
市町村が複数都道府県にある場合（府中市など）や「市」のような広すぎる
指定は、一致した市町村名とコードを示してエラーになります（市町村
コードで指定するか、warnings では --area と併用して都道府県で
絞り込んでください）。一致する市町村がない場合や集約通報に市町村
ブロックがない場合は、予報区単位の結果で代用せずエラーになります。warnings では --area と併用でき、
予報区単位と市町村単位を分けて表示します。watch では --area / --place
とは併用できません（市町村単位だけを監視します）。政令市の区
（例: 横浜市港北区）は集約通報では細分された区域名（例: 横浜市北部）
で載っている場合があり、そのままでは一致せずエラーになります。
エラーには同じ市の区域名とコードが候補として示されますが、区が
どの区域に当たるかは推測で割り当てないため、公式の区域定義を
確認のうえ区域名またはコードで指定し直してください。

--lang は警報・注意報の表示言語です（ja=日本語（既定）/ easy=やさしい
日本語 / en=英語）。辞書変換のためオフラインで決定的に変換され、辞書に
ない警報名は推測せず元の日本語に未翻訳マーカーを付けて表示します。
地域名は固有名詞のため翻訳しません。行動の目安は一般的な注意であり、
公式の避難指示ではありません。watch の地震・津波通知は日本語のままです。

tsunami は気象庁の津波警報・注意報・予報（電文VTSE41/VTSE42）を長期
フィードの最新通常電文から表示します（訓練・試験電文は除きます）。
--area は津波予報区名の完全一致・前方一致（例: 宮城県 / 宮城）または
予報区コードの完全一致で、複数予報区に一致する場合は候補を示して
エラーになります。最新の電文に載っていない沿岸は「警報なし」では
なくエラーになります（電文なし・取消の場合はその状態を表示し、
指定沿岸は判定できない不明として明記します）。状態は電文全体のもの
を表示し、--area 指定時は絞り込み後の状態も併記します。フィードの
確認範囲（エントリ数・期間）は常に表示します。区分不明の予報区が
ある場合や、発表から24時間以上過ぎた電文（鮮度注意）は明記し、
解除・安全とは表示しません。予想高さは公式表現（巨大・高い・
１０ｍ超など）をそのまま表示し、公式表現がない場合は不明と表示
します。到達予想時刻は予報区内で最も早い第一波の時刻です（場所に
より遅れる場合があります）。取消電文は解除とは区別して表示します。
--limit で切り詰める場合は深刻度順（区分不明は注意報・予報・解除
より先）に表示し、省略件数と区分を明記します。

typhoon は気象庁の台風解析・予報情報（電文VPTW60〜65）を随時長期
フィードの台風ごとの最新通常電文から表示します（訓練・試験電文は
除きます）。実況・推定1時間後・予報（予報円中心と半径・暴風警戒域）
を表示し、フィードの確認範囲は常に表示します。電文なし・取消は
台風が存在しない・接近していないことの証明ではなく、その旨を明記
します。消滅等（ended）の最終電文と、発表から6時間以上過ぎた電文
（鮮度注意）は明記し、現在の台風・現在の位置とは表示しません。
予報円は中心が入る確率70%の円で台風の大きさではありません。
暴風域・強風域・暴風警戒域の記載がないことは、暴風・強風の危険が
ないことを意味しません。--limit は表示する電文件数の上限です。

river-flood は指定河川洪水予報（レベル２〜５氾濫警報等、電文VXKO）を
随時長期フィードから読み取り、予報区域ごとの最新通常電文を現在状態の
候補として表示します。--river は河川名・予報区域名の部分一致、
--area-code は12桁予報区域コードの完全一致で、市町村や現在地との
対応は推測しません。電文なし・一致なし・古い電文のみ・未確認ありは
「氾濫警報なし」「安全」を意味しません。レベル２氾濫注意報解除は
その予報区域の当該レベル解除のみで、他河川・流域全体の安全を
意味しません。水位周知河川の水位到達情報は対象外です。

watch は警報・地震の新着をポーリングで検出し、ntfy / Discord / Slack /
macOS通知へ中継します（既定は標準出力、5分間隔・最小60秒）。
初回はベースラインとして状態を保存するだけで通知しません
（--notify-initial で通知）。--once は cron / launchd 用に1回だけ
実行します。--dry-run は送信も状態更新もせず内容だけ表示します。
--test-notification はポーリングも状態ファイルの読み書きもせず、
設定した通知先へテスト通知を1回だけ送って終了します（通知先設定の確認用）。
通知先URLは環境変数 SAFETY_KIT_JP_NTFY_URL /
SAFETY_KIT_JP_DISCORD_WEBHOOK_URL / SAFETY_KIT_JP_SLACK_WEBHOOK_URL でも指定できます。状態ファイルの
既定は ~/.safety-kit-jp/watch-state.json です。
各通知には緊急度 quiet（気象注意報の新規発表・気象警報等の解除・
震度3以下で津波の心配なし）/ normal（気象警報・震度4・津波注意報・
津波予報への切替・津波警報等の解除・取消・区分不明・津波確認中/不明
の地震）/ critical（特別警報・震度5弱以上・大津波警報・津波警報・
地震情報で津波警報/注意報発表中）が付きます。
watch は津波警報・注意報・予報（電文VTSE41/VTSE42）もポーリングし、
新規発表・引き上げ・津波予報への切替・解除・取消を対象沿岸・予想高さ
（公式表現）・第一波到達予想（予報区内最速）付きで通知します
（大津波警報・津波警報は critical、津波注意報・切替・解除・取消は
normal）。津波は全国一律に監視し、--area / --municipality / --place
では絞り込みません（気象の予報区・市町村と津波予報区の対応は判定
できないため、登録地点がある場合は全地点宛てにその旨を明記して
通知します）。地震情報の津波区分による緊急度引き上げも併用され、
どちらかで他方を消すことはありません。津波取得に失敗したサイクルは
partial として警報・地震の通知を続け、津波の状態は不明と表示します
（津波なしとは表示しません）。津波の公式情報は気象庁・自治体で
確認してください。
watch は台風解析・予報情報（電文VPTW60〜65）もポーリングし、
新規に確認した台風・勢力区分の引き上げ（初回番号付け含む）・
消滅等への遷移を通知します（定時の再発表・勢力低下・フィードからの
消失では通知しません）。台風フィードは毎時更新・電文は3時間ごとの
ため、台風の取得は30分に1回までに間引きます（間引いたサイクルは
「未取得」と表示し、台風なしとは表示しません）。台風も全国一律に
監視し、--area / --municipality / --place では絞り込みません
（登録地点がある場合は実況の中心までの直線距離を併記しますが、
暴風域に入るかどうかは判定しません）。台風取得に失敗したサイクルは
partial として他の通知を続け、台風の状態は不明と表示します
（台風なし／接近なしとは表示しません）。
記録的短時間大雨と噴火警報・予報は watch の対象外で、取得・通知・再送は
しません（--notify-initial でも同じ）。確認は short-heavy-rain / volcano
の個別照会を使ってください。未取得は「警報なし」や「安全」を意味しません。
watch の --min-scale は地震通知の最小震度です。震度1〜7（従来どおり
5 は震度5強、6 は震度6強）またはP2P scale値（10/20/30/40/45/50/55/60/70。
震度5弱は45、6弱は55）で指定します。実効値は起動時と --once の要約に
表示します。従来の中間値も使えます（例: 46は震度5強以上）。
換算後にscale 70を超える値（8、80、999など）は起動前にエラーになります。
quakes の --min-scale は曖昧な 5 / 6 を従来どおり拒否します。
--place は登録地点（自宅・実家・職場など）で、複数回指定できます。
形式は --place 自宅,35.4657,139.6223,神奈川,50 のように
<名前,緯度,経度,予報区[,半径km[,市町村]]>（半径の既定は100km）です。
6番目に市町村を指定した地点（例: 自宅,35.4657,139.6223,神奈川,50,横浜市）
は、その市町村単位の警報・注意報だけに一致します（予報区単位のものでは
通知されず、集約通報にない市町村はエラーになります）。市町村の照合は
地点の予報区の都道府県で絞り込むため、他都道府県の同名市町村には
一致しません。予報区と市町村の都道府県が食い違う指定もエラーです。指定すると、
警報・注意報は地点の予報区（--area と同じ部分一致/コード前方一致）に
一致するものだけ、地震は震源が地点から半径内にあるものだけが、地点名
付きで通知されます（複数地点に該当する場合は1件にまとめて全地点名を
表示）。予報区は座標から推測しないため明示が必須で、集約通報にない
予報区はエラーになります。震源位置が不明な地震と、津波警報・注意報・
津波注意報が発表中、または津波の有無が確認中の地震（対象沿岸不明）は、
距離で消さず全地点宛てに通知します（ただし --min-scale とはAND条件で、
震度が閾値未満の地震はこの例外でも通知されません）。
--area とは併用できません（地点ごとの予報区が優先）。--min-scale とは
併用できます（AND条件）。地点の座標は通知にも状態ファイルにも入りません
（通知には地点名のみ、状態ファイルには約1kmに丸めた座標を含む設定の
ハッシュのみ。状態ファイルには未達通知の地点名・タイトルや単一地域・
市町村設定が平文で残る場合があるため、機密として扱ってください。
権限0600で書き込みます）。地点設定を
変えると、洪水や誤解除を防ぐため両ソースとも再ベースラインされます
（発動中のものを知りたい場合は --notify-initial）。
--min-urgency discord=normal,macos=critical のように通知先ごとの
最小緊急度を指定すると、それ未満の通知はその通知先へ送られません
（例: Discordには警報以上だけ、macOSは重大だけ鳴らす）。指定した
通知先が有効化されていない場合や不明な緊急度はエラーになります。
テスト通知は quiet のため、最小緊急度が normal 以上の通知先では
送信されず、その旨が表示されます（設定確認にはなりません）。

--json は照会系サブコマンド（shelters / warnings / quakes / tsunami /
typhoon / tornado / short-heavy-rain / volcano / river-flood / hazard / elevation / seismic / wbgt / heat-alert-archive）で、Result型（ok / data または error /
source / disclaimer）をそのままJSONで標準出力へ出します。出典・免責は
JSON内にも保持され、省略されません。エラー時もJSONを標準出力へ出し、
終了コード（1=取得失敗等、2=使い方の誤り・住所候補が曖昧）で成否を
判定してください。--address 指定時は住所検索のResultを geocode フィールド
に併記します。表示専用オプションは黙って無視せずエラーにします
（warnings / tsunami / typhoon の --limit、warnings の --lang easy|en は --json と
併用不可。shelters / quakes の --limit は取得件数自体に効くため併用可）。
watch（継続的な通知中継）と update-data（データ更新の実行）には
--json はありません。

--quiet は照会系サブコマンドで、毎回表示される一般免責文だけを
短縮表示にします。「公式の緊急速報の代替ではない」旨と、出典・
取得／発表時刻の表示は短縮時も残ります。ハザード・地震ハザード
確率の分野別免責と、warnings の easy/en 用免責（もともと短文）は
全文のままです。--json とは併用できません（JSON内の免責は省略・
短縮しません）。watch / update-data には --quiet はありません
（通知・更新結果の免責は全文表示）。

注意: 本ツールは公式の緊急速報の代替ではありません。避難所データは
最新でない場合があります。最新の指定状況は各市町村にご確認ください。`);
}

type ResolvedCoords =
  | { lat: number; lon: number; geocode?: unknown; geocodingSource?: SourceInfo }
  | { error: string; code: number; jsonPayload?: unknown };

/** Machine-readable usage error, same shape as an error Result. */
function jsonUsageError(message: string): unknown {
  return {
    ok: false,
    error: { kind: "invalid-input", message },
    disclaimer: GENERAL_DISCLAIMER,
  };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

/**
 * Resolve --lat/--lon or --address to coordinates.
 *
 * --address uses the CSIS Simple Geocoding experiment directly (see core
 * geocode.ts). A coordinate is used only when core's selection is
 * unambiguous (exact / normalized-match / single candidate) and the
 * matched title is printed in ordinary modes. Ambiguous candidates
 * are never selected. Shareable GeoJSON mode never emits the query,
 * candidate details or raw coordinate input, even on error.
 */
async function resolveCoords(
  opts: Map<string, string>,
  json = false,
  quiet = false,
  shareable = false,
): Promise<ResolvedCoords> {
  const address = opts.get("address");
  const hasLatLon = opts.has("lat") || opts.has("lon");
  if (address !== undefined && hasLatLon) {
    const error = "--address と --lat/--lon は併用できません";
    return { error, code: 2, jsonPayload: jsonUsageError(error) };
  }
  if (address !== undefined) {
    if (address.trim() === "") {
      const error = "--address には住所が必要です";
      return { error, code: 2, jsonPayload: jsonUsageError(error) };
    }
    const res = await geocodeAddress(address);
    if (shareable) {
      // Keep the required attribution without relaying candidate
      // details, source URLs with queries, or upstream error text.
      const source = res.source && {
        name: "CSISシンプルジオコーディング実験を利用（東京大学空間情報科学研究センター）",
        url: "https://geocode.csis.u-tokyo.ac.jp/",
        retrievedAt: res.source.retrievedAt,
      };
      if (!res.ok) {
        const error = res.error.kind === "not-found"
          ? "住所の候補が見つかりません。住所を確認するか、緯度・経度を指定してください。"
          : "住所を照会できません。時間を置くか、緯度・経度を指定してください。";
        return { error, code: 1, jsonPayload: err(res.error.kind, error, source) };
      }
      if (res.data.selection.kind === "ambiguous") {
        const error = "住所の候補を一意に決められません。都道府県から詳しく指定するか、緯度・経度を指定してください。";
        return { error, code: 2, jsonPayload: err("invalid-input", error, source, "ambiguous-address") };
      }
      const { lat, lon } = res.data.selection.candidate;
      return { lat, lon, geocodingSource: source };
    }
    if (!res.ok) {
      return { error: formatResultError(res, quiet), code: 1, jsonPayload: res };
    }
    const { selection } = res.data;
    if (selection.kind === "ambiguous") {
      const lines = selection.candidates.map(
        (c) => `  - ${c.title} (${c.lat}, ${c.lon})`,
      );
      return {
        error:
          `住所「${res.data.query}」の候補が一意に決まりません。` +
          (res.data.caution ? `${res.data.caution} ` : "") +
          `勝手に選ばないため終了します。都道府県から詳しく指定するか、--lat/--lon を使ってください:\n` +
          lines.join("\n") +
          `\n出典: ${res.source.name} ${res.source.url} / 取得時刻: ${res.source.retrievedAt}` +
          `\n※ ${generalDisclaimer(quiet)}`,
        code: 2,
        // JSON mode: never pick a candidate silently either; the
        // full geocode Result (candidates, caution, source) rides
        // along so scripts can show the choices instead of guessing.
        jsonPayload: {
          ok: false,
          error: {
            kind: "invalid-input",
            code: "ambiguous-address",
            message:
              `住所「${res.data.query}」の候補が一意に決まりません。` +
              (res.data.caution ? `${res.data.caution} ` : "") +
              "勝手に選ばないため終了します。都道府県から詳しく指定するか、--lat/--lon を使ってください。",
          },
          geocode: res,
          disclaimer: GENERAL_DISCLAIMER,
        },
      };
    }
    const c = selection.candidate;
    if (json) return { lat: c.lat, lon: c.lon, geocode: res };
    console.log(
      `住所「${res.data.query}」→「${c.title}」(${c.lat}, ${c.lon})` +
        ` [候補${res.data.candidates.length}件中、判定: ${selection.kind}]`,
    );
    console.log(`出典: ${res.source.name} ${res.source.url}`);
    console.log(`取得時刻: ${res.source.retrievedAt}`);
    return { lat: c.lat, lon: c.lon };
  }
  if (!opts.has("lat") || !opts.has("lon")) {
    const error = "--lat と --lon、または --address が必要です";
    return { error, code: 2, jsonPayload: jsonUsageError(error) };
  }
  const lat = numOpt(opts, "lat", { min: -90, max: 90 });
  if (!lat.ok) {
    const error = shareable ? "--lat には -90〜90 の緯度を指定してください" : lat.error;
    return { error, code: 2, jsonPayload: jsonUsageError(error) };
  }
  const lon = numOpt(opts, "lon", { min: -180, max: 180 });
  if (!lon.ok) {
    const error = shareable ? "--lon には -180〜180 の経度を指定してください" : lon.error;
    return { error, code: 2, jsonPayload: jsonUsageError(error) };
  }
  return { lat: lat.value as number, lon: lon.value as number };
}

/** Parse --lang (ja|easy|en, default ja); undefined means invalid. */
function langOpt(opts: Map<string, string>): WarningLocale | undefined {
  const v = opts.get("lang") ?? "ja";
  return isWarningLocale(v) ? v : undefined;
}

/**
 * Age of the warnings bulletin at retrieval (report time ->
 * retrieval time), as a display line. This does not determine
 * the expiry or current validity of individual warnings: the
 * elapsed time itself is shown so an old bulletin whose "no
 * warnings" would otherwise read as a current all-clear is
 * visible as old. A report time after the retrieval time (clock
 * skew) is named as such instead of a negative age. Undefined
 * when either timestamp is unparseable (core already rejects
 * bulletins without a parseable report time; this guards
 * hand-built data).
 */
function warningsBulletinAgeLine(
  reportDateTime: string | undefined,
  retrievedAt: string,
  lang: WarningLocale,
): string | undefined {
  const reportMs = Date.parse(reportDateTime ?? "");
  const retrievedMs = Date.parse(retrievedAt);
  if (!Number.isFinite(reportMs) || !Number.isFinite(retrievedMs)) {
    return undefined;
  }
  const ageMs = retrievedMs - reportMs;
  if (ageMs < 0) {
    const note = lang === "en"
      ? "Note: the bulletin report time is later than the retrieval " +
          "time (possible clock skew); treat its freshness as unknown."
      : lang === "easy"
        ? "※発表の時刻が取得の時刻より後です。新しいかどうか分かりません。"
        : "※発表時刻が取得時刻より未来です（時刻のずれの可能性）。" +
            "鮮度は不明として扱ってください。";
    return note + (lang === "en" ? " This does not determine when individual warnings expire." :
      lang === "easy" ? "このお知らせでは、警報・注意報がいつまで有効かは判定しません。" : "個々の警報・注意報の有効期限は判定していません。");
  }
  const totalMinutes = Math.floor(ageMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (lang === "en") {
    const age =
      days > 0
        ? `about ${days}d${hours ? ` ${hours}h` : ""}`
        : hours > 0
          ? `about ${hours}h${minutes ? ` ${minutes}m` : ""}`
          : totalMinutes > 0
            ? `about ${minutes}m`
            : "less than a minute";
    return (
      `Bulletin age at retrieval: ${age} (report time to retrieval ` +
      "time; this does not determine when warnings expire)."
    );
  }
  const age =
    days > 0
      ? `約${days}日${hours ? `${hours}時間` : ""}`
      : hours > 0
        ? `約${hours}時間${minutes ? `${minutes}分` : ""}`
        : totalMinutes > 0
          ? `約${minutes}分`
          : "1分未満";
  return lang === "easy"
    ? `このお知らせは、発表から取得まで${age}たっています。` +
        "このお知らせでは、警報・注意報がいつまで有効かは判定しません。"
    : `電文の古さ: 発表から取得まで${age}` +
        "（個々の警報・注意報の有効期限は判定していません）。";
}

/**
 * Bulletin freshness for `warnings --json`, as an additive field
 * next to the unchanged Result keys (ok/data/source/disclaimer):
 * age at retrieval in whole minutes, or freshness unknown with
 * the reason (missing/invalid report time, invalid retrieval
 * time, future report time) -- never a negative or zero age for
 * an unproven bulletin. Individual warning expiry is not
 * determined from the bulletin, and the field says so instead of
 * letting a bare report time read as current validity.
 */
function warningsBulletinFreshness(
  reportDateTime: string | undefined,
  retrievedAt: string,
): {
  reportDateTime: string | null;
  retrievedAt: string;
  freshness: "known" | "unknown";
  freshnessUnknownReason?:
    | "missing-or-invalid-report-time"
    | "invalid-retrieved-at"
    | "future-report-time";
  ageAtRetrievalMinutes: number | null;
  expiryDetermined: false;
} {
  const reportMs = Date.parse(reportDateTime ?? "");
  const retrievedMs = Date.parse(retrievedAt);
  const base = {
    reportDateTime: Number.isFinite(reportMs)
      ? (reportDateTime as string)
      : null,
    retrievedAt,
    expiryDetermined: false as const,
  };
  if (!Number.isFinite(reportMs)) {
    return {
      ...base,
      freshness: "unknown",
      freshnessUnknownReason: "missing-or-invalid-report-time",
      ageAtRetrievalMinutes: null,
    };
  }
  if (!Number.isFinite(retrievedMs)) {
    return {
      ...base,
      freshness: "unknown",
      freshnessUnknownReason: "invalid-retrieved-at",
      ageAtRetrievalMinutes: null,
    };
  }
  if (retrievedMs < reportMs) {
    return {
      ...base,
      freshness: "unknown",
      freshnessUnknownReason: "future-report-time",
      ageAtRetrievalMinutes: null,
    };
  }
  return {
    ...base,
    freshness: "known",
    ageAtRetrievalMinutes: Math.floor((retrievedMs - reportMs) / 60000),
  };
}

/** Attribute a fetched bulletin even when no warning state could advance. */
function printWatchWarningsBulletin(outcome: PollOutcome): void {
  if (outcome.warningsBulletin) {
    // Degraded cycles (e.g. a municipality watch the bulletin
    // could not verify) have no sources.warnings line above;
    // name the fetched bulletin's source here so the age and
    // municipality-unknown notes are attributable.
    if (
      !outcome.sources?.warnings &&
      outcome.warningsBulletin.sourceName !== undefined &&
      outcome.warningsBulletin.sourceUrl !== undefined
    ) {
      console.log(
        `出典: ${outcome.warningsBulletin.sourceName} ` +
          `${outcome.warningsBulletin.sourceUrl}` +
          ` / 取得時刻: ${outcome.warningsBulletin.retrievedAt}` +
          (outcome.warningsBulletin.reportDateTime
            ? ` / 電文の発表時刻: ${outcome.warningsBulletin.reportDateTime}`
            : ""),
      );
    }
    const bulletinAge = warningsBulletinAgeLine(
      outcome.warningsBulletin.reportDateTime,
      outcome.warningsBulletin.retrievedAt,
      "ja",
    );
    console.log(
      bulletinAge ??
        "※電文の発表時刻が不明なため、古さ（鮮度）は不明です" +
          "（個々の警報・注意報の有効期限は判定していません）。",
    );
    if (outcome.warningsBulletin.scopeUnconfirmed) {
      console.log("※ 地域コード不足で警報の対象範囲を確定できません。警報・注意報がないことを意味しません。");
    }
    if (outcome.warningsBulletin.municipalityUnknown !== undefined) {
      console.log(
        municipalityUnknownLine(
          outcome.warningsBulletin.municipalityUnknown,
          "ja",
        ),
      );
    }
  }
}

/**
 * Partial-failure note for a bulletin whose municipality block is
 * absent or unusable: forecast-area results still print, but
 * municipality-level status is unknown -- never an all-clear and
 * never silently substituted by the coarser granularity. (With
 * --municipality, core errors instead, so this line only appears
 * when municipality data was not requested.)
 */
function municipalityUnknownLine(
  reason: string | undefined,
  lang: WarningLocale,
): string {
  if (lang === "en") {
    return (
      "Note: municipality-level warnings/advisories are unknown " +
      "(the bulletin carried no usable municipality block). " +
      "Forecast-area results are not a substitute; this does not " +
      "mean there are no municipality-level warnings."
    );
  }
  if (lang === "easy") {
    return (
      "※市や町ごとの警報・注意報は分かりません。" +
      "広い地域（予報区）の結果で代わりにはしません。" +
      "警報・注意報がないという意味ではありません。"
    );
  }
  return (
    `※ 市町村単位の警報・注意報は不明です（${reason ?? "集約通報に市町村等ブロックがありません"}）。` +
    "予報区単位の結果で代用していません。" +
    "市町村単位で警報・注意報がないことを意味しません。"
  );
}

/**
 * Unified attribution/disclaimer footer for every output path.
 * Success and empty-result paths print the general disclaimer, the
 * source, and the retrieval/data timestamp; error paths that
 * involved a data source print the source that was attempted and
 * the attempt time (取得試行時刻 — the data was NOT obtained), plus
 * the disclaimer. Pure usage errors (exit 2, nothing fetched) are
 * the only paths without a footer.
 */
function printFooter(source: SourceInfo, quiet = false): void {
  console.log(`※ ${generalDisclaimer(quiet)}`);
  console.log(`出典: ${source.name} ${source.url}`);
  console.log(`取得時刻: ${source.retrievedAt}`);
}

function errorFooterLines<T>(res: Result<T>, quiet = false): string[] {
  if (res.ok) return [];
  const lines: string[] = [];
  if (res.source?.name) {
    lines.push(`出典: ${res.source.name} ${res.source.url}`);
    lines.push(`取得試行時刻: ${res.source.retrievedAt}`);
  }
  // Shorten only the general disclaimer; any other disclaimer
  // text riding on the Result stays in full (fail-closed).
  lines.push(
    `※ ${quiet && res.disclaimer === GENERAL_DISCLAIMER ? SHORT_GENERAL_DISCLAIMER : res.disclaimer}`,
  );
  return lines;
}

function formatResultError<T>(res: Result<T>, quiet = false): string {
  if (res.ok) return "";
  return [
    `エラー (${res.error.kind}): ${res.error.message}`,
    ...errorFooterLines(res, quiet),
  ].join("\n");
}

function failResult<T>(res: Result<T>, json = false, quiet = false): number {
  if (json) printJson(res);
  else console.error(formatResultError(res, quiet));
  return 1;
}

/**
 * Emit a Result as JSON (with the geocode Result attached when the
 * coordinates came from --address), including on downstream lookup
 * failure, and return the exit code. The geocode Result is intentional
 * output separate from the lookup diagnostic. Source and disclaimer
 * are never dropped.
 */
function emitJsonResult<T>(
  res: Result<T>,
  coords?: { geocode?: unknown },
): number {
  printJson(
    coords?.geocode !== undefined ? { ...res, geocode: coords.geocode } : res,
  );
  return res.ok ? 0 : 1;
}

/**
 * Warnings error footer in the requested display language: the
 * localized disclaimer replaces the general Japanese one for
 * easy/en, matching the success-path footer for those locales.
 */
function failWarningsResult<T>(
  res: Result<T>,
  lang: WarningLocale,
  json = false,
  quiet = false,
): number {
  // easy/en disclaimer is already the short form; --quiet only
  // shortens the general Japanese disclaimer on the ja path.
  if (res.ok || lang === "ja" || json) return failResult(res, json, quiet);
  const lines = [`エラー (${res.error.kind}): ${res.error.message}`];
  if (res.source?.name) {
    lines.push(
      lang === "en"
        ? `Source: ${res.source.name} ${res.source.url}`
        : `出典: ${res.source.name} ${res.source.url}`,
    );
    lines.push(
      lang === "en"
        ? `Attempted: ${res.source.retrievedAt}`
        : `取得試行時刻: ${res.source.retrievedAt}`,
    );
  }
  lines.push(LOCALIZED_WARNINGS_DISCLAIMER[lang]);
  console.error(lines.join("\n"));
  return 1;
}

/** Run one CLI invocation; returns the exit code, never exits. */
export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const { cmd, opts, multi, error: parseError } = parseArgs(argv);
  const json = opts.has("json");
  const quiet = opts.has("quiet");
  // A parse error can occur before --json itself is reached (a
  // missing flag value, an extra positional, --json=true), leaving
  // it out of opts. The caller still asked for JSON, so usage
  // errors are formatted from the raw argv, not only from opts.
  // An exact "--json" token can never be a flag value: parseArgs
  // rejects a following "--..." token as a missing value.
  const jsonRequested =
    json || argv.some((a) => a === "--json" || a.startsWith("--json="));
  const geojsonRequested =
    opts.has("geojson") ||
    argv.some((a) => a === "--geojson" || a.startsWith("--geojson="));
  // Usage errors in --json mode are JSON on stdout too, so a script
  // never has to parse human text; the exit code still says 2.
  const usageError = (message: string, shareableMessage?: string): number => {
    if (geojsonRequested) {
      printJson(jsonUsageError(
        shareableMessage ?? "--geojson の指定が正しくありません。--help で使い方を確認してください",
      ));
    } else if (jsonRequested) printJson(jsonUsageError(message));
    else console.error(message);
    return 2;
  };
  // Use only fixed strings with this helper.
  const geojsonUsageError = (message: string): number => usageError(message, message);
  const coordsError = (coords: { error: string; code: number; jsonPayload?: unknown }): number => {
    if ((json || opts.has("geojson")) && coords.jsonPayload !== undefined) {
      printJson(coords.jsonPayload);
    }
    else console.error(coords.error);
    return coords.code;
  };
  if (parseError) {
    return usageError(parseError);
  }
  if (opts.has("help")) {
    usage();
    return 0;
  }
  if (json && quiet) {
    return usageError(
      "--json では --quiet は使えません（JSON内の免責は省略・短縮しません）",
    );
  }

  if (cmd === "shelters") {
    const geojson = opts.has("geojson");
    if (geojson && json) {
      return geojsonUsageError("--geojson と --json は併用できません");
    }
    if (geojson && quiet) {
      return geojsonUsageError(
        "--geojson では --quiet は使えません（GeoJSON内の免責は省略・短縮しません）",
      );
    }
    if (geojson && opts.has("pet")) {
      return geojsonUsageError(
        "--geojson と --pet は併用できません（ペット同行属性の再共有条件が未確認のため出力・選別しません）",
      );
    }
    const rawType = opts.get("type");
    const type = rawType === undefined ? undefined : parseDisasterType(rawType);
    if (rawType !== undefined && type === undefined) {
      return usageError(
        `不明な災害種別: ${rawType} (${DISASTER_TYPES.join(" | ")} / ${DISASTER_TYPE_NAMES_JA})`,
        "--type の災害種別が正しくありません",
      );
    }
    const limit = numOpt(opts, "limit", { integer: true, min: 1 });
    if (!limit.ok) {
      return usageError(limit.error, "--limit には正の整数を指定してください");
    }
    const radius = numOpt(opts, "radius", { min: 0, exclusiveMin: true });
    if (!radius.ok) {
      return usageError(radius.error, "--radius には正の数を指定してください");
    }
    const coords = await resolveCoords(opts, json, quiet, geojson);
    if ("error" in coords) {
      return coordsError(coords);
    }
    const { lat, lon } = coords;
    const search = { lat, lon, disasterType: type, limit: limit.value, radiusKm: radius.value };
    if (geojson) {
      const geo = searchSheltersGeoJson(search);
      const geocodingSource = coords.geocodingSource;
      if (!geo.ok) {
        printJson({ ...geo, ...(geocodingSource ? { geocodingSource } : {}) });
        return 1;
      }
      if (geocodingSource) {
        const attribution = {
          geocodingSource,
          geocodingCaution:
            "住所照会の座標は入力地点とずれる場合があります。起点を正確に指定するには緯度・経度を入力してください。",
        };
        printJson({
          ...geo.data,
          features: geo.data.features.map((feature) => ({
            ...feature,
            properties: { ...feature.properties, ...attribution },
          })),
          safetyKitJp: { ...geo.data.safetyKitJp, ...attribution },
        });
      } else {
        printJson(geo.data);
      }
      return 0;
    }
    const petOnly = opts.has("pet");
    const res = searchShelters({
      ...search,
      petAccompanied: petOnly ? true : undefined,
    });
    if (json) {
      if (!res.ok) return emitJsonResult(res, coords);
      // The human stale warning does not reach JSON consumers, so
      // carry the same judgment as an additive field (unknown stays
      // explicit, never fresh), like quakesFreshness.
      // Same for the update-check record saved with the bundle
      // (Q-04 slice 6): explicit unknown for a missing/malformed
      // record, distinct from dataFreshness above. A malformed
      // record must not leak through data.manifest as apparent
      // success, so the manifest copy drops it when unknown.
      const updateCheck = dataUpdateCheck(res.data.manifest);
      const manifest = res.data.manifest
        ? updateCheck.status === "unknown"
          ? (() => {
              const copy = { ...res.data.manifest };
              delete copy.updateCheck;
              return copy;
            })()
          : { ...res.data.manifest, updateCheck }
        : res.data.manifest;
      printJson({
        ...res,
        data: { ...res.data, manifest },
        ...(coords.geocode !== undefined ? { geocode: coords.geocode } : {}),
        dataFreshness: shelterDataFreshness(res.data.manifest),
        dataUpdateCheck: updateCheck,
      });
      return 0;
    }
    if (!res.ok) return failResult(res, false, quiet);
    const { hits, manifest, petCoverage } = res.data;
    const freshness = shelterDataFreshness(manifest);
    console.log(
      `近くの避難場所・避難所 (${lat}, ${lon})${type ? ` / ${DISASTER_LABELS[type]}対応` : ""}${petOnly ? " / ペット同行可（出典あり）" : ""}: ${hits.length}件`,
    );
    for (const h of hits) {
      const kindLabel = h.kind === "emergency" ? "指定緊急避難場所" : "指定避難所";
      const types = h.disasterTypes.map((t) => DISASTER_LABELS[t]).join("・");
      const petScope = petScopeLabel(h.pet);
      const petLabel =
        h.pet.status === "unknown"
          ? "ペット同行: 不明（未確認）"
          : `ペット同行: ${h.pet.status === "allowed" ? "可" : "不可"}` +
            (petScope ? `（${petScope}）` : "") +
            `（出典: ${h.pet.source?.name} ${h.pet.source?.url}、確認日: ${h.pet.source?.retrievedAt}）` +
            (h.pet.note ? ` ※${h.pet.note}` : "");
      console.log(
        `- ${h.distanceKm.toFixed(2)}km ${h.name} [${kindLabel}] ${h.address}` +
          (types ? ` (対応: ${types})` : "") +
          ` [${shelterConditionsLabel(h.conditions)}]` +
          ` [${petLabel}]`,
      );
    }
    if (manifest) {
      console.log(`出典: ${manifest.source.attribution}`);
      console.log(
        freshness.freshness === "known"
          ? `データ取得日: ${manifest.retrievedAt}（${freshness.ageDays}日前）`
          : "データ取得日: 不明（経過日数不明）",
      );
      const updateCheck = dataUpdateCheck(manifest);
      const updateLabel = dataUpdateCheckLabel(updateCheck);
      console.log(
        `避難所データの更新照合: ${updateCheck.status === "succeeded"
          ? `同梱版の照合成功: ${updateCheck.checkedAt}${updateCheck.changed ? "（差分あり）" : "（差分なし）"}` +
            `／試行: ${updateCheck.attemptedAt}（以降の照合結果は同梱版からは不明）`
          : updateLabel}`,
      );
      if (freshness.stale === true) {
        console.log(
          `⚠ 同梱データは満${freshness.staleAfterDays + 1}日以上前のものです。` +
            "指定が変更されている可能性があります。update-data で更新するか、" +
            "各市町村の最新情報をご確認ください。",
        );
      }
    }
    console.log(
      "※ 備考・受入対象者・その他市町村長が必要と認める事項は指定ごとの原文です。" +
        "記載なし・未収録は条件がないことや開設中を意味しません。" +
        "開設状況と最新の指定は各市町村にご確認ください。",
    );
    console.log(
      `※ ペット同行可否の収録は公式出典のある${petCoverage.records}行` +
        `（可${petCoverage.allowed}行・不可${petCoverage.notAllowed}行）のみです。` +
        "不明・未表示は同行不可を意味しません。最新の指定・可否は各市町村にご確認ください。",
    );
    console.log(`※ ${generalDisclaimer(quiet)}`);
    return 0;
  }

  if (cmd === "warnings") {
    const lang = langOpt(opts);
    if (!lang) {
      return usageError(`不明な言語: ${opts.get("lang")} (ja | easy=やさしい日本語 | en)`);
    }
    const limitOpt = numOpt(opts, "limit", { integer: true, min: 1 });
    if (!limitOpt.ok) {
      return usageError(limitOpt.error);
    }
    if (opts.has("area") && !(opts.get("area") ?? "").trim()) {
      return usageError("--area には地域名または地域コードが必要です");
    }
    if (opts.has("municipality") && !(opts.get("municipality") ?? "").trim()) {
      return usageError("--municipality には市町村名または市町村コードが必要です");
    }
    if (json && limitOpt.value !== undefined) {
      return usageError(
        "--json では --limit は使えません（表示の切り詰めではなくResult全体を出力します）",
      );
    }
    if (json && lang !== "ja") {
      return usageError(
        "--json では --lang easy|en は使えません（Resultの原文データを出力します）",
      );
    }
    const res = await getWarnings({
      area: opts.get("area") || undefined,
      municipality: opts.get("municipality") || undefined,
    });
    if (json) {
      if (!res.ok) return emitJsonResult(res);
      printJson({
        ...res,
        bulletinFreshness: warningsBulletinFreshness(
          res.data.reportDateTime,
          res.source.retrievedAt,
        ),
      });
      return 0;
    }
    if (!res.ok) return failWarningsResult(res, lang, false, quiet);
    const limit = limitOpt.value ?? 50;
    // Sections by granularity, never mixed: forecast-area results
    // are shown unless only --municipality was given; the
    // municipality section appears only when --municipality was
    // given (core errors on unknown/unavailable municipality, so
    // reaching here means the municipality data is real).
    interface Section {
      granularity: "forecast-area" | "municipality";
      items: typeof res.data.warnings;
      matchedNames?: string;
    }
    const sections: Section[] = [];
    if (!opts.has("municipality") || opts.has("area")) {
      sections.push({
        granularity: "forecast-area",
        items: res.data.warnings,
        matchedNames: res.data.areaFilter?.matchedAreas
          .map((a) => (a.code ? `${a.name}（コード ${a.code}）` : a.name))
          .join("・"),
      });
    }
    if (opts.has("municipality")) {
      sections.push({
        granularity: "municipality",
        items: res.data.municipalityWarnings ?? [],
        // Codes always shown: municipality names repeat nationwide
          // （府中市 etc.), so the name alone does not identify scope.
          matchedNames: res.data.municipalityFilter?.matchedMunicipalities
            .map((a) => (a.code ? `${a.name}（コード ${a.code}）` : a.name))
            .join("・"),
      });
    }
    const multiSection = sections.length > 1;
    const bulletinAgeLine = warningsBulletinAgeLine(
      res.data.reportDateTime,
      res.source.retrievedAt,
      lang,
    );
    const municipalityUnknown =
      res.data.municipalityWarnings === undefined
        ? municipalityUnknownLine(res.data.municipalityUnavailableReason, lang)
        : undefined;
    // Both filters: the municipality match was scoped only by the
    // forecast area's prefecture code. Say so next to the results
    // so a municipality in a different forecast area of the same
    // prefecture (e.g. Sapporo under a Soya query -- Hokkaido
    // forecast areas all share the "01" prefix) is not read as
    // belonging to the named forecast area.
    const areaConstraintNote =
      res.data.municipalityFilter?.areaConstraint ===
      "prefecture-prefix-only"
        ? lang === "en"
          ? "Note: the municipality match was scoped only by the " +
            "forecast area's prefecture code; membership in the " +
            "named forecast area is not confirmed."
          : lang === "easy"
            ? "※市や町のしぼりこみは、都道府県のコードが同じこと" +
              "だけを確かめています。指定した予報区に入っているかは" +
              "確かめていません。"
            : "※ 市町村単位の絞り込みは予報区の都道府県コード一致" +
              "までで、指定予報区への所属は確認していません。"
        : undefined;
    const forecastOnlyZero =
      lang === "en"
        ? "No matching warnings or advisories at forecast-area level in this bulletin."
        : "この電文の予報区単位では、該当する警報・注意報はありません。";
    // Severity-first retention for --limit (special > warning >
    // unknown > advisory, kept items in source order): source-order
    // slicing could hide a late-bulletin special warning behind
    // advisories. The omitted note names the omitted levels so a
    // truncated list never reads as the whole picture.
    const omittedNote = (selection: WarningLimitSelection): string => {
      const labels: Record<WarningLevel, string> =
        lang === "en"
          ? {
              "special-warning": "special warnings",
              warning: "warnings",
              unknown: "unknown-level",
              advisory: "advisories",
            }
          : {
              "special-warning": "特別警報",
              warning: "警報",
              unknown: "区分不明",
              advisory: "注意報",
            };
      const parts = (
        Object.entries(selection.omittedLevelCounts) as [
          WarningLevel,
          number,
        ][]
      )
        .filter(([, n]) => n > 0)
        .map(([level, n]) =>
          lang === "en" ? `${labels[level]}: ${n}` : `${labels[level]}${n}件`,
        );
      return lang === "en"
        ? `...and ${selection.omitted.length} more (${parts.join(", ")}; use --limit)`
        : `…ほか ${selection.omitted.length}件（${parts.join("・")}、--limit で表示件数を変更）`;
    };
    if (lang !== "ja") {
      // Localized view: severity order （特別警報 first), dictionary
      // conversion, untranslated kinds keep the original Japanese
      // with an explicit marker. Default ja output below is unchanged.
      console.log(
        lang === "en"
          ? `JMA warnings/advisories (reported: ${res.data.reportDateTime ?? "unknown"})`
          : `気象庁のお知らせ（発表: ${res.data.reportDateTime ?? "不明"}）`,
      );
      if (bulletinAgeLine) console.log(bulletinAgeLine);
      for (const section of sections) {
        const selection = selectWarningsForLimit(section.items, limit);
        const localized = formatWarnings(selection.items, lang);
        if (section.granularity === "municipality") {
          console.log(
            lang === "en"
              ? `Municipality level (municipality: ${section.matchedNames}):`
              : `市町村単位（対象市町村: ${section.matchedNames}）:`,
          );
        } else if (section.matchedNames) {
          console.log(
            lang === "en"
              ? `Area: ${section.matchedNames}`
              : `対象地域: ${section.matchedNames}`,
          );
        }
        if (localized.length === 0) {
          console.log(
            municipalityUnknown && section.granularity === "forecast-area"
              ? forecastOnlyZero
              : lang === "en"
              ? section.matchedNames
                ? section.granularity === "municipality"
                  ? `No warnings or advisories for ${section.matchedNames} (municipality level).`
                  : `No warnings or advisories for ${section.matchedNames}.`
                : "No matching warnings or advisories."
              : section.matchedNames
                ? section.granularity === "municipality"
                  ? `対象市町村（${section.matchedNames}）に該当する警報・注意報はありません。`
                  : `対象地域（${section.matchedNames}）に該当する警報・注意報はありません。`
                : "該当する警報・注意報はありません。",
          );
        }
        for (const w of localized) {
          console.log(`- ${w.headline}`);
          if (w.guidance) console.log(`  ${w.guidance}`);
        }
        if (selection.omitted.length > 0) {
          console.log(omittedNote(selection));
        }
      }
      if (areaConstraintNote) console.log(areaConstraintNote);
      if (municipalityUnknown) console.log(municipalityUnknown);
      console.log(LOCALIZED_WARNINGS_DISCLAIMER[lang]);
      console.log(
        lang === "en"
          ? `Source: ${res.source.name} ${res.source.url}`
          : `出典: ${res.source.name} ${res.source.url}`,
      );
      console.log(
        lang === "en"
          ? `Retrieved: ${res.source.retrievedAt}`
          : `取得時刻: ${res.source.retrievedAt}`,
      );
      return 0;
    }
    console.log(`${res.data.title} (発表: ${res.data.reportDateTime ?? "不明"})`);
    if (bulletinAgeLine) console.log(bulletinAgeLine);
    for (const section of sections) {
      const selection = selectWarningsForLimit(section.items, limit);
      const list = selection.items;
      if (section.granularity === "municipality") {
        console.log(`市町村単位（対象市町村: ${section.matchedNames}）:`);
      } else if (section.matchedNames) {
        console.log(
          multiSection
            ? `予報区単位（対象地域: ${section.matchedNames}）:`
            : `対象地域: ${section.matchedNames}`,
        );
      } else if (multiSection) {
        console.log("予報区単位:");
      }
      if (list.length === 0) {
        console.log(
          municipalityUnknown && section.granularity === "forecast-area"
            ? forecastOnlyZero
            : section.matchedNames
            ? section.granularity === "municipality"
              ? `対象市町村（${section.matchedNames}）に該当する警報・注意報はありません。`
              : `対象地域（${section.matchedNames}）に該当する警報・注意報はありません。`
            : "該当する警報・注意報はありません。",
        );
      }
      for (const w of list) {
        console.log(
          `- ${w.areaName}${w.granularity === "municipality" && w.areaCode ? `（コード ${w.areaCode}）` : ""}: ${w.kindName}${w.status ? ` (${w.status})` : ""}`,
        );
      }
      if (selection.omitted.length > 0) {
        console.log(omittedNote(selection));
      }
    }
    if (areaConstraintNote) console.log(areaConstraintNote);
    if (municipalityUnknown) console.log(municipalityUnknown);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "tsunami") {
    const limitOpt = numOpt(opts, "limit", { integer: true, min: 1 });
    if (!limitOpt.ok) {
      return usageError(limitOpt.error);
    }
    if (opts.has("area") && !(opts.get("area") ?? "").trim()) {
      return usageError("--area には津波予報区名または予報区コードが必要です");
    }
    if (json && limitOpt.value !== undefined) {
      return usageError(
        "--json では --limit は使えません（表示の切り詰めではなくResult全体を出力します）",
      );
    }
    const res = await getTsunami({ area: opts.get("area") || undefined });
    if (json) return emitJsonResult(res);
    if (!res.ok) return failResult(res, false, quiet);
    const { state, bulletin } = res.data;
    const coverageLine =
      `フィード確認: エントリ ${res.data.feedCoverage.entriesChecked}件、` +
      `期間 ${res.data.feedCoverage.oldestEntryUpdated ?? "不明"} 〜 ` +
      `${res.data.feedCoverage.newestEntryUpdated ?? "不明"}`;
    const gradeLabel: Record<TsunamiGrade, string> = {
      "major-warning": "大津波警報",
      warning: "津波警報",
      advisory: "津波注意報",
      forecast: "津波予報",
      cleared: "解除",
      none: "津波なし",
      unknown: "区分不明",
    };
    const countsText = (
      counts: Partial<Record<TsunamiGrade, number>> | undefined,
    ): string =>
      counts
        ? Object.entries(counts)
            .filter(([, n]) => (n ?? 0) > 0)
            .map(([g, n]) => `${gradeLabel[g as TsunamiGrade]} ${n}件`)
            .join("、")
        : "";
    const unresolvedLine = res.data.areaFilter?.unresolved
      ? `※ 指定された津波予報区「${res.data.areaFilter.query}」については、` +
        "電文に予報区が載っていないため判定できません（不明であり、" +
        "警報がないことを意味しません）。"
      : undefined;
    if (state === "no-bulletin-in-feed" || !bulletin) {
      console.log(
        "津波警報・注意報・予報: 長期フィード内に電文がありません" +
          `（状態: no-bulletin-in-feed）。`,
      );
      console.log(coverageLine);
      if (unresolvedLine) console.log(unresolvedLine);
      console.log(
        "※ これは津波警報・注意報が発表されていないことの証明ではありません" +
          "（フィードの配信遅延・停止があり得ます）。公式情報をご確認ください。",
      );
      printFooter(res.source, quiet);
      return 0;
    }
    console.log(
      `${bulletin.title} (発表: ${bulletin.reportDateTime ?? "不明"}` +
        `${bulletin.validDateTime ? `、有効期限: ${bulletin.validDateTime}` : ""})`,
    );
    console.log(
      `状態（全体）: ${state}` +
        (countsText(res.data.gradeCounts)
          ? `（${countsText(res.data.gradeCounts)}）`
          : ""),
    );
    console.log(coverageLine);
    if (res.data.expired) {
      console.log(
        "⚠ この電文の有効期限（ValidDateTime）を過ぎています。" +
          "現在の状態として扱わず、公式情報をご確認ください。",
      );
    }
    if (res.data.stale) {
      console.log(
        "⚠ この電文の発表時刻は24時間以上前です（鮮度注意）。配信の" +
          "遅延・停止の可能性があるため、現在の状態とは限らないもの" +
          "として公式情報をご確認ください。",
      );
    }
    if (res.data.hasUnknownGrade) {
      console.log(
        "⚠ 区分不明の津波予報区があります。不明な予報区については" +
          "津波なし・安全・解除とは言えません。公式情報をご確認ください。",
      );
    }
    if (state === "cancelled") {
      console.log(
        "※ 最新の電文は取消（InfoType=取消）です。直前の津波情報は取り消されて" +
          "おり、解除（警報・注意報の終了）とは異なります。現在の状態はこの" +
          "電文からは分かりません。公式情報をご確認ください。",
      );
      if (unresolvedLine) console.log(unresolvedLine);
      printFooter(res.source, quiet);
      return 0;
    }
    if (res.data.areaFilter && !res.data.areaFilter.unresolved) {
      console.log(
        `対象津波予報区: ${res.data.areaFilter.matchedAreas
          .map((a) => (a.code ? `${a.name}（コード ${a.code}）` : a.name))
          .join("・")}` +
          `（絞り込み後の状態: ${res.data.filteredState ?? "不明"}。` +
          "全体の状態は上記のとおりです）",
      );
    }
    // Severity order for truncation: unknown above advisory/forecast/
    // cleared so --limit never drops an unknown-grade area first.
    const gradeOrder: TsunamiGrade[] = [
      "major-warning",
      "warning",
      "unknown",
      "advisory",
      "forecast",
      "cleared",
      "none",
    ];
    const items = [...bulletin.items].sort(
      (a, b) =>
        gradeOrder.indexOf(a.grade) - gradeOrder.indexOf(b.grade) ||
        a.areaName.localeCompare(b.areaName),
    );
    const limit = limitOpt.value ?? 100;
    for (const item of items.slice(0, limit)) {
      const height = " " + tsunamiHeightLabel(item.maxHeight);
      const first = item.firstHeight
        ? item.firstHeight.condition
          ? ` 到達予想: ${item.firstHeight.condition}` +
            (item.firstHeight.arrivalTime
              ? `（${item.firstHeight.arrivalTime}）`
              : "")
          : item.firstHeight.arrivalTime
            ? ` 到達予想: ${item.firstHeight.arrivalTime}（予報区内で最も早い第一波。場所により遅れる場合があります）`
            : ""
        : "";
      const unknownNote =
        item.grade === "unknown" ? "（区分不明。不明は安全ではありません）" : "";
      console.log(
        `- ${item.areaName}: ${item.kindName}${unknownNote}${height}${first}`,
      );
    }
    if (items.length > limit) {
      const omitted = items.slice(limit);
      const omittedCounts: Partial<Record<TsunamiGrade, number>> = {};
      for (const i of omitted) {
        omittedCounts[i.grade] = (omittedCounts[i.grade] ?? 0) + 1;
      }
      console.log(
        `…ほか ${omitted.length}件を省略（省略区分: ${countsText(omittedCounts)}。` +
          "--limit で表示件数を変更）",
      );
    }
    console.log(
      "※ 電文に載っていない沿岸については不明であり、津波警報・注意報が" +
        "ないことを意味しません。",
    );
    printFooter(res.source, quiet);
    return 0;
  }


  if (cmd === "typhoon") {
    const limitOpt = numOpt(opts, "limit", { integer: true, min: 1 });
    if (!limitOpt.ok) {
      return usageError(limitOpt.error);
    }
    if (json && limitOpt.value !== undefined) {
      return usageError(
        "--json では --limit は使えません（表示の切り詰めではなくResult全体を出力します）",
      );
    }
    const res = await getTyphoons();
    if (json) return emitJsonResult(res);
    if (!res.ok) return failResult(res, false, quiet);
    const data = res.data;
    const coverageLine =
      `フィード確認: エントリ ${data.feedCoverage.entriesChecked}件、` +
      `期間 ${data.feedCoverage.oldestEntryUpdated ?? "不明"} 〜 ` +
      `${data.feedCoverage.newestEntryUpdated ?? "不明"}`;
    const coord = (c: { lat: number; lon: number }): string =>
      `${c.lat >= 0 ? "北緯" : "南緯"}${Math.abs(c.lat)}度` +
      `${c.lon >= 0 ? "東経" : "西経"}${Math.abs(c.lon)}度`;
    const movement = (p: {
      movementDirection?: string;
      movementDirectionCondition?: string;
      movementSpeedKmh?: number;
      movementSpeedCondition?: string;
    }): string => {
      const dir = p.movementDirection
        ? `${p.movementDirection}へ`
        : p.movementDirectionCondition
          ? `方向${p.movementDirectionCondition}`
          : "";
      const speed =
        p.movementSpeedKmh !== undefined
          ? `${p.movementSpeedKmh}km/h`
          : (p.movementSpeedCondition ?? "");
      const text = [dir, speed].filter(Boolean).join(" ");
      return text ? `移動 ${text}` : "移動 不明";
    };
    const wind = (p: {
      centralPressureHpa?: number;
      maxWindSpeedMs?: number;
      maxWindSpeedCondition?: string;
      maxGustSpeedMs?: number;
    }): string =>
      [
        p.centralPressureHpa !== undefined
          ? `中心気圧 ${p.centralPressureHpa}hPa`
          : "中心気圧 不明",
        p.maxWindSpeedMs !== undefined
          ? `最大風速 ${p.maxWindSpeedMs}m/s` +
            (p.maxWindSpeedCondition ? `（${p.maxWindSpeedCondition}）` : "")
          : "最大風速 不明",
        p.maxGustSpeedMs !== undefined
          ? `最大瞬間風速 ${p.maxGustSpeedMs}m/s`
          : "最大瞬間風速 不明",
      ].join(" ");
    const areaText = (area: TyphoonWindArea): string =>
      `${area.type}: ` +
      (area.axes.length > 0
        ? area.axes
            .map((axis) => {
              const where = axis.direction
                ? `${axis.direction}側`
                : (axis.condition ?? "方向不明");
              const radius =
                axis.radiusKm !== undefined
                  ? `${axis.radiusKm}km`
                  : (axis.radiusCondition ?? "半径不明");
              return `${where} ${radius}`;
            })
            .join("、")
        : "電文に軸の記載なし（不明）");
    const analysisLine = (
      label: string,
      p: TyphoonAnalysisPoint,
    ): string =>
      `  ${label} ${p.validTime}: ` +
      [
        [p.cycloneClass, p.sizeClass, p.intensityClass]
          .filter(Boolean)
          .join(" ") || "階級不明",
        p.center
          ? `中心 ${coord(p.center)}` +
            (p.centerCondition ? `（${p.centerCondition}）` : "")
          : "中心位置 不明",
        p.location ?? "存在域 不明",
        movement(p),
        wind(p),
      ].join(" ");
    console.log(
      `台風解析・予報情報（VPTW60〜65）: 状態 ${data.state}` +
        `（電文 ${data.typhoons.length}件: 消滅等フラグなし ${data.activeCount}件、` +
        `消滅等 ${data.endedCount}件、取消 ${data.cancelledCount}件）`,
    );
    console.log(coverageLine);
    if (data.skippedNonOperational > 0) {
      console.log(
        `※ 訓練・試験電文 ${data.skippedNonOperational}件は除きました。`,
      );
    }
    if (data.feedCoverage.uncheckedSlots.length > 0) {
      console.log("⚠ 一部未確認（取得上限または電文の順序不明）: " + data.feedCoverage.uncheckedSlots.join("、") +
        "。表示件数は確認できた電文のみで、未確認の台風がないことは示しません。");
    }
    if (data.staleBulletins.length > 0) {
      console.log("最新状況は未確認（鮮度注意。発表から6時間超）:");
      for (const b of data.staleBulletins) {
        const identifier = b.number ? `台風第${b.number}号` : b.eventId ?? "番号不明";
        console.log(
          `- ${identifier} 最終発表: ${b.reportDateTime ?? "不明"}` +
            (b.ended ? "（最終電文では消滅等）" : ""),
        );
      }
    }
    if (data.stale) {
      console.log(
        "⚠ 最新の電文でも発表から6時間以上過ぎています（鮮度注意）。" +
          "配信の遅延・停止の可能性があるため、現在の状態とは限らないもの" +
          "として公式情報をご確認ください。",
      );
    }
    if (data.state === "no-bulletin-in-feed") {
      console.log(
        "長期フィード内に台風解析・予報情報（VPTW60〜65）の電文がありません。",
      );
      console.log(
        "※ これは台風が存在しない・接近していないことの証明ではありません" +
          "（フィードの確認範囲は有限で、配信遅延・停止があり得ます）。" +
          "公式情報をご確認ください。",
      );
      printFooter(res.source, quiet);
      return 0;
    }
    if (data.state === "cancelled") {
      console.log(
        "※ 最新の電文は取消（InfoType=取消）です。直前の台風情報は取り消されて" +
          "おり、台風の消滅や接近なしの証明ではありません。現在の状態はこの" +
          "電文からは分かりません。公式情報をご確認ください。",
      );
      printFooter(res.source, quiet);
      return 0;
    }
    const limit = limitOpt.value ?? data.typhoons.length;
    for (const b of data.typhoons.slice(0, limit)) {
      const title = [
        b.number ? `台風第${b.number}号` : "熱帯低気圧等（台風番号なし）",
        b.name
          ? b.name + (b.nameKana ? `（${b.nameKana}）` : "")
          : b.nameKana
            ? `（${b.nameKana}）`
            : undefined,
        b.eventId ? `[${b.eventId}]` : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      console.log(
        `- ${title} 発表: ${b.reportDateTime ?? "不明"}` +
          (b.serial ? ` 情報番号: ${b.serial}` : "") +
          (b.infoType !== "発表" ? ` （${b.infoType}）` : ""),
      );
      if (b.remark) console.log(`  付加事項: ${b.remark}`);
      if (b.ended) {
        console.log(
          "  ※ 消滅等（ended）として発表された最終電文です。現在の台風として" +
            "扱わず、残存する風雨等の危険がないことも意味しません。",
        );
      }
      if (b.analysis) {
        console.log(analysisLine("実況", b.analysis));
        if (b.analysis.windAreas.length > 0) {
          for (const area of b.analysis.windAreas) {
            console.log(`  ${areaText(area)}`);
          }
        } else {
          console.log(
            "  暴風域・強風域: 電文に記載なし" +
              "（暴風・強風の危険がないことを意味しません）",
          );
        }
      } else {
        console.log("  実況: 電文に記載なし（不明）");
      }
      if (b.estimated1h) {
        console.log(analysisLine("推定1時間後", b.estimated1h));
      }
      if (b.forecasts.length === 0) {
        console.log(
          "  予報: 電文に記載なし（今後の進路・接近の有無は不明です）",
        );
      }
      for (const f of b.forecasts) {
        console.log(
          `  予報${f.forecastHours}時間後 ${f.validTime}: ` +
            [
              [f.cycloneClass, f.intensityClass].filter(Boolean).join(" ") ||
                "階級不明",
              f.center
                ? `予報円中心 ${coord(f.center)}`
                : "予報円中心 不明",
              f.forecastCircleRadiusKm !== undefined
                ? `予報円半径 ${f.forecastCircleRadiusKm}km`
                : "予報円半径 不明",
              "（予報円は中心が入る確率70%の円で、台風の大きさではありません）",
              f.location ?? "存在域 不明",
              movement(f),
              wind(f),
            ].join(" "),
        );
        console.log(
          f.stormWarningArea
            ? `    ${areaText(f.stormWarningArea)}`
            : "    暴風警戒域: 電文に記載なし" +
                "（暴風の危険がないことを意味しません）",
        );
      }
    }
    if (data.typhoons.length > limit) {
      console.log(
        `…ほか ${data.typhoons.length - limit}件の電文を省略` +
          "（--limit で表示件数を変更。省略した電文の内容は未表示です）",
      );
    }
    if (data.cancelledCount > 0) {
      console.log(
        `※ 取消された電文が ${data.cancelledCount}件あります。取消は台風の` +
          "消滅や接近なしの証明ではありません。公式情報をご確認ください。",
      );
    }
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "quakes") {
    const minScale = minScaleOpt(opts);
    if (!minScale.ok) {
      return usageError(minScale.error);
    }
    const limit = numOpt(opts, "limit", { integer: true, min: 1 });
    if (!limit.ok) {
      return usageError(limit.error);
    }
    const res = await getQuakes({
      minScale: minScale.value,
      limit: limit.value ?? 10,
    });
    if (!res.ok) return failResult(res, json, quiet);
    const displayQuakes = res.data.map(quakeForDisplay);
    const freshness = quakesFreshness(displayQuakes, res.source.retrievedAt);
    if (json) {
      printJson({ ...res, data: displayQuakes, quakesFreshness: freshness });
      return 0;
    }
    console.log(`最近の地震情報: ${displayQuakes.length}報`);
    if (freshness.stale) {
      console.log(
        "⚠ この一覧で最も新しい地震も発生から24時間を超えています（鮮度注意）。" +
          "報告の発表・訂正時刻、最近地震がないことや現在の状況を示すものではありません。",
      );
    } else if (displayQuakes.length === 0) {
      console.log("※取得・絞り込み範囲では0件です。最新状況は未確認です。");
    } else if (freshness.freshness === "unknown") {
      console.log(
        "※地震報告の時刻から鮮度を判定できません。" +
          "最新状況は未確認として扱ってください。",
      );
    }
    const issueLabels: Record<string, string> = {
      ScalePrompt: "震度速報",
      Destination: "震源に関する情報",
      ScaleAndDestination: "震度・震源に関する情報",
      DetailScale: "各地の震度に関する情報",
      Foreign: "遠地地震に関する情報",
      Other: "その他の情報",
    };
    // The tsunami assessment is always shown, including unknown:
    // omitting it would let a tsunami warning hide behind a quiet
    // shaking report, and "no mention" must not read as "no tsunami".
    for (const q of displayQuakes) {
      const displayName = q.hypocenterName ?? "";
      const issueLabel = q.issueType ? issueLabels[q.issueType] : undefined;
      const tsunamiLabel =
        q.tsunami === "Warning" ? "津波予報あり（種類・対象沿岸不明）" :
        q.tsunami === "Watch" ? "津波注意報" :
        q.tsunami === "Checking" ? "確認中（津波なしではありません）" :
        q.tsunami === "NonEffective" ? "若干の海面変動の見込み" :
        q.tsunami === "None" ? "津波の心配なしとされた報告" :
        "不明（津波なしではありません）";
      // The overseas assessment is shown on the same terms: a
      // domestic "no concern" must not read as a global all-clear
      // for a Foreign report, and unknown stays unknown.
      const foreignLabel =
        q.foreignTsunami === "WarningPacificWide" ? "太平洋の広域で津波の可能性" :
        q.foreignTsunami === "WarningPacific" ? "太平洋で津波の可能性" :
        q.foreignTsunami === "WarningIndianWide" ? "インド洋の広域で津波の可能性" :
        q.foreignTsunami === "WarningIndian" ? "インド洋で津波の可能性" :
        q.foreignTsunami === "WarningNearby" ? "震源近傍で津波の可能性" :
        q.foreignTsunami === "NonEffectiveNearby" ? "震源近傍で小さな津波の可能性（被害の心配なしとされた報告）" :
        q.foreignTsunami === "Potential" ? "この規模では一般に津波の可能性" :
        q.foreignTsunami === "Checking" ? "確認中（津波なしではありません）" :
        q.foreignTsunami === "None" ? "津波の心配なしとされた報告" :
        "不明（津波なしではありません）";
      console.log(
        `- ${q.time} ${q.maxScaleLabel} ${displayName}` +
          (q.magnitude !== undefined ? ` M${q.magnitude}` : "") +
          (q.depthKm === 0 ? " 深さ: ごく浅い" :
            q.depthKm !== undefined ? ` 深さ${q.depthKm}km` : "") +
          (issueLabel ? `（${issueLabel}）` : "") +
          ` / 報告時点の国内津波区分: ${tsunamiLabel}` +
          ` / 報告時点の海外津波区分: ${foreignLabel}`,
      );
    }
    console.log("現在の国内津波情報は「tsunami」コマンドまたは気象庁で確認してください。");
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "tornado") {
    const res = await getTornadoBulletins();
    if (json) return emitJsonResult(res);
    if (!res.ok) return failResult(res, false, quiet);
    const d = res.data;
    console.log(`竜巻関連の確認: ${d.fetched}/${d.matchingEntries}件、未取得 ${d.uncheckedEntries}件、訓練・試験除外 ${d.skippedNonOperational}件`);
    if (!d.bulletins.length) console.log("確認範囲に表示できる通常電文なし（最新状況は未確認）");
    for (const b of d.bulletins) {
      console.log(`${b.title} | ${b.kind === "correction" ? "訂正" : "発表"} | ${b.disposition === "expired" ? "期限経過" : "記載の期限内"}`);
      console.log(`発表 ${b.issuedAt} / 電文記載の期限 ${b.validUntil}`);
      console.log(`発表区域（電文の発表細分。発生地点ではない）: ${b.issuanceAreas.map((a) => a.name).join("、")}`);
      console.log(`電文: ${b.source.url} / 取得 ${b.source.retrievedAt}`);
    }
    console.log(d.interpretation);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "short-heavy-rain") {
    const res = await getShortHeavyRainBulletins();
    if (json) return emitJsonResult(res);
    if (!res.ok) return failResult(res, false, quiet);
    const d = res.data;
    console.log(`記録的短時間大雨の確認: 新形式 ${d.fetched}/${d.matchingEntries}件（未取得 ${d.uncheckedEntries}件）、旧形式 ${d.legacyFetched}/${d.legacyMatchingEntries}件（未取得 ${d.uncheckedLegacyEntries}件）`);
    if (!d.bulletins.length && !d.legacyBulletins.length) console.log("確認範囲に表示できる該当電文なし（最新状況は未確認）");
    for (const b of d.bulletins) {
      console.log(`${b.title} | ${b.kind === "cancellation" ? "取消" : b.kind === "correction" ? "訂正" : "発表"} | 発表時刻 ${b.issuedAt}`);
      if ("issuanceAreas" in b) {
        console.log(`発表区域（観測地点ではない）: ${b.issuanceAreas.map((a) => a.name).join("、")}`);
        for (const obs of b.observations) {
          const area = obs.kind === "analyzed" && obs.location.vicinity ? `${obs.location.name}付近` : obs.location.name;
          const method = obs.kind === "measured" ? "観測" : "解析";
          const amount = obs.qualifier === "about" ? `約${obs.millimeters} mm` : obs.qualifier === "at-least" ? `${obs.millimeters} mm以上` : `${obs.millimeters} mm`;
          console.log(`前1時間雨量（${method}）: ${area} ${amount} / 終了 ${obs.endedAt}`);
        }
      }
      console.log(`電文: ${b.source.url} / 取得 ${b.source.retrievedAt}`);
    }
    if (d.crossGenerationIdentity.state === "unresolved") console.log("新旧の同一事象は未確認（個別の電文を表示）");
    for (const b of d.legacyBulletins) {
      console.log(`旧形式（VPOA50）: ${b.title} | ${b.kind === "cancellation" ? "取消" : b.kind === "correction" ? "訂正" : "発表"} | 発表時刻 ${b.issuedAt}`);
      if ("officialHeadline" in b) console.log(`気象庁の原文: ${b.officialHeadline}`);
      console.log(`電文: ${b.source.url} / 取得 ${b.source.retrievedAt}`);
    }
    console.log(d.interpretation);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "volcano") {
    const res = await getVolcanoObservations();
    if (json) return emitJsonResult(res);
    if (!res.ok) return failResult(res, false, quiet);
    const d = res.data;
    console.log(`噴火警報・予報の配信履歴: ${d.documentsFetched}/${d.matchingDocuments}件、未取得 ${d.matchingDocuments - d.documentsFetched}件、訓練・試験除外 ${d.nonOperationalSkipped}件`);
    if (!d.bulletins.length) console.log("確認範囲に表示できる通常電文なし（現在の警報は未確認）");
    for (const { bulletin: b, source } of d.bulletins) {
      console.log(`${b.title} | ${b.status === "withdrawn" ? "電文取消" : b.status === "corrected" ? "訂正" : "発表"} | 送信時刻 ${b.issuedAt}`);
      if (b.status !== "withdrawn") {
        console.log(`発表時刻 ${b.reportDateTime} / 発表官署 ${b.editorialOffice}`);
        console.log(`対象火山: ${b.volcano.area.name}（${b.volcano.kind.name}）`);
        for (const m of b.municipalities) console.log(`対象市町村等: ${m.area.name}（${m.kind.name}）`);
      }
      console.log(`電文: ${source.url} / 取得 ${source.retrievedAt}`);
    }
    console.log(d.interpretation);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "river-flood") {
    const river = opts.get("river");
    const areaCode = opts.get("area-code");
    if (river !== undefined && river.trim() === "") {
      return usageError("--river には河川名または予報区域名が必要です");
    }
    if (areaCode !== undefined && !/^\d{12}$/.test(areaCode)) {
      return usageError("--area-code には12桁の予報区域コードが必要です");
    }
    const res = await getRiverFloodForecasts({
      ...(river !== undefined ? { river: river.trim() } : {}),
      ...(areaCode !== undefined ? { areaCode } : {}),
    });
    if (!res.ok && res.error.kind === "invalid-input") {
      return usageError(res.error.message);
    }
    if (json) return emitJsonResult(res);
    if (!res.ok) return failResult(res, false, quiet);
    const d = res.data;
    console.log(
      `指定河川洪水予報の確認: ${d.fetched}/${d.matchingEntries}件、未取得 ${d.uncheckedEntries}件、訓練・試験除外 ${d.skippedNonOperational}件`,
    );
    if (d.incomplete) {
      console.log("取得上限のため未確認の電文があります（確認は不完全です）");
    }
    if (d.filter) {
      console.log(
        `絞り込み: ${[
          d.filter.river ? `河川・予報区域名「${d.filter.river}」` : "",
          d.filter.areaCode ? `予報区域コード ${d.filter.areaCode}` : "",
        ].filter(Boolean).join(" / ")}`,
      );
    }
    if (!d.currentStates.length) {
      console.log(
        "確認範囲に表示できる通常電文なし（氾濫警報なし・安全とは言えません。最新状況は未確認）",
      );
    }
    for (const { forecastArea, latest: b, stale } of d.currentStates) {
      console.log(
        `${forecastArea.name}（予報区域コード ${forecastArea.code}）: ${b.kindName}（レベル${b.level}）| ${b.infoType === "correction" ? "訂正" : "発表"} | 発表時刻 ${b.issuedAt}${stale ? "（24時間以上前の電文。現在の状態とは限りません）" : ""}`,
      );
      if (b.headlineText) console.log(`見出し: ${b.headlineText}`);
      console.log(`対象河川: ${b.rivers.map((r) => r.name).join("、")}`);
      console.log(
        `関係府県等: ${b.prefectures.map((p) => p.name).join("、")} / 発表官署 ${b.editorialOffice}`,
      );
      console.log(`電文: ${b.source.url} / 取得 ${b.source.retrievedAt}`);
    }
    for (const b of d.cancelledAreas) {
      console.log(
        "kindDetailsAbsent" in b
          ? `電文取消: ${b.title}（予報区域コード ${b.forecastArea.code}、区域名・レベルは電文に記載なし）| 発表時刻 ${b.issuedAt}（電文の取消であり、予報の解除や安全を意味しません）`
          : `電文取消: ${b.forecastArea.name}（予報区域コード ${b.forecastArea.code}）| 発表時刻 ${b.issuedAt}（電文の取消であり、予報の解除や安全を意味しません）`,
      );
      console.log(`電文: ${b.source.url} / 取得 ${b.source.retrievedAt}`);
    }
    console.log(d.coverage);
    console.log(d.interpretation);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "wbgt") {
    const stationCode = opts.get("station");
    const yearMonth = opts.get("month");
    if (!stationCode || !yearMonth || !/^[0-9]{5}$/.test(stationCode) ||
        !/^[1-9][0-9]{3}(?:0[1-9]|1[0-2])$/.test(yearMonth)) {
      return usageError("WBGTの実況値照会には --station（5桁）と --month（YYYYMM）が必要です。");
    }
    const result = await fetchWbgtObservationMonth({ stationCode, yearMonth });
    if (!result.ok && result.error.kind === "invalid-input") return usageError(result.error.message);
    if (json) return emitJsonResult(result);
    if (!result.ok) return failResult(result, false, quiet);
    const d = result.data;
    console.log(`暑さ指数の実況値: 地点 ${d.stationCode} / ${d.yearMonth}（日本時間）`);
    const asJst = (iso: string) => new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 19) + "+09:00";
    const slot = d.latestExpectedHour;
    if (slot.status === "no-due-slot") console.log("確認対象の時刻がありません。");
    else if (slot.status === "absent-row") console.log(`${asJst(slot.observationTime)}: データ行なし`);
    else if (slot.status === "empty") console.log(`${asJst(slot.observationTime)}: 欠測（値なし）`);
    else console.log(`${asJst(slot.observationTime)}: WBGT ${slot.wbgt}`);
    if (d.latestReading) console.log(`直近の値: ${asJst(d.latestReading.observationTime)} WBGT ${d.latestReading.wbgt}${d.latestReading.freshness === "stale" ? "（過去の値）" : ""}`);
    console.log(d.caveat);
    printFooter(result.source, quiet);
    return 0;
  }

  if (cmd === "heat-alert-archive") {
    const date = opts.get("date");
    const hour = opts.get("hour");
    if (!date || !/^\d{4}\/\d{2}\/\d{2}$/u.test(date) ||
        (hour !== "05" && hour !== "10" && hour !== "14" && hour !== "17")) {
      return usageError("過去の発表日（YYYY/MM/DD）と配信時刻（05、10、14、17）を指定してください。");
    }
    const result = await fetchHeatAlertArchive({date,hour});
    if (!result.ok && result.error.kind === "invalid-input") return usageError(result.error.message);
    if (json) return emitJsonResult(result);
    if (!result.ok) return failResult(result,false,quiet);
    const data = result.data;
    console.log(`熱中症アラートの過去配信: ${data.reportAt} / 対象日 ${data.targetDates.join("・")}`);
    for (const [index,key] of (["dayOne","dayTwo"] as const).entries()) {
      const ordinary=data.rows.filter(x=>x[key]==="heat-alert-announced").length;
      const special=data.rows.filter(x=>x[key]==="special-alert-announced").length;
      const assessing=data.rows.filter(x=>x[key]==="special-alert-assessment").length;
      const notAnnounced = data.rows.filter(x => x[key] === "no-announcement-in-snapshot").length;
      const offHours = data.rows.filter(x => x[key] === "outside-announcement-hours").length;
      console.log(`${data.targetDates[index]}: 発表 ${ordinary}行、特別警戒の発表 ${special}行、特別警戒の評価中 ${assessing}行、非発表 ${notAnnounced}行、発表時間外 ${offHours}行（配信ファイル ${data.rows.length}行）`);
    }
    console.log(data.disclaimer);
    printFooter(result.source,quiet);
    return 0;
  }

  if (cmd === "hazard") {
    const zoom = numOpt(opts, "zoom", { integer: true, min: 2, max: 17 });
    if (!zoom.ok) {
      return usageError(zoom.error);
    }
    let layers: HazardLayerId[] | undefined;
    if (opts.has("layers")) {
      const known = HAZARD_LAYERS.map((l) => l.id) as readonly string[];
      const requested = (opts.get("layers") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const unknown = requested.filter((s) => !known.includes(s));
      if (requested.length === 0 || unknown.length > 0) {
        return usageError(
          `不明なハザードレイヤー: ${unknown.join(", ") || "(空)"} (${known.join(" | ")})`,
        );
      }
      layers = [...new Set(requested)] as HazardLayerId[];
    }
    const includeLandslide = opts.has("include-landslide");
    if (
      layers?.some((id) => id.startsWith("landslide-")) &&
      !includeLandslide
    ) {
      return usageError(
        "土砂災害レイヤーの判定には --include-landslide が必要です。" +
          "国土数値情報の規約と各都道府県の条件（神奈川・京都・和歌山・広島・長崎・鳥取は条件付公開）を確認してください。" +
          "未判定は不明であり、安全を意味しません。",
      );
    }
    const coords = await resolveCoords(opts, json, quiet);
    if ("error" in coords) {
      return coordsError(coords);
    }
    const { lat, lon } = coords;
    const res = await getHazardAt({
      lat,
      lon,
      layers,
      zoom: zoom.value,
      includeLandslide,
    });
    if (json) return emitJsonResult(res, coords);
    if (!res.ok) return failResult(res, false, quiet);
    console.log(`座標 (${lat}, ${lon}) のハザード判定（公表レイヤーの着色）:`);
    if (res.data.summary.unknownLayers.length > 0) {
      const names = res.data.layers
        .filter((l) => res.data.summary.unknownLayers.includes(l.layer))
        .map((l) => l.labelJa)
        .join("、");
      console.log(
        `注意: ${res.data.summary.judgedLayers.length === 0 ? "全レイヤー" : "一部レイヤー"}は判定できませんでした（不明であり、安全を意味しません）: ${names}`,
      );
    }
    for (const l of res.data.layers) {
      const rgba = l.rgba
        ? ` RGBA(${l.rgba.r},${l.rgba.g},${l.rgba.b},${l.rgba.a})`
        : "";
      const error = l.error ? ` (${l.error})` : "";
      const depth = l.depthBand
        ? ` 想定浸水深の目安: ${l.depthBand.labelJa}`
        : "";
      const zone = l.zone ? ` 区域区分: ${l.zone.labelJa}` : "";
      const freshness = l.tileFetchedAt
        ? ` [タイル取得: ${l.tileFetchedAt}${l.tileFromCache ? "（キャッシュ）" : ""}]`
        : "";
      console.log(
        `- ${l.labelJa}: ${HAZARD_STATUS_LABELS[l.status]}${depth}${zone}${rgba}${error}${freshness}`,
      );
    }
    console.log(res.data.disclaimer);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "elevation") {
    const coords = await resolveCoords(opts, json, quiet);
    if ("error" in coords) {
      return coordsError(coords);
    }
    const { lat, lon } = coords;
    const res = await getElevation({ lat, lon });
    if (json) return emitJsonResult(res, coords);
    if (!res.ok && res.error.kind === "not-found") {
        // Explicit no-data (e.g. at sea): unknown, never 0m.
        console.error(
          "指定地点の標高データがありません（海上または提供範囲外）。" +
            `標高は不明であり、0mではありません。`,
        );
      for (const line of errorFooterLines(res, quiet)) console.error(line);
      return 1;
    }
    if (!res.ok) return failResult(res, false, quiet);
    console.log(
      `座標 (${lat}, ${lon}) の標高: ${res.data.elevationMeters}m（海抜）`,
    );
    console.log(`データ源（hsrc）: ${res.data.hsrc}`);
    console.log(
      "※ 標高は地盤面の値で、建物の高さや浸水時の安全を保証するものではありません。" +
        "津波・洪水時は自治体のハザードマップと避難情報を確認してください。",
    );
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "seismic") {
    let probabilityCase: JshisCase | undefined;
    if (opts.has("case")) {
      const v = opts.get("case");
      if (v !== "AVR" && v !== "MAX") {
        return usageError(
          `不明な確率ケース: ${v} (AVR=平均ケース | MAX=最大ケース)`,
        );
      }
      probabilityCase = v;
    }
    const coords = await resolveCoords(opts, json, quiet);
    if ("error" in coords) {
      return coordsError(coords);
    }
    const { lat, lon } = coords;
    const res = await getSeismicHazard({ lat, lon }, { case: probabilityCase });
    if (json) return emitJsonResult(res, coords);
    if (!res.ok && res.error.kind === "not-found") {
        // Explicit no-data: unknown, never 0%.
        console.error(
          "指定地点の地震ハザードデータがありません（提供範囲外など）。" +
            `確率は不明であり、0%ではありません。`,
        );
      for (const line of errorFooterLines(res, quiet)) console.error(line);
      return 1;
    }
    if (!res.ok) return failResult(res, false, quiet);
    const d = res.data;
    console.log(
      `座標 (${lat}, ${lon}) の地震ハザード確率（今後30年間、250mメッシュ ${d.meshcode} の代表値）:`,
    );
    console.log(
      `地図版: ${d.version} / 確率ケース: ${d.case}（${JSHIS_CASE_LABELS_JA[d.case]}）` +
        ` / 対象地震: ${d.eqcode}${d.eqcodeLabelJa ? `（${d.eqcodeLabelJa}）` : ""}`,
    );
    for (const p of d.probabilities) {
      const percent = (p.fraction * 100)
        .toFixed(4)
        .replace(/\.?0+$/, "");
      console.log(`- ${p.labelJa}となる確率: ${percent}%`);
    }
    console.log(`※ ${d.disclaimer}`);
    printFooter(res.source, quiet);
    return 0;
  }

  if (cmd === "watch") {
    // Push-relay watcher (@safety-kit-jp/watcher): poll warnings/quakes,
    // diff against the state file, relay new/cleared events to sinks.
    // Notification target URLs are credentials: CLI args / env only,
    // never logged, never written to the state file.
    const sinks: NotificationSink[] = [];
    const ntfyUrl = opts.get("ntfy") || process.env.SAFETY_KIT_JP_NTFY_URL;
    if (ntfyUrl) {
      const sink = createNtfySink(ntfyUrl);
      if (!sink.ok) {
        console.error(`エラー (${sink.error.kind}): ${sink.error.message}`);
        return 2;
      }
      sinks.push(sink.data);
    }
    const discordUrl =
      opts.get("discord") || process.env.SAFETY_KIT_JP_DISCORD_WEBHOOK_URL;
    if (discordUrl) {
      const sink = createDiscordSink(discordUrl);
      if (!sink.ok) {
        console.error(`エラー (${sink.error.kind}): ${sink.error.message}`);
        return 2;
      }
      sinks.push(sink.data);
    }
    const slackUrl =
      opts.get("slack") || process.env.SAFETY_KIT_JP_SLACK_WEBHOOK_URL;
    if (opts.has("slack") || slackUrl) {
      const sink = createSlackSink(slackUrl ?? "");
      if (!sink.ok) {
        console.error(`エラー (${sink.error.kind}): ${sink.error.message}`);
        return 2;
      }
      sinks.push(sink.data);
    }
    if (opts.has("macos")) sinks.push(createMacOsSink());
    if (opts.has("stdout") || sinks.length === 0) {
      sinks.unshift(createStdoutSink());
    }

    // --min-urgency <sink>=<tier>[,...]: per-sink minimum urgency.
    // Strict (fail-closed): unknown sink names, sinks that are not
    // enabled, duplicates, and unknown tiers are errors, never
    // silently ignored — a typo must not quietly disable filtering
    // (or, worse, look like it filtered when it did not).
    if (opts.has("min-urgency")) {
      const raw = opts.get("min-urgency") ?? "";
      const seen = new Set<string>();
      for (const part of raw.split(",")) {
        const eq = part.indexOf("=");
        const name = eq === -1 ? "" : part.slice(0, eq).trim();
        const tier = eq === -1 ? "" : part.slice(eq + 1).trim();
        if (!name || !isNotificationUrgency(tier)) {
          console.error(
            `不明な --min-urgency 指定: ${part}（<通知先>=<quiet|normal|critical> の形式で指定してください）`,
          );
          return 2;
        }
        if (seen.has(name)) {
          console.error(`--min-urgency で通知先が重複しています: ${name}`);
          return 2;
        }
        seen.add(name);
        const idx = sinks.findIndex((s) => s.name === name);
        if (idx === -1) {
          console.error(
            `--min-urgency の通知先が有効化されていません: ${name}（有効な通知先: ${sinks.map((s) => s.name).join(", ")}）`,
          );
          return 2;
        }
        const wrapped = withMinUrgency(
          sinks[idx],
          tier as NotificationUrgency,
        );
        if (!wrapped.ok) {
          console.error(`エラー (${wrapped.error.kind}): ${wrapped.error.message}`);
          return 2;
        }
        sinks[idx] = wrapped.data;
      }
    }

    if (opts.has("test-notification")) {
      // Sends for real, so it cannot combine with polling/dry-run
      // modes; reject instead of silently ignoring one of them.
      const conflicts = ["once", "dry-run", "notify-initial", "interval", "area", "municipality", "min-scale", "state"]
        .filter((flag) => opts.has(flag));
      if (multi.has("place")) conflicts.push("place");
      if (conflicts.length > 0) {
        console.error(
          `--test-notification は ${conflicts.map((c) => `--${c}`).join(" / ")} と併用できません`,
        );
        return 2;
      }
      const testLang = langOpt(opts);
      if (!testLang) {
        console.error(`不明な言語: ${opts.get("lang")} (ja | easy=やさしい日本語 | en)`);
        return 2;
      }
      const sent = await sendTestNotification(sinks, { locale: testLang });
      if (!sent.ok) return failResult(sent);
      for (const name of sent.data.sent) {
        console.log(`[watch] テスト通知を送信しました: ${name}`);
      }
      for (const name of sent.data.skipped) {
        // The test event is quiet, so a min-urgency filter declined
        // it: that destination was NOT verified.
        console.error(
          `[watch] テスト通知は最小緊急度フィルタで送信されませんでした: ${name}（テスト通知は quiet のため、この通知先の設定確認にはなりません）`,
        );
      }
      for (const failure of sent.data.failures) {
        console.error(`[watch] テスト通知に失敗しました: ${failure.sink} (${failure.error})`);
      }
      console.log(`※ ${GENERAL_DISCLAIMER}`);
      return sent.data.failures.length > 0 || sent.data.skipped.length > 0
        ? 1
        : 0;
    }

    const intervalOpt = numOpt(opts, "interval", {
      min: 0,
      exclusiveMin: true,
    });
    if (!intervalOpt.ok) {
      console.error(intervalOpt.error);
      return 2;
    }
    const interval = resolveIntervalSec(intervalOpt.value);
    if (!interval.ok) {
      console.error(`エラー (${interval.error.kind}): ${interval.error.message}`);
      return 2;
    }
    // Preserve reachable legacy thresholds, including intermediate
    // values (bare 5 = 震度5強), but reject thresholds no quake can reach
    // before any fetch or state access (B4).
    const minScaleParsed = watchMinScaleOpt(opts);
    if (!minScaleParsed.ok) {
      console.error(minScaleParsed.error);
      return 2;
    }
    const minScale = minScaleParsed.value;
    const lang = langOpt(opts);
    if (!lang) {
      console.error(`不明な言語: ${opts.get("lang")} (ja | easy=やさしい日本語 | en)`);
      return 2;
    }
    if (opts.has("area") && !(opts.get("area") ?? "").trim()) {
      console.error("--area には地域名または地域コードが必要です");
      return 2;
    }
    if (opts.has("municipality") && !(opts.get("municipality") ?? "").trim()) {
      console.error("--municipality には市町村名または市町村コードが必要です");
      return 2;
    }
    if (opts.has("area") && opts.has("municipality")) {
      console.error(
        "--area と --municipality は併用できません（予報区単位か市町村単位か一方を指定してください）",
      );
      return 2;
    }
    // --place (repeatable): parse each spec strictly; duplicate
    // names and --area combination are usage errors before any
    // fetch, never a silent notify-all/none.
    let places: RegisteredPlace[] | undefined;
    const placeSpecs = multi.get("place");
    if (placeSpecs !== undefined) {
      if (opts.has("area")) {
        console.error(
          "--place と --area は併用できません（登録地点ごとの予報区で判定します）",
        );
        return 2;
      }
      if (opts.has("municipality")) {
        console.error(
          "--place と --municipality は併用できません（登録地点ごとに市町村を指定してください）",
        );
        return 2;
      }
      places = [];
      const seenNames = new Set<string>();
      for (const spec of placeSpecs) {
        const parsedPlace = parseRegisteredPlace(spec);
        if (!parsedPlace.ok) {
          // Never echo the spec: it contains the place coordinates.
          console.error(
            `不明な --place 指定（${parsedPlace.error.message}）`,
          );
          return 2;
        }
        if (seenNames.has(parsedPlace.data.name)) {
          console.error(`--place で地点名が重複しています: ${parsedPlace.data.name}`);
          return 2;
        }
        seenNames.add(parsedPlace.data.name);
        places.push(parsedPlace.data);
      }
    }
    const statePath =
      opts.get("state") || join(homedir(), ".safety-kit-jp", "watch-state.json");
    const common = {
      sinks,
      lang,
      area: opts.get("area") || undefined,
      municipality: opts.get("municipality") || undefined,
      places,
      minScale,
      notifyInitial: opts.has("notify-initial"),
      dryRun: opts.has("dry-run"),
    };

    if (opts.has("once")) {
      const loaded = await loadStateFile(statePath);
      if (!loaded.ok) return failResult(loaded);
      const outcome = await pollOnce({ ...common, prev: loaded.data });
      if (outcome.status === "fetch-failed") {
        printWatchWarningsBulletin(outcome);
        if (!common.dryRun && outcome.nextState && outcome.nextState !== loaded.data) {
          const saved = await saveStateFile(statePath, outcome.nextState);
          if (!saved.ok) return failResult(saved);
        }
        return 1;
      }
      const typhoonSummary =
        outcome.typhoonCheck === "throttled"
          ? `前回確認から${TYPHOON_POLL_INTERVAL_SEC / 60}分未満のため未取得`
          : outcome.typhoonCheck === "failed"
            ? "不明（取得失敗）"
            : outcome.typhoonsEndOrderUnconfirmed
              ? `不明（消滅報の順序未確認・活動中の観測分 ${outcome.typhoonsActiveCount}件）`
              : outcome.typhoonsStaleOnly
              ? "古い電文のみ（現在の活動状況は不明）"
              : outcome.typhoonsState === "bulletins-in-feed"
                ? `電文あり（活動中${outcome.typhoonsActiveCount}件）`
                : outcome.typhoonsState === "cancelled"
                  ? "取消電文のみ（台風なしではありません）"
                  : outcome.typhoonsState === "unverified"
                    ? "電文競合で不明（台風なしではありません）"
                    : "フィード内に電文なし（台風なしではありません）";
      const typhoonCoverage = outcome.typhoonsUncheckedSlots?.length
        ? `（一部未確認: ${outcome.typhoonsUncheckedSlots.join("、")}。件数は取得分のみ）`
        : "";
      const warningsSummary = outcome.failedSources.includes("warnings")
        ? "不明（取得・照合できず）"
        : (outcome.warningsClearanceUnconfirmed
            ? `不明（解除未確認・観測分 ${outcome.warningsCount}件）`
            : `${outcome.warningsCount}件`) +
          (outcome.warningsUnconfirmedCount
            ? `（取得分のみ・前回の${outcome.warningsUnconfirmedCount}件は未確認）`
            : "");
      console.log(
        `[watch] 警報・注意報 ${warningsSummary} / 地震 ${outcome.quakesCount}件` +
          `${minScale !== undefined ? `（最小震度: ${watchMinScaleLabel(minScale)}）` : ""} / ` +
          `津波 ${outcome.tsunamiState ?? "不明（取得失敗）"} / ` +
          `台風 ${typhoonSummary}${typhoonCoverage} / ` +
          `通知イベント ${outcome.events.length}件` +
          `${outcome.skippedCount ? ` / 最小緊急度フィルタで${common.dryRun ? "送信されない見込み" : "送信されなかった通知"} ${outcome.skippedCount}件（${outcome.skippedNotifications.map((x) => x.sink).join(",")}）` : ""}` +
          `${outcome.pendingNotifications ? ` / 未達通知 ${outcome.pendingNotifications}件（次回再送）` : ""}` +
          `${outcome.baseline ? "（初回ベースライン）" : ""}` +
          `${outcome.configChanged ? "（設定変更のため再ベースライン）" : ""}` +
          `${outcome.quakeWindowGap ? "（地震情報の取りこぼしの可能性）" : ""}` +
          `${outcome.status === "partial" ? `（一部取得失敗: ${outcome.failedSources.join(",")}。成功した側だけ進め、失敗した側の状態は保持）` : ""}` +
          `${common.dryRun ? "（dry-run: 送信・状態更新なし）" : ""}`,
      );
      console.log(
        "記録的短時間大雨・噴火警報・予報は監視対象外（未取得・通知と再送なし）。" +
          "確認するには short-heavy-rain / volcano を個別に実行してください。",
      );
      console.log(`状態ファイル: ${statePath}`);
      if (outcome.sources?.warnings) {
        console.log(
          `出典: ${outcome.sources.warnings.name} ${outcome.sources.warnings.url}` +
            ` / 取得時刻: ${outcome.sources.warnings.retrievedAt}` +
            (outcome.sources.warnings.publishedAt
              ? ` / 電文の発表時刻: ${outcome.sources.warnings.publishedAt}`
              : ""),
        );
      }
      if (outcome.sources?.quakes) {
        console.log(
          `出典: ${outcome.sources.quakes.name} ${outcome.sources.quakes.url}` +
            ` / 取得時刻: ${outcome.sources.quakes.retrievedAt}`,
        );
      }
      if (outcome.sources?.tsunami) {
        console.log(
          `出典: ${outcome.sources.tsunami.name} ${outcome.sources.tsunami.url}` +
            ` / 取得時刻: ${outcome.sources.tsunami.retrievedAt}`,
        );
      }
      if (outcome.sources?.typhoons) {
        console.log(
          `出典: ${outcome.sources.typhoons.name} ${outcome.sources.typhoons.url}` +
            ` / 取得時刻: ${outcome.sources.typhoons.retrievedAt}`,
        );
      }
      printWatchWarningsBulletin(outcome);
      console.log(`※ ${GENERAL_DISCLAIMER}`);
      if (!common.dryRun && outcome.nextState) {
        const saved = await saveStateFile(statePath, outcome.nextState);
        if (!saved.ok) return failResult(saved);
      }
      // Undelivered (queued-for-retry) notifications and a possible
      // quake-window gap also fail the run so cron monitoring
      // notices; dry-run sends nothing and stays 0.
      return outcome.status === "partial" ||
        (!common.dryRun &&
          (outcome.sinkFailures.length > 0 ||
            outcome.pendingNotifications > 0 ||
            outcome.quakeWindowGap))
        ? 1
        : 0;
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    console.log(
      `[watch] ポーリング開始: ${interval.data}秒間隔` +
        `${common.area ? ` / 地域: ${common.area}` : ""}` +
        `${common.municipality ? ` / 市町村: ${common.municipality}` : ""}` +
        `${places ? ` / 登録地点: ${places.map((place) => place.name).join("、")}` : ""}` +
        `${minScale !== undefined ? ` / 地震の最小震度: ${watchMinScaleLabel(minScale)}` : ""}` +
        ` / 通知先: ${sinks.map((s) => s.name).join(", ")}` +
        `${common.dryRun ? "（dry-run）" : ""}（Ctrl+Cで停止）`,
    );
    console.log(`状態ファイル: ${statePath}`);
    console.log(`※ ${GENERAL_DISCLAIMER}`);
    const res = await watchLoop({
      ...common,
      statePath,
      intervalSec: interval.data,
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(formatResultError(res));
      return res.error.kind === "invalid-input" ? 2 : 1;
    }
    console.log(`[watch] 停止しました（${res.data.cycles}サイクル）`);
    return 0;
  }

  if (cmd === "update-data") {
    const require = createRequire(import.meta.url);
    const dataPkgJson = require.resolve("@safety-kit-jp/data/package.json");
    const script = join(dirname(dataPkgJson), "scripts", "update-data.mjs");
    const r = spawnSync(process.execPath, [script], { stdio: "inherit" });
    return r.status ?? 1;
  }

  if (cmd !== undefined) {
    // Unknown subcommand: human callers get the full usage text,
    // but a --json caller gets the same structured error as every
    // other usage error instead of text it cannot parse.
    if (jsonRequested) return usageError(`不明なサブコマンド: ${cmd || "（空文字）"}`);
    usage();
    return 2;
  }
  usage();
  return 0;
}

