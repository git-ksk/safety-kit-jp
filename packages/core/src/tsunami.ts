import { XMLParser } from "fast-xml-parser";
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
import { parseFeed } from "./warnings.js";

/**
 * JMA (気象庁) tsunami warnings/advisories/forecasts （津波警報・注意報・
 * 予報） via the PULL-type 防災情報XML feed, 電文 VTSE41 (InfoKindVersion
 * 1.0_1) and VTSE42 (1.1_0, adds Area/City municipality lists; both seen
 * in the official sample set updated 2026-12-09, so both are accepted).
 *
 * Feed choice: the long-term 地震火山 feed (eqvol_l.xml, hourly, several
 * days of entries), NOT the high-frequency feed. Absence of a VTSE41/42
 * entry in the high-frequency feed (last ~10 minutes) says nothing
 * about whether a warning is in force; the current state is
 * reconstructed from the newest operational bulletin in the long-term
 * feed. Even then, "no bulletin in the feed" is reported as exactly
 * that (state "no-bulletin-in-feed"), never as an all-clear: the PULL
 * feed can be delayed or stopped, and a bulletin older than the feed
 * window would not be visible.
 *
 * Fail-closed rules:
 * - 訓練/試験 bulletins (Control/Status other than 通常） are skipped,
 *   never presented as real warnings. If only non-operational
 *   bulletins are found, that is reported, not silently upgraded.
 * - 取消 (InfoType="取消") is its own state ("cancelled"): the prior
 *   bulletin was withdrawn, so neither it nor an all-clear may be
 *   claimed from it. 解除 (Kind codes 50/60, or a switch to 津波予報
 *   71-73 / 津波なし 00) is distinct from 取消.
 * - Qualitative heights （巨大/高い， TsunamiHeight NaN with
 *   condition="不明") are never converted to numbers; the official
 *   description text is preserved verbatim. Numeric values are the
 *   upper bound of a height band (e.g. 10 with description １０ｍ超）,
 *   not a point prediction, so presenters must show the description.
 * - FirstHeight arrival times are the earliest first-wave time in the
 *   forecast area; qualitative conditions （ただちに津波来襲と予測 etc.)
 *   are preserved as text, never converted to a time.
 * - Areas not named in the bulletin are unknown, not all-clear: an
 *   `area` filter that matches no named area is an error.
 * - An item missing its area or kind name makes the whole bulletin a
 *   parse error: silently dropping a coastal area could hide a
 *   warning for exactly that coast.
 */

export const JMA_EQVOL_LONG_FEED_URL =
  "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";

/** Grade of one forecast area, derived from the official Kind code. */
export type TsunamiGrade =
  | "major-warning" // 大津波警報 (52/53)
  | "warning" // 津波警報 (51)
  | "advisory" // 津波注意報 (62)
  | "forecast" // 津波予報（若干の海面変動） (71/72/73)
  | "cleared" // 警報解除 (50) / 津波注意報解除 (60)
  | "none" // 津波なし (00)
  | "unknown"; // unrecognized code/name: preserved, never guessed

export interface TsunamiFirstHeight {
  /** ISO 8601 earliest first-wave arrival estimate in the area. */
  arrivalTime?: string;
  /** Qualitative condition verbatim, e.g. ただちに津波来襲と予測. */
  condition?: string;
  /** 追加 / 更新 when the bulletin marks this as new/changed. */
  revise?: string;
}

export interface TsunamiMaxHeight {
  /**
   * Band upper bound in metres, only when the bulletin gives a finite
   * number. Absent for qualitative heights （巨大/高い, NaN). This is
   * NOT a point prediction; `description` is the official wording.
   */
  valueMeters?: number;
  /** Official wording verbatim, e.g. １０ｍ超 / 巨大 / 高い / ０．２ｍ未満. */
  description?: string;
  /** e.g. 不明 for qualitative heights. */
  condition?: string;
  revise?: string;
}

export interface TsunamiItem {
  /** 津波予報区 name, e.g. 宮城県 / 千葉県九十九里・外房. */
  areaName: string;
  areaCode?: string;
  /** VTSE42 only: municipalities the bulletin lists for this area. */
  cities?: { name: string; code?: string }[];
  /** Current kind verbatim, e.g. 大津波警報：発表. */
  kindName: string;
  kindCode?: string;
  grade: TsunamiGrade;
  /** Previous bulletin kind verbatim (state transition), if present. */
  lastKindName?: string;
  lastKindCode?: string;
  firstHeight?: TsunamiFirstHeight;
  maxHeight?: TsunamiMaxHeight;
}

export interface TsunamiBulletin {
  /** Head title, e.g. 大津波警報・津波警報・津波注意報・津波予報. */
  title: string;
  /** Control status: 通常 / 訓練 / 試験. */
  status: string;
  /** 発表 / 訂正 / 取消. */
  infoType: string;
  /** EventIDs (one per contributing earthquake; may be several). */
  eventIds: string[];
  reportDateTime?: string;
  /** Expiry of a forecast-only bulletin, when the bulletin gives one. */
  validDateTime?: string;
  headlineText?: string;
  items: TsunamiItem[];
}

/**
 * Current-state summary derived from the newest operational bulletin.
 * "no-bulletin-in-feed" and "cancelled" are explicitly NOT all-clears.
 */
export type TsunamiState =
  | "active" // 大津波警報/津波警報/津波注意報 in force for some area
  | "forecast-only" // only 津波予報（若干の海面変動） (and/or cleared)
  | "cleared" // bulletin lists only 解除/津波なし areas
  | "cancelled" // newest bulletin is a 取消 of the prior information
  | "no-bulletin-in-feed" // no VTSE41/42 in the long-term feed window
  | "unknown"; // bulletin present but no recognizable grade

export interface TsunamiData {
  state: TsunamiState;
  /** Newest operational bulletin; absent only for no-bulletin-in-feed. */
  bulletin?: TsunamiBulletin;
  /**
   * True when the bulletin carries a ValidDateTime that has passed:
   * its forecast-only state has expired and must not be presented as
   * current without that caveat.
   */
  expired?: boolean;
  /** Non-operational （訓練/試験） bulletins skipped while searching. */
  skippedNonOperational: number;
  /** Feed window actually inspected (entry updated times). */
  feedCoverage: {
    entriesChecked: number;
    oldestEntryUpdated?: string;
    newestEntryUpdated?: string;
  };
  /** Present when an `area` filter matched named area(s). */
  areaFilter?: { query: string; matchedAreas: { name: string; code?: string }[] };
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function text(v: unknown): string | undefined {
  if (typeof v === "string" && v.length > 0) return v;
  if (typeof v === "number") return String(v);
  if (typeof v === "object" && v !== null) {
    return text((v as Record<string, unknown>)["#text"]);
  }
  return undefined;
}

function gradeFor(kindCode: string | undefined, kindName: string): TsunamiGrade {
  switch (kindCode) {
    case "52":
    case "53":
      return "major-warning";
    case "51":
      return "warning";
    case "62":
      return "advisory";
    case "71":
    case "72":
    case "73":
      return "forecast";
    case "50":
    case "60":
      return "cleared";
    case "00":
      return "none";
  }
  // No (or unrecognized) code: fall back to exact official names only.
  // 大津波警報：発表 must be checked before 大津波警報/津波警報 substrings.
  if (kindName.startsWith("大津波警報")) return "major-warning";
  if (kindName === "津波警報") return "warning";
  if (kindName === "津波注意報") return "advisory";
  if (kindName.startsWith("津波予報")) return "forecast";
  if (kindName === "警報解除" || kindName === "津波注意報解除") return "cleared";
  if (kindName === "津波なし") return "none";
  return "unknown";
}

/**
 * Parse one 津波警報・注意報・予報 bulletin (VTSE41/VTSE42) XML.
 * Exported for tests. A 取消 bulletin has no Tsunami body and parses
 * to items: [] with infoType 取消 — callers must not read that as an
 * all-clear. A non-取消 bulletin without forecast items, or with an
 * item missing its area/kind name, is a parse error (fail-closed).
 */
export function parseTsunamiBulletin(
  xml: string,
  sourceUrl: string,
): Result<TsunamiBulletin> {
  const source: SourceInfo = {
    name: "気象庁",
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    return err(
      "parse",
      `failed to parse JMA tsunami bulletin XML: ${(e as Error).message}`,
      source,
    );
  }
  const report = doc?.Report;
  if (!report)
    return err("parse", "JMA tsunami bulletin had no Report element", source);
  const infoKind = text(report?.Head?.InfoKind);
  if (infoKind !== "津波警報・注意報・予報") {
    return err(
      "parse",
      `JMA bulletin InfoKind is not 津波警報・注意報・予報 (got: ${infoKind ?? "none"}); ` +
        "refusing to present another bulletin type as tsunami information",
      source,
    );
  }
  const status = text(report?.Control?.Status);
  const infoType = text(report?.Head?.InfoType);
  if (!status || !infoType) {
    return err(
      "parse",
      "JMA tsunami bulletin lacked Control/Status or Head/InfoType; " +
        "cannot tell operational from training, or issuance from cancellation",
      source,
    );
  }
  const reportDateTime = text(report?.Head?.ReportDateTime);
  const bulletin: TsunamiBulletin = {
    title: text(report?.Head?.Title) ?? "津波警報・注意報・予報",
    status,
    infoType,
    eventIds: (text(report?.Head?.EventID) ?? "").split(/\s+/).filter(Boolean),
    reportDateTime,
    validDateTime: text(report?.Head?.ValidDateTime),
    headlineText: text(report?.Head?.Headline?.Text),
    items: [],
  };
  if (infoType === "取消") {
    // Cancellation carries no Tsunami body by design. Items stay
    // empty; state derivation marks this "cancelled", never cleared.
    return ok(bulletin, { ...source, publishedAt: reportDateTime });
  }
  const forecast = report?.Body?.Tsunami?.Forecast;
  const rawItems = asArray(forecast?.Item);
  if (rawItems.length === 0) {
    return err(
      "parse",
      "JMA tsunami bulletin (not a cancellation) named no forecast areas; " +
        "refusing to report it as no tsunami warning",
      source,
    );
  }
  for (const item of rawItems) {
    const areaName = text(item?.Area?.Name);
    const kindName = text(item?.Category?.Kind?.Name);
    if (!areaName || !kindName) {
      return err(
        "parse",
        "JMA tsunami bulletin had an item without an area or kind name; " +
          "refusing to silently drop a coastal area",
        source,
      );
    }
    const kindCode = text(item?.Category?.Kind?.Code);
    const cities = asArray(item?.Area?.City)
      .map((c: any) => ({ name: text(c?.Name), code: text(c?.Code) }))
      .filter((c: any) => c.name)
      .map((c: any) => ({ name: c.name as string, ...(c.code ? { code: c.code } : {}) }));
    const fh = item?.FirstHeight;
    const mh = item?.MaxHeight;
    const heightEl = mh?.TsunamiHeight;
    const heightValue = text(heightEl);
    const numericHeight =
      heightValue !== undefined && heightValue !== "NaN"
        ? Number(heightValue)
        : undefined;
    bulletin.items.push({
      areaName,
      areaCode: text(item?.Area?.Code),
      ...(cities.length > 0 ? { cities } : {}),
      kindName,
      kindCode,
      grade: gradeFor(kindCode, kindName),
      lastKindName: text(item?.Category?.LastKind?.Name),
      lastKindCode: text(item?.Category?.LastKind?.Code),
      ...(fh
        ? {
            firstHeight: {
              arrivalTime: text(fh?.ArrivalTime),
              condition: text(fh?.Condition),
              revise: text(fh?.Revise),
            },
          }
        : {}),
      ...(mh
        ? {
            maxHeight: {
              ...(numericHeight !== undefined && Number.isFinite(numericHeight)
                ? { valueMeters: numericHeight }
                : {}),
              description:
                typeof heightEl === "object"
                  ? text(heightEl?.["@_description"])
                  : undefined,
              condition:
                (typeof heightEl === "object"
                  ? text(heightEl?.["@_condition"])
                  : undefined) ?? text(mh?.Condition),
              revise: text(mh?.Revise),
            },
          }
        : {}),
    });
  }
  return ok(bulletin, { ...source, publishedAt: reportDateTime });
}

function deriveState(bulletin: TsunamiBulletin): TsunamiState {
  if (bulletin.infoType === "取消") return "cancelled";
  const grades = new Set(bulletin.items.map((i) => i.grade));
  if (
    grades.has("major-warning") ||
    grades.has("warning") ||
    grades.has("advisory")
  ) {
    return "active";
  }
  if (grades.has("forecast")) return "forecast-only";
  if (grades.has("cleared") || grades.has("none")) return "cleared";
  return "unknown";
}

export interface GetTsunamiOptions {
  /**
   * Filter by 津波予報区 name substring (e.g. 宮城） or area code
   * prefix. An area not named in the bulletin is an error, never an
   * all-clear for that coast.
   */
  area?: string;
  fetchFn?: FetchFn;
  feedUrl?: string;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

/** Cap on bulletin fetches while skipping 訓練/試験 bulletins. */
const MAX_BULLETIN_FETCHES = 5;

/**
 * Fetch the current JMA tsunami warning state from the long-term
 * 地震火山 feed. See the module comment for the fail-closed semantics:
 * no bulletin in the feed window, a cancellation, and an expired
 * forecast-only bulletin are all reported as such, never as an
 * all-clear.
 */
export async function getTsunami(
  options: GetTsunamiOptions = {},
): Promise<Result<TsunamiData>> {
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if (
    (options as { fetchFn?: unknown }).fetchFn !== undefined &&
    typeof (options as { fetchFn?: unknown }).fetchFn !== "function"
  ) {
    return err("invalid-input", "fetchFn must be a function");
  }
  if (
    options.feedUrl !== undefined &&
    (typeof options.feedUrl !== "string" || options.feedUrl.length === 0)
  ) {
    return err("invalid-input", "feedUrl must be a non-empty string");
  }
  if (options.area !== undefined && typeof options.area !== "string") {
    return err("invalid-input", "area must be a non-empty string");
  }
  const areaQuery = options.area?.trim();
  if (options.area !== undefined && !areaQuery) {
    return err("invalid-input", "area must be a non-empty string");
  }
  const fetchFn = options.fetchFn ?? fetch;
  const feedUrl = options.feedUrl ?? JMA_EQVOL_LONG_FEED_URL;
  let feedOrigin: string;
  try {
    const parsedFeedUrl = new URL(feedUrl);
    if (parsedFeedUrl.protocol !== "https:" && parsedFeedUrl.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    feedOrigin = parsedFeedUrl.origin;
  } catch {
    return err("invalid-input", "feedUrl must be an http(s) URL");
  }

  const feedRes = await fetchText(feedUrl, fetchFn, options.timeoutMs);
  if (!feedRes.ok) return withErrorSource(feedRes, "気象庁", feedUrl);
  const feed = parseFeed(feedRes.data, feedUrl);
  if (!feed.ok) return feed;

  const updatedTimes = feed.data
    .map((e) => e.updated)
    .filter((u): u is string => !!u)
    .sort();
  const feedCoverage = {
    entriesChecked: feed.data.length,
    oldestEntryUpdated: updatedTimes[0],
    newestEntryUpdated: updatedTimes[updatedTimes.length - 1],
  };
  const feedSource: SourceInfo = {
    name: "気象庁",
    url: feedUrl,
    retrievedAt: new Date().toISOString(),
  };

  // Newest first: feed order is not trusted; sort by entry updated
  // time, falling back to the timestamp embedded in the file name.
  const candidates = feed.data
    .filter((e) => /_VTSE4[12]_/.test(e.link))
    .sort((a, b) =>
      (b.updated ?? b.link).localeCompare(a.updated ?? a.link),
    );

  let skippedNonOperational = 0;
  let fetches = 0;
  for (const entry of candidates) {
    if (fetches >= MAX_BULLETIN_FETCHES) break;
    let bulletinUrl: string;
    try {
      const parsedLink = new URL(entry.link, feedUrl);
      if (parsedLink.origin !== feedOrigin) throw new Error("cross-origin");
      bulletinUrl = parsedLink.toString();
    } catch {
      return err(
        "parse",
        `JMA feed tsunami bulletin link is not on the feed origin (${feedOrigin}); ` +
          "refusing to fetch it",
        feedSource,
        "bulletin-link-origin",
      );
    }
    fetches++;
    const bulletinRes = await fetchText(bulletinUrl, fetchFn, options.timeoutMs);
    if (!bulletinRes.ok)
      return withErrorSource(bulletinRes, "気象庁", bulletinUrl);
    const parsed = parseTsunamiBulletin(bulletinRes.data, bulletinUrl);
    if (!parsed.ok) return parsed;
    if (parsed.data.status !== "通常") {
      // Training/test bulletin: never present as real, keep looking
      // for the newest operational one.
      skippedNonOperational++;
      continue;
    }
    const bulletin = parsed.data;
    const data: TsunamiData = {
      state: deriveState(bulletin),
      bulletin,
      skippedNonOperational,
      feedCoverage,
    };
    if (bulletin.validDateTime) {
      const validMs = Date.parse(bulletin.validDateTime);
      if (Number.isFinite(validMs)) data.expired = validMs < Date.now();
    }
    if (areaQuery) {
      const matched = bulletin.items.filter(
        (i) =>
          i.areaName.includes(areaQuery) ||
          (i.areaCode ?? "").startsWith(areaQuery),
      );
      if (matched.length === 0) {
        return err(
          "not-found",
          `unknown tsunami forecast area: 「${areaQuery}」に一致する津波予報区が` +
            "最新の津波警報・注意報・予報電文にありません。電文に載っていない" +
            "沿岸は不明であり、津波警報・注意報がないことを意味しません。" +
            "津波予報区名（例: 宮城県）または予報区コードで指定してください",
          parsed.source,
          "unknown-tsunami-area",
        );
      }
      bulletin.items = matched;
      data.areaFilter = {
        query: areaQuery,
        matchedAreas: matched.map((i) => ({
          name: i.areaName,
          ...(i.areaCode ? { code: i.areaCode } : {}),
        })),
      };
    }
    return ok(data, parsed.source);
  }

  if (candidates.length > 0 && skippedNonOperational === candidates.length) {
    // Only training/test bulletins in the window: report that
    // explicitly instead of an operational state we do not have.
    return ok(
      {
        state: "no-bulletin-in-feed",
        skippedNonOperational,
        feedCoverage,
      },
      feedSource,
    );
  }
  if (candidates.length > 0) {
    return err(
      "parse",
      `checked ${fetches} tsunami bulletins and all were non-operational ` +
        `（訓練/試験）; refusing to guess the operational state`,
      feedSource,
      "tsunami-bulletin-unavailable",
    );
  }
  return ok(
    { state: "no-bulletin-in-feed", skippedNonOperational, feedCoverage },
    feedSource,
  );
}
