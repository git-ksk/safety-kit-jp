import { cancelResponseBody, DEFAULT_FETCH_TIMEOUT_MS, err, isOptionsObject, isTimeoutError, ok, readFetchResponseMetadata, readResponseBytes,
  USER_AGENT, type FetchFn, type Result } from "./types.js";

// MOE electronic service manual, §4 (2-A): https://www.wbgt.env.go.jp/man15NH/R08_wbgt_data_service_manual.pdf
// Internal only: no station discovery, forecasting, alerts, automatic polling or risk inference.
const MANUAL = "https://www.wbgt.env.go.jp/man15NH/R08_wbgt_data_service_manual.pdf";
const SOURCE = "環境省熱中症予防情報サイト";
const HOUR_MS = 3_600_000;
const JST_OFFSET_MS = 9 * HOUR_MS;
const MAX_CSV_BYTES = 40_000;
const MAX_MONTH_ROWS = 31 * 24;
const OBSERVATION_DELAY_MS = 45 * 60_000; // Provider targets :25 and :45; not a publication guarantee.
const MAX_READING_AGE_MS = 2 * HOUR_MS; // Local freshness policy, not a MOE alert rule.

export type WbgtObservationSlot =
  | { status: "reported"; observationTime: string; wbgt: number }
  | { status: "empty"; observationTime: string };

export interface WbgtObservationMonth {
  stationCode: string;
  yearMonth: string;
  /** The upstream does not say whether each value is measured or estimated. */
  dataKind: "station-observation-series";
  timeZone: "Asia/Tokyo";
  rows: WbgtObservationSlot[];
  latestExpectedHour:
    | { status: "no-due-slot" }
    | { status: "absent-row"; observationTime: string }
    | WbgtObservationSlot;
  latestReading: { observationTime: string; wbgt: number; freshness: "fresh" | "stale" } | null;
  caveat: string;
}

export interface ParseWbgtObservationOptions {
  stationCode: string;
  /** YYYYMM, for a single station-month file. */
  yearMonth: string;
  /** Epoch time at which the input was received. */
  receivedAtMs: number;
}

function validStationMonth(stationCode: unknown, yearMonth: unknown): boolean {
  return typeof stationCode === "string" && /^[0-9]{5}$/.test(stationCode) &&
    typeof yearMonth === "string" && /^[1-9][0-9]{3}(?:0[1-9]|1[0-2])$/.test(yearMonth);
}

export interface FetchWbgtObservationOptions {
  stationCode: string;
  yearMonth: string;
  fetchFn?: FetchFn;
  /** Positive whole milliseconds, no greater than the default. */
  timeoutMs?: number;
}

/** One explicitly requested official 2-A file. No retries, polling, redirects, or fallback stations. */
export async function fetchWbgtObservationMonth(
  options: FetchWbgtObservationOptions,
): Promise<Result<WbgtObservationMonth>> {
  if (!isOptionsObject(options) || !validStationMonth(options.stationCode, options.yearMonth) ||
      (options.fetchFn !== undefined && typeof options.fetchFn !== "function")) {
    return err("invalid-input", "WBGTには5桁の地点番号とYYYYMMが必要です。");
  }
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_FETCH_TIMEOUT_MS : options.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DEFAULT_FETCH_TIMEOUT_MS) {
    return err("invalid-input", "WBGTのタイムアウトは1～10000ミリ秒の整数で指定してください。");
  }
  const {stationCode, yearMonth, fetchFn = fetch} = options;
  const currentJstMonth = new Date(Date.now() + JST_OFFSET_MS).toISOString().slice(0, 7).replace("-", "");
  if (yearMonth >= currentJstMonth) {
    return err("invalid-input", "観測履歴の照会には日本時間で終了した過去の年月を指定してください。");
  }
  const url = `https://www.wbgt.env.go.jp/est15WG/dl/wbgt_${stationCode}_${yearMonth}.csv`;
  const attemptedSource = {name: SOURCE, url, retrievedAt: new Date().toISOString()};
  let bytes: Uint8Array;
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: {"user-agent": USER_AGENT, accept: "text/csv"},
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
      credentials: "omit",
    });
    // Snapshot metadata once: a contradictory ok/status pair must not
    // be read as a 404 (not-found) or as a usable 200.
    const meta = readFetchResponseMetadata(response);
    if (!meta) {
      if (typeof response === "object" && response !== null) cancelResponseBody(response);
      return err("network", "地点別実況値CSVの取得に失敗しました（応答メタデータ不正）。", attemptedSource);
    }
    if (meta.status !== 200 || meta.redirected) {
      // Don't wait for or display an upstream error body.
      cancelResponseBody(response);
      if (meta.status === 404 && !meta.redirected) {
        return err("not-found", "指定の地点・年月の実況値ファイルが見つかりません。暑さがないことを示すものではありません。",
          attemptedSource, "station-month-not-found");
      }
      return err("http", `地点別実況値CSVを取得できません（HTTP ${meta.status}）。`, attemptedSource);
    }
    bytes = await readResponseBytes(response, MAX_CSV_BYTES);
  } catch (cause) {
    return err("network", isTimeoutError(cause) ? "地点別実況値CSVの取得が時間切れになりました。"
      : "地点別実況値CSVの取得に失敗したか、応答がサイズ上限を超えました。", attemptedSource);
  }
  const receivedAtMs = Date.now();
  const source = {...attemptedSource, retrievedAt: new Date(receivedAtMs).toISOString()};
  if (bytes.byteLength === 0) {
    return err("parse", "地点別実況値CSVの応答が空です。", attemptedSource, "empty-response");
  }
  // A BOM is not part of official ASCII 2-A. Retaining it makes the parser reject it.
  const csv = new TextDecoder("utf-8", {ignoreBOM: true}).decode(bytes);
  const parsed = parseWbgtObservationCsv(csv, {stationCode, yearMonth, receivedAtMs});
  return parsed.ok ? {...parsed, source} : {...parsed, source: attemptedSource};
}

/** Accept only official single-station monthly format 2-A (not 2-B/2-C/2-D). */
export function parseWbgtObservationCsv(
  csv: string,
  options: ParseWbgtObservationOptions,
): Result<WbgtObservationMonth> {
  if (!isOptionsObject(options) || !validStationMonth(options.stationCode, options.yearMonth) ||
      !Number.isFinite(options.receivedAtMs) || !Number.isFinite(new Date(options.receivedAtMs).valueOf())) {
    return err("invalid-input", "WBGTには5桁の地点番号、YYYYMM、有効な取得時刻が必要です。");
  }
  const {stationCode, yearMonth, receivedAtMs} = options;
  const source = {name: SOURCE, url: MANUAL, retrievedAt: new Date(receivedAtMs).toISOString()};
  const malformed = (reason: string): Result<WbgtObservationMonth> => err("parse", reason, source);
  if (typeof csv !== "string" || csv.length > MAX_CSV_BYTES || /[^\x20-\x7E\r\n]/.test(csv)) {
    return malformed("地点別の実況値CSVがサイズ上限を超えるか、ASCII形式ではありません。");
  }
  // Official examples use LF. Accept CRLF files that were saved locally.
  const lines = csv.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.shift() !== `Date,Time,${stationCode}` || lines.length > MAX_MONTH_ROWS) {
    return malformed("指定された地点・形式と実況値CSVのヘッダーまたは行数が一致しません。");
  }
  const year = Number(yearMonth.slice(0, 4));
  const month = Number(yearMonth.slice(4, 6));
  const monthStartMs = Date.UTC(year, month - 1, 1) - JST_OFFSET_MS;
  const lastHourMs = Date.UTC(year, month, 1) - JST_OFFSET_MS;
  const slots = new Map<number, WbgtObservationSlot>();
  let latestMs = -Infinity;
  let latestReading: WbgtObservationMonth["latestReading"] = null;
  let previousMs = -Infinity;
  for (const line of lines) {
    const match = /^(\d{4})\/(\d{1,2})\/(\d{1,2}),(\d{1,2}):00,(-?\d{1,3}(?:\.\d)?)?$/.exec(line);
    if (!match || Number(match[1]) !== year || Number(match[2]) !== month) {
      return malformed("実況値CSVの行が3列の指定年月形式ではありません。");
    }
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const dayUtc = new Date(Date.UTC(year, month - 1, day));
    if (day < 1 || dayUtc.getUTCDate() !== day || dayUtc.getUTCMonth() !== month - 1 || hour < 1 || hour > 24) {
      return malformed("実況値CSVに無効な日付または時刻があります。");
    }
    // 24:00 is the next midnight (JST), still stored in the previous day's file.
    const timeMs = dayUtc.valueOf() + hour * HOUR_MS - JST_OFFSET_MS;
    if (timeMs <= previousMs) return malformed("実況値CSVの日付・時刻が昇順ではないか、重複しています。");
    previousMs = timeMs;
    const observationTime = new Date(timeMs).toISOString();
    if (match[5] === undefined) {
      slots.set(timeMs, {status: "empty", observationTime});
      continue;
    }
    if (timeMs > receivedAtMs) return malformed("実況値CSVの取得時刻より後に数値が入っています。");
    const wbgt = Number(match[5]);
    slots.set(timeMs, {status: "reported", observationTime, wbgt});
    if (timeMs > latestMs) {
      latestMs = timeMs;
      latestReading = {
        observationTime,
        wbgt,
        freshness: receivedAtMs - timeMs > MAX_READING_AGE_MS ? "stale" : "fresh",
      };
    }
  }
  const dueMs = Math.min(lastHourMs, Math.floor((receivedAtMs - OBSERVATION_DELAY_MS) / HOUR_MS) * HOUR_MS);
  const latestExpectedHour: WbgtObservationMonth["latestExpectedHour"] = dueMs <= monthStartMs
    ? {status: "no-due-slot"}
    : slots.get(dueMs) ?? {status: "absent-row", observationTime: new Date(dueMs).toISOString()};
  return ok({
    stationCode, yearMonth, dataKind: "station-observation-series", timeZone: "Asia/Tokyo",
    rows: [...slots.values()], latestExpectedHour, latestReading,
    caveat: "環境省の地点別実況値を時刻変換・整形したデータです。実測か実況推定か、このファイルだけで区別できません。数値や欠測は他地点の状況やアラート発表を示しません。低い数値は熱中症リスクがないことを示しません。",
  }, source);
}
