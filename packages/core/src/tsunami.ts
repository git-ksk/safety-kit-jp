import { XMLParser, XMLValidator } from "fast-xml-parser";
import { normalizeJmaDateTimePadding } from "./jma-date-time.js";
import { isJmaNilTargetDateTime } from "./jma-nil-target.js";
import {
  err,
  fetchXmlText,
  isOptionsObject,
  ok,
  withErrorSource,
  type FetchFn,
  type Result,
  type SourceInfo,
} from "./types.js";
import { parseFeed } from "./warnings.js";
import { hasRepeatedXmlBom, InvalidXmlCharacterReferenceError, parseBulletinXml, unusedHeadFieldHasValue } from "./xml-text.js";
import { isJmaEditorialOffice, readJmaControlOffices } from "./jma-editorial-office.js";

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
 *   An unrecognized Status, InfoType (only 発表/取消; see below) or
 *   InfoKindVersion (only 1.0_1/1.1_0) is a parse error.
 * - 取消 (InfoType="取消") is its own state ("cancelled"): the prior
 *   bulletin was withdrawn, so neither it nor an all-clear may be
 *   claimed from it. 解除 (Kind codes 50/60, or a switch to 津波予報
 *   71-73 / 津波なし 00) is distinct from 取消.
 * - Candidate bulletins are ordered by entry `updated` parsed as an
 *   epoch (never lexicographically), falling back to the UTC
 *   timestamp embedded in the file name. A candidate whose time can
 *   be determined neither way is a parse error: guessing the order
 *   could let an old 解除 bulletin hide a newer 大津波警報.
 * - Bulletins sharing the newest epoch are all fetched and compared
 *   (B3): file-name or feed order never decides between a warning
 *   and a 解除/取消 at the same time. Operational bulletins whose
 *   state-bearing content agrees are merged; any disagreement, or
 *   a same-epoch group too large to check within the fetch cap, is
 *   a parse error (state unknown), never a pick by name or order.
 *   訓練/試験 bulletins in the group are skipped as usual and do
 *   not conflict with the operational one. There is no official
 *   correction ordering to prefer: the 管理部・ヘッダ部の運用整理表
 *   (updated 2026-12-09, row 39) gives this bulletin InfoType
 *   発表/取消 only and no Serial, so a 訂正 bulletin or a non-empty
 *   Serial is outside the official operation and is a parse error
 *   (state unknown), never a silently preferred correction.
 *   EventID is the 14-digit 地震識別番号 (several listed when
 *   multiple quakes contribute); anything else is a parse error,
 *   because the ID is part of same-epoch bulletin identity.
 * - A grade is assigned only when the Kind code and the Kind name
 *   agree (each known code has an expected name set). A mismatch, an
 *   unknown code, or a missing code is grade "unknown", never a
 *   name-only guess: Code=50 with Name=大津波警報 must not read as
 *   cleared. Unknown grades are never hidden by known ones: with no
 *   active grade the state is "unknown", and with an active grade
 *   `hasUnknownGrade` says an unknown-grade area coexists.
 * - Qualitative heights （巨大/高い, TsunamiHeight NaN with
 *   condition="不明") are never converted to numbers; the official
 *   description text is preserved verbatim. A numeric value is kept
 *   only when unit="m", the value is finite and non-negative, and
 *   neither condition="不明" nor a qualitative description is
 *   present. The raw number 10 can accompany either １０ｍ or １０ｍ超.
 *   Use the official description, never the number alone, for display.
 *   https://www.jma.go.jp/jma/kishou/know/jishin/joho/tsunamiinfo.html
 * - FirstHeight arrival times are the earliest first-wave time in the
 *   forecast area; qualitative conditions （ただちに津波来襲と予測 etc.)
 *   are preserved as text, never converted to a time.
 * - ReportDateTime is required and must parse; ValidDateTime, when
 *   present, must parse. An unparseable date is a parse error, never
 *   silently treated as fresh.
 * - Areas not named in the bulletin are unknown, not all-clear: an
 *   `area` filter that matches no named area in a bulletin that names
 *   areas is an error, and one matching several areas is an ambiguous
 *   error listing the candidates. When the bulletin names no areas
 *   (no-bulletin-in-feed / cancelled) the state itself is returned
 *   with `areaFilter.unresolved`, so the cancellation/absence is not
 *   lost and the requested coast is explicitly unjudged.
 * - `state`/`globalState` always describe the whole bulletin;
 *   `filteredState` and `areaFilter` describe the area-filtered
 *   subset. `gradeCounts` aggregates the whole bulletin.
 * - An item missing its area or kind name, a City without a name, or
 *   a duplicated forecast area makes the whole bulletin a parse
 *   error: silently dropping a coastal area could hide a warning
 *   for exactly that coast.
 */

export const JMA_EQVOL_LONG_FEED_URL =
  "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";

/** Grade of one forecast area, derived from the official Kind code+name. */
export type TsunamiGrade =
  | "major-warning" // 大津波警報 (52/53)
  | "warning" // 津波警報 (51)
  | "advisory" // 津波注意報 (62)
  | "forecast" // 津波予報（若干の海面変動） (71/72/73)
  | "cleared" // 警報解除 (50) / 津波注意報解除 (60)
  | "none" // 津波なし (00)
  | "unknown"; // code/name mismatch or unrecognized: never guessed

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
   * Raw TsunamiHeight in metres, only when the bulletin gives a finite
   * non-negative number with unit="m" and no qualitative wording.
   * Absent for qualitative heights （巨大/高い, NaN, condition=不明）.
   * NOT a point prediction or necessarily an upper bound: 10 is the
   * inclusive upper bound for １０ｍ but an exclusive lower bound for
   * １０ｍ超. Without `description`, the band is unknown.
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
  /** 発表 / 取消 for 通常; 訂正 in skipped 訓練/試験 remains readable. */
  infoType: string;
  /** 1.0_1 (VTSE41) / 1.1_0 (VTSE42). */
  infoKindVersion?: string;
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
 * "unknown" means a bulletin is present but at least one area's grade
 * could not be determined and no active grade is confirmed; it must
 * never be presented as cleared/forecast-only.
 */
export type TsunamiState =
  | "active" // 大津波警報/津波警報/津波注意報 in force for some area
  | "forecast-only" // only 津波予報（若干の海面変動） (and/or cleared)
  | "cleared" // bulletin lists only 解除/津波なし areas
  | "cancelled" // newest bulletin is a 取消 of the prior information
  | "no-bulletin-in-feed" // no VTSE41/42 in the long-term feed window
  | "unknown"; // bulletin present but grade(s) unrecognized

export interface TsunamiData {
  /** Whole-bulletin state (never narrowed by an `area` filter). */
  state: TsunamiState;
  /** Same as `state`, named explicitly for filtered responses. */
  globalState?: TsunamiState;
  /**
   * State of the area-filtered subset, when an `area` filter matched.
   * "unknown" when the filter could not be resolved (no areas named).
   */
  filteredState?: TsunamiState | "unknown";
  /** True when any area in the whole bulletin has grade "unknown". */
  hasUnknownGrade?: boolean;
  /** Per-grade area counts for the whole bulletin (before filtering). */
  gradeCounts?: Partial<Record<TsunamiGrade, number>>;
  /** Newest operational bulletin; absent only for no-bulletin-in-feed. */
  bulletin?: TsunamiBulletin;
  /**
   * True when the bulletin carries a ValidDateTime that has passed:
   * its forecast-only state has expired and must not be presented as
   * current without that caveat.
   */
  expired?: boolean;
  /**
   * True when the bulletin is old (ReportDateTime more than 24h ago
   * with no future ValidDateTime), whatever its state -- including
   * "cleared" and "cancelled": the PULL feed may be delayed/stopped,
   * so an old all-clear does not prove the coast is clear now and
   * presenters must caveat freshness. Heuristic only; false/absent
   * never proves the state is current.
   */
  stale?: boolean;
  /** Non-operational （訓練/試験） bulletins skipped while searching. */
  skippedNonOperational: number;
  /** Feed window actually inspected (entry updated times). */
  feedCoverage: {
    entriesChecked: number;
    oldestEntryUpdated?: string;
    newestEntryUpdated?: string;
  };
  /**
   * Present when an `area` filter was given. `matchedAreas` is empty
   * and `unresolved` true when the bulletin named no areas
   * (no-bulletin-in-feed / cancelled): the requested coast is then
   * unjudged, never an all-clear.
   */
  areaFilter?: {
    query: string;
    matchedAreas: { name: string; code?: string }[];
    /** Filtered-subset state; "unknown" when unresolved. */
    state?: TsunamiState | "unknown";
    gradeCounts?: Partial<Record<TsunamiGrade, number>>;
    unresolved?: boolean;
  };
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  // Character references are decoded once, after parsing, by
  // parseBulletinXml: invalid references fail closed instead of
  // being silently dropped to empty text by the parser.
  processEntities: false,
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

/**
 * Expected Kind names per Kind code. A grade is assigned only when
 * code and name agree; anything else is "unknown" (fail-closed).
 * Suffix variants （発表/切替/継続） are accepted within the same grade
 * family, never across families.
 */
const KIND_NAMES_BY_CODE: Record<string, { grade: TsunamiGrade; names: string[] }> = {
  "52": { grade: "major-warning", names: ["大津波警報", "大津波警報：発表", "大津波警報：切替", "大津波警報：継続"] },
  "53": { grade: "major-warning", names: ["大津波警報", "大津波警報：発表", "大津波警報：切替", "大津波警報：継続"] },
  "51": { grade: "warning", names: ["津波警報", "津波警報：発表", "津波警報：切替", "津波警報：継続"] },
  "62": { grade: "advisory", names: ["津波注意報", "津波注意報：発表", "津波注意報：切替", "津波注意報：継続"] },
  "71": { grade: "forecast", names: ["津波予報（若干の海面変動）", "津波予報"] },
  "72": { grade: "forecast", names: ["津波予報（若干の海面変動）", "津波予報"] },
  "73": { grade: "forecast", names: ["津波予報（若干の海面変動）", "津波予報"] },
  "50": { grade: "cleared", names: ["警報解除"] },
  "60": { grade: "cleared", names: ["津波注意報解除"] },
  "00": { grade: "none", names: ["津波なし"] },
};

// Shared only inside core; not part of the package exports.
export function gradeFor(kindCode: string | undefined, kindName: string): TsunamiGrade {
  if (kindCode === undefined) return "unknown";
  const expected = KIND_NAMES_BY_CODE[kindCode];
  if (!expected) return "unknown";
  return expected.names.includes(kindName) ? expected.grade : "unknown";
}

/**
 * Identity/clock fields are plain scalars in the official bulletin
 * form. text() would also accept a value embedded in an element
 * carrying attributes or child elements ({"#text": ...}); a
 * duplicated element parses to an array. Neither is a trustworthy
 * identity, status, or clock, so only one scalar string counts.
 */
function scalarText(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function parseableDate(v: string | undefined): boolean {
  return v !== undefined && Number.isFinite(Date.parse(v));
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
  // fast-xml-parser can recover items from non-well-formed XML.
  // Recovery is not safe for a tsunami bulletin: a truncated tail
  // may hold coastal areas still under warning, and recovering only
  // the cleared/forecast areas would fabricate an all-clear.
  // DOCTYPE/ENTITY declarations are refused likewise: entity
  // expansion must never rewrite a Kind name/code grade keys on.
  // The raw XML validator would otherwise reject at the prolog before
  // the application policy can retain the unread bulletin identity.
  if (hasRepeatedXmlBom(xml)) {
    return err("parse", "Repeated UTF-8 signature in JMA bulletin", source, "tsunami-identity-unverified");
  }
  if (XMLValidator.validate(xml) !== true || /<!DOCTYPE|<!ENTITY/u.test(xml)) {
    return err(
      "parse",
      "JMA tsunami bulletin XML is not well formed",
      source,
    );
  }
  let doc: any;
  try {
    doc = parseBulletinXml(parser, xml);
  } catch (e) {
    // The qualified Control reader already rejected these references.
    // Keep the identity hold so an older bulletin cannot release a clearance.
    if (e instanceof InvalidXmlCharacterReferenceError) {
      return err("parse", "JMA tsunami bulletin has an invalid XML character reference",
        source, "tsunami-identity-unverified");
    }
    return err(
      "parse",
      `failed to parse JMA tsunami bulletin XML: ${(e as Error).message}`,
      source,
    );
  }
  const report = doc?.Report;
  if (!report)
    return err("parse", "JMA tsunami bulletin had no Report element", source);
  const offices = readJmaControlOffices(xml, "seismology1");
  const status = scalarText(report?.Control?.Status);
  if (!offices.status || offices.status !== status ||
      (status !== "通常" && status !== "訓練" && status !== "試験") ||
      (status === "通常" && !offices.headerQualified)) {
    return err("parse", "JMA tsunami bulletin Control/Status or operational " +
      "header namespaces are unverified", source, "tsunami-identity-unverified");
  }
  const infoKind = scalarText(report?.Head?.InfoKind);
  if (infoKind !== "津波警報・注意報・予報") {
    return err(
      "parse",
      `JMA bulletin InfoKind is not 津波警報・注意報・予報 (got: ${infoKind ?? "none"}); ` +
        "refusing to present another bulletin type as tsunami information",
      source,
    );
  }
  const infoType = scalarText(report?.Head?.InfoType);
  if (!status) {
    return err(
      "parse",
      "JMA tsunami bulletin lacked Control/Status; " +
        "cannot tell operational from training",
      source,
    );
  }
  if (!["通常", "訓練", "試験"].includes(status)) {
    return err(
      "parse",
      `JMA tsunami bulletin Control/Status is not 通常/訓練/試験 (got: ${status}); ` +
        "refusing to guess whether it is operational",
      source,
    );
  }
  // Preserve prior parsing of recognized training/test bulletins
  // so their synthetic IDs or Serial do not mask operational warnings.
  const operational = status === "通常";
  // JMA row 39 permits Tokyo and Osaka; an office transition is
  // legitimate and does not change the tsunami event identity.
  if (operational && !isJmaEditorialOffice(offices.editorial, true)) {
    return err(
      "parse",
      "JMA tsunami bulletin Control/EditorialOffice is not one " +
        "verified editorial office; refusing to present it as tsunami " +
        "information",
      source,
      "tsunami-identity-unverified",
    );
  }
  // Row 39 requires a PublishingOffice. Presence and structure do not
  // authenticate the publisher or add an event-matching key. JMA defines
  // PublishingOffice as an XML list, so ordinary XML list whitespace is valid.
  if (operational && !offices.publishing) {
    return err(
      "parse",
      "JMA tsunami bulletin Control/PublishingOffice is not one " +
        "non-empty qualified scalar; refusing to present it as tsunami " +
        "information",
      source,
      "tsunami-identity-unverified",
    );
  }
  if (!infoType) {
    return err(
      "parse",
      "JMA tsunami bulletin lacked Head/InfoType; cannot tell issuance from cancellation",
      source,
    );
  }
  if (!["発表", "取消"].includes(infoType) &&
      (operational || infoType !== "訂正")) {
    return err(
      "parse",
      "JMA tsunami bulletin InfoType is not 発表/取消 (got: " + infoType + "); " +
        "official tsunami bulletins have no 訂正 or correction ordering",
      source,
    );
  }
  const serial = report?.Head?.Serial;
  if (operational && serial !== undefined && serial !== "") {
    return err(
      "parse",
      "JMA tsunami bulletin carries a Serial; the official operation " +
        "table leaves Serial unused for this bulletin, so refusing to " +
        "order bulletins by it",
      source,
    );
  }
  const rawEventId = report?.Head?.EventID;
  const eventIdText = operational
    ? (typeof rawEventId === "string" ? rawEventId : "")
    : (text(rawEventId) ?? "");
  const eventIds = eventIdText
    .split(operational ? /[ \t\r\n]+/ : /\s+/)
    .filter(Boolean);
  if (
    operational && (
      eventIds.length === 0 ||
      eventIds.some((id) => !/^\d{14}$/.test(id)) ||
      new Set(eventIds).size !== eventIds.length
    )
  ) {
    return err(
      "parse",
      "JMA tsunami bulletin EventID is not one or more distinct " +
        "14-digit 地震識別番号; refusing to compare or present a " +
        "bulletin whose event identity is not the official form",
      source,
    );
  }
  const infoKindVersion = scalarText(report?.Head?.InfoKindVersion);
  if (infoKindVersion !== "1.0_1" && infoKindVersion !== "1.1_0") {
    return err(
      "parse",
      `JMA tsunami bulletin InfoKindVersion is not 1.0_1/1.1_0 ` +
        `(got: ${infoKindVersion ?? "none"}); refusing to parse an ` +
        "unknown bulletin schema as tsunami information",
      source,
    );
  }
  const title = scalarText(report?.Head?.Title);
  // Title and area/kind/city names are single-line display/identity
  // text; XML still permits tab/newline inside them. A cancellation
  // title carrying one is a parse error, never a presented
  // cancellation. Headline free text is not covered here.
  if (!title) return err("parse", "JMA tsunami bulletin had no Head/Title", source);
  if (operational && /[\u0000-\u001f\u007f]/.test(title)) {
    return err("parse", "JMA tsunami bulletin title carries display controls",
      source, "tsunami-identity-unverified");
  }
  const rawReportDateTime = scalarText(report?.Head?.ReportDateTime);
  const reportDateTime = operational ? normalizeJmaDateTimePadding(rawReportDateTime) : rawReportDateTime;
  // Display/identity clocks accept legal XML boundary whitespace.
  // Remaining controls in an operational bulletin are
  // an identity hold, training/test stays as before. Empty
  // Valid/Target elements and the XSI-nil target stay as before.
  if (operational && reportDateTime !== undefined &&
      /[\u0000-\u001f\u007f]/.test(reportDateTime)) {
    return err("parse", "JMA tsunami bulletin ReportDateTime carries display controls",
      source, "tsunami-identity-unverified");
  }
  if (!parseableDate(reportDateTime)) {
    return err(
      "parse",
      "JMA tsunami bulletin ReportDateTime is missing or unparseable; " +
        "refusing to present a bulletin of unknown freshness",
      source,
    );
  }
  // Optional clocks: an empty element stays absent, but a present
  // non-scalar or unparseable value is corrupt, not "no expiry".
  const rawValidDateTime = report?.Head?.ValidDateTime;
  const validText = rawValidDateTime === "" ? undefined : scalarText(rawValidDateTime);
  const validDateTime = operational ? normalizeJmaDateTimePadding(validText) : validText;
  if (operational && validDateTime !== undefined &&
      /[\u0000-\u001f\u007f]/.test(validDateTime)) {
    return err("parse", "JMA tsunami bulletin ValidDateTime carries display controls",
      source, "tsunami-identity-unverified");
  }
  if (rawValidDateTime !== undefined && rawValidDateTime !== "" &&
      !parseableDate(validDateTime)) {
    return err(
      "parse",
      "JMA tsunami bulletin ValidDateTime is unparseable; refusing to " +
        "guess whether the bulletin has expired",
      source,
    );
  }
  // Operation table row 39 leaves TargetDTDubious/TargetDuration
  // unused (ValidDateTime is the forecast expiry, handled above);
  // a valued, duplicated, or non-scalar one on an operational
  // bulletin is content this parser would silently ignore.
  // Unused fields are normally omitted; one empty element remains
  // compatible. Training keeps prior parsing.
  if (operational) {
    for (const field of ["TargetDTDubious", "TargetDuration"] as const) {
      if (unusedHeadFieldHasValue(report?.Head?.[field])) {
        return err(
          "parse",
          `JMA tsunami bulletin carries a ${field}; the official ` +
            "operation table leaves it unused for this bulletin",
          source,
          "tsunami-unused-head-field",
        );
      }
    }
  }
  const rawTargetDateTime = report?.Head?.TargetDateTime;
  const targetText = scalarText(rawTargetDateTime);
  const targetDateTime = operational ? normalizeJmaDateTimePadding(targetText) : targetText;
  if (operational && targetDateTime !== undefined &&
      /[\u0000-\u001f\u007f]/.test(targetDateTime)) {
    return err("parse", "JMA tsunami bulletin TargetDateTime carries display controls",
      source, "tsunami-identity-unverified");
  }
  if (rawTargetDateTime !== undefined && rawTargetDateTime !== "" &&
      !parseableDate(targetDateTime) && !isJmaNilTargetDateTime(xml, rawTargetDateTime)) {
    return err(
      "parse",
      "JMA tsunami bulletin TargetDateTime is unparseable",
      source,
    );
  }
  const bulletin: TsunamiBulletin = {
    title,
    status,
    infoType,
    infoKindVersion,
    eventIds,
    reportDateTime,
    validDateTime,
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
  const seenAreas = new Set<string>();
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
    if (operational && (/[\u0000-\u001f\u007f]/.test(areaName) || /[\u0000-\u001f\u007f]/.test(kindName))) {
      return err("parse", "JMA tsunami bulletin area or kind name carries display controls",
        source, "tsunami-identity-unverified");
    }
    const areaCode = text(item?.Area?.Code);
    // Codes are single-line identity/display text too; like the
    // names above, an operational code carrying controls is an
    // identity hold, while training/test stays as before.
    if (operational && areaCode !== undefined &&
        /[\u0000-\u001f\u007f]/.test(areaCode)) {
      return err("parse", "JMA tsunami bulletin area code carries display controls",
        source, "tsunami-identity-unverified");
    }
    const areaKey = `${areaCode ?? ""}\0${areaName}`;
    if (seenAreas.has(areaKey)) {
      return err(
        "parse",
        `JMA tsunami bulletin duplicated forecast area ${areaName}; ` +
          "refusing to guess which entry is current",
        source,
      );
    }
    seenAreas.add(areaKey);
    const kindCode = text(item?.Category?.Kind?.Code);
    const lastKindName = text(item?.Category?.LastKind?.Name);
    const lastKindCode = text(item?.Category?.LastKind?.Code);
    if (operational && ((kindCode !== undefined &&
        /[\u0000-\u001f\u007f]/.test(kindCode)) ||
        (lastKindCode !== undefined &&
        /[\u0000-\u001f\u007f]/.test(lastKindCode)))) {
      return err("parse", "JMA tsunami bulletin kind code carries display controls",
        source, "tsunami-identity-unverified");
    }
    if (operational && lastKindName !== undefined && /[\u0000-\u001f\u007f]/.test(lastKindName)) {
      return err("parse", "JMA tsunami bulletin last-kind name carries display controls",
        source, "tsunami-identity-unverified");
    }
    const cities: { name: string; code?: string }[] = [];
    for (const c of asArray(item?.Area?.City)) {
      const cityName = text(c?.Name);
      if (!cityName) {
        return err(
          "parse",
          `JMA tsunami bulletin area ${areaName} had a City without a name; ` +
            "refusing to silently drop a municipality",
          source,
        );
      }
      if (operational && /[\u0000-\u001f\u007f]/.test(cityName)) {
        return err("parse", "JMA tsunami bulletin city name carries display controls",
          source, "tsunami-identity-unverified");
      }
      const cityCode = text(c?.Code);
      if (operational && cityCode !== undefined &&
          /[\u0000-\u001f\u007f]/.test(cityCode)) {
        return err("parse", "JMA tsunami bulletin city code carries display controls",
          source, "tsunami-identity-unverified");
      }
      cities.push({ name: cityName, ...(cityCode ? { code: cityCode } : {}) });
    }
    const fh = item?.FirstHeight;
    const arrivalText = fh ? text(fh?.ArrivalTime) : undefined;
    const arrivalTime = operational ? normalizeJmaDateTimePadding(arrivalText) : arrivalText;
    if (operational && arrivalTime !== undefined &&
        /[\u0000-\u001f\u007f]/.test(arrivalTime)) {
      return err("parse", "JMA tsunami bulletin ArrivalTime carries display controls",
        source, "tsunami-identity-unverified");
    }
    if (arrivalTime !== undefined && !parseableDate(arrivalTime)) {
      return err(
        "parse",
        `JMA tsunami bulletin area ${areaName} FirstHeight ArrivalTime ` +
          "is unparseable; refusing to present an unknown arrival time",
        source,
      );
    }
    const mh = item?.MaxHeight;
    const heightEl = mh?.TsunamiHeight;
    const heightValue = text(heightEl);
    const heightDescription =
      typeof heightEl === "object"
        ? text(heightEl?.["@_description"])
        : undefined;
    const heightCondition =
      (typeof heightEl === "object"
        ? text(heightEl?.["@_condition"])
        : undefined) ?? text(mh?.Condition);
    const heightUnit =
      typeof heightEl === "object" ? text(heightEl?.["@_unit"]) : undefined;
    // Numeric height only when every check passes; qualitative
    // wording （巨大/高い/condition=不明）, a non-metre unit, or a
    // non-finite/negative value must never become a number.
    let numericHeight: number | undefined;
    if (
      heightValue !== undefined &&
      heightValue !== "NaN" &&
      heightUnit === "m" &&
      heightCondition !== "不明" &&
      heightDescription !== "巨大" &&
      heightDescription !== "高い"
    ) {
      const n = Number(heightValue);
      if (Number.isFinite(n) && n >= 0) numericHeight = n;
    }
    const firstHeightCondition = text(fh?.Condition);
    const firstHeightRevise = text(fh?.Revise);
    const maxHeightRevise = text(mh?.Revise);
    // Condition/description/revise wording is single-line display
    // text; like the names/codes above, controls in an operational
    // bulletin are an identity hold, training/test stays as before.
    if (operational && [firstHeightCondition, firstHeightRevise, heightDescription,
        heightCondition, maxHeightRevise].some((v) =>
        v !== undefined && /[\u0000-\u001f\u007f]/.test(v))) {
      return err("parse", "JMA tsunami bulletin height wording carries display controls",
        source, "tsunami-identity-unverified");
    }
    bulletin.items.push({
      areaName,
      areaCode,
      ...(cities.length > 0 ? { cities } : {}),
      kindName,
      kindCode,
      grade: gradeFor(kindCode, kindName),
      lastKindName,
      lastKindCode,
      ...(fh
        ? {
            firstHeight: {
              arrivalTime,
              condition: firstHeightCondition,
              revise: firstHeightRevise,
            },
          }
        : {}),
      ...(mh
        ? {
            maxHeight: {
              ...(numericHeight !== undefined
                ? { valueMeters: numericHeight }
                : {}),
              description: heightDescription,
              condition: heightCondition,
              revise: maxHeightRevise,
            },
          }
        : {}),
    });
  }
  return ok(bulletin, { ...source, publishedAt: reportDateTime });
}

function deriveStateFromGrades(grades: TsunamiGrade[]): TsunamiState {
  const set = new Set(grades);
  if (set.has("major-warning") || set.has("warning") || set.has("advisory")) {
    return "active";
  }
  // Unknown must not be hidden behind forecast/cleared/none.
  if (set.has("unknown")) return "unknown";
  if (set.has("forecast")) return "forecast-only";
  if (set.has("cleared") || set.has("none")) return "cleared";
  return "unknown";
}

function deriveState(bulletin: TsunamiBulletin): TsunamiState {
  if (bulletin.infoType === "取消") return "cancelled";
  return deriveStateFromGrades(bulletin.items.map((i) => i.grade));
}

function gradeCountsOf(
  items: TsunamiItem[],
): Partial<Record<TsunamiGrade, number>> {
  const counts: Partial<Record<TsunamiGrade, number>> = {};
  for (const i of items) counts[i.grade] = (counts[i.grade] ?? 0) + 1;
  return counts;
}

export interface GetTsunamiOptions {
  /**
   * Filter by 津波予報区 name (exact or prefix, e.g. 宮城 for 宮城県）
   * or exact area code. Matching several areas is an ambiguous
   * error listing the candidates. An area not named in a bulletin
   * that names areas is an error, never an all-clear for that coast.
   */
  area?: string;
  fetchFn?: FetchFn;
  feedUrl?: string;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

/** Cap on bulletin fetches while skipping 訓練/試験 bulletins. */
const MAX_BULLETIN_FETCHES = 5;

/** Bulletin older than this is flagged stale, in any state. */
const STALE_BULLETIN_MS = 24 * 60 * 60 * 1000;

/**
 * Epoch ms for a feed candidate: entry `updated` first, then the UTC
 * timestamp embedded in the file name (YYYYMMDDHHMMSS_...). Undefined
 * when neither yields a real date.
 */
function candidateEpoch(entry: { updated?: string; link: string }): number | undefined {
  if (entry.updated !== undefined) {
    const ms = Date.parse(entry.updated);
    if (Number.isFinite(ms)) return ms;
  }
  const base = entry.link.split(/[/?#]/).filter(Boolean).pop() ?? "";
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:_|$)/.exec(base);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m.map(Number) as unknown as number[];
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d || dt.getUTCHours() !== h ||
    dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== s
  ) {
    return undefined;
  }
  return ms;
}

/**
 * Canonical state-bearing identity of a bulletin, for comparing
 * same-epoch bulletins (B3). Covers everything that decides the
 * presented state: info type （発表/取消）, report/valid times,
 * event IDs, displayed title/headline, and every forecast area's
 * kind/grade/heights, sorted so item order does not matter.
 * The schema version and municipality lists are handled separately:
 * a VTSE41 copy can legitimately omit the VTSE42 city lists.
 */
function bulletinStateIdentity(b: TsunamiBulletin): string {
  const epochOrNull = (v: string | undefined): number | null =>
    v === undefined ? null : Date.parse(v);
  const items = b.items
    .map((i) => [
      i.areaName,
      i.areaCode ?? null,
      i.kindName,
      i.kindCode ?? null,
      i.grade,
      i.lastKindName ?? null,
      i.lastKindCode ?? null,
      epochOrNull(i.firstHeight?.arrivalTime),
      i.firstHeight?.condition ?? null,
      i.firstHeight?.revise ?? null,
      i.maxHeight?.valueMeters ?? null,
      i.maxHeight?.description ?? null,
      i.maxHeight?.condition ?? null,
      i.maxHeight?.revise ?? null,
    ])
    .sort((a, b2) => JSON.stringify(a).localeCompare(JSON.stringify(b2)));
  return JSON.stringify([
    b.infoType,
    b.title,
    b.headlineText ?? null,
    epochOrNull(b.reportDateTime),
    epochOrNull(b.validDateTime),
    [...b.eventIds].sort(),
    items,
  ]);
}

// Any two copies that name municipalities for the same area must
// agree. Check against every copy seen, not just the preferred one.
function recordBulletinCities(
  bulletin: TsunamiBulletin,
  byArea: Map<string, string>,
): boolean {
  for (const item of bulletin.items) {
    if (!item.cities?.length) continue;
    const area = JSON.stringify([item.areaCode ?? null, item.areaName]);
    const cities = JSON.stringify(item.cities.map(
      (city) => JSON.stringify([city.name, city.code ?? null]),
    ).sort());
    const known = byArea.get(area);
    if (known !== undefined && known !== cities) return false;
    byArea.set(area, cities);
  }
  return true;
}

/**
 * Richness of a bulletin whose state identity already agrees with
 * another: prefer the copy naming more municipalities (VTSE42),
 * then the newer info-kind version. Only chooses which agreeing
 * copy to present; never decides the state itself.
 */
function bulletinRichness(b: TsunamiBulletin): [number, number] {
  const cities = b.items.reduce((n, i) => n + (i.cities?.length ?? 0), 0);
  return [cities, b.infoKindVersion === "1.1_0" ? 1 : 0];
}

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
    if (parsedFeedUrl.username || parsedFeedUrl.password) {
      // Never fetch (or echo) a credential-bearing URL.
      throw new Error("userinfo not allowed");
    }
    feedOrigin = parsedFeedUrl.origin;
  } catch {
    return err("invalid-input", "feedUrl must be an http(s) URL without userinfo");
  }

  const feedRes = await fetchXmlText(feedUrl, fetchFn, options.timeoutMs);
  if (!feedRes.ok) return withErrorSource(feedRes, "気象庁", feedUrl);
  const feed = parseFeed(feedRes.data, feedUrl);
  if (!feed.ok) return feed;

  const feedSource: SourceInfo = {
    name: "気象庁",
    url: feedUrl,
    retrievedAt: new Date().toISOString(),
  };

  // Coverage by epoch, not lexicographic order: offset-bearing
  // timestamps do not sort as strings.
  const dated = feed.data
    .map((e) => ({ updated: e.updated, ms: e.updated ? Date.parse(e.updated) : NaN }))
    .filter((e) => e.updated !== undefined && Number.isFinite(e.ms))
    .sort((a, b) => a.ms - b.ms);
  const feedCoverage = {
    entriesChecked: feed.data.length,
    oldestEntryUpdated: dated[0]?.updated,
    newestEntryUpdated: dated[dated.length - 1]?.updated,
  };

  // A tsunami-titled entry whose link is not a VTSE41/42 bulletin is
  // an anomaly we must not silently skip: it could be the newest
  // warning under an unrecognized file name.
  for (const e of feed.data) {
    if (
      e.title.includes("津波警報・注意報・予報") &&
      !/_VTSE4[12]_/.test(e.link)
    ) {
      return err(
        "parse",
        "JMA feed has a 津波警報・注意報・予報 entry whose link is not a " +
          "VTSE41/VTSE42 bulletin; refusing to silently skip it",
        feedSource,
        "tsunami-entry-link",
      );
    }
  }

  // Newest first by epoch (updated, else file-name timestamp). A
  // candidate with no determinable time is a parse error: ordering
  // guesses could hide a newer warning behind an old all-clear.
  const candidates: { entry: (typeof feed.data)[number]; epoch: number }[] = [];
  for (const entry of feed.data.filter((e) => /_VTSE4[12]_/.test(e.link))) {
    const epoch = candidateEpoch(entry);
    if (epoch === undefined) {
      return err(
        "parse",
        "JMA feed tsunami bulletin entry has no parseable updated time " +
          "and no file-name timestamp; refusing to guess bulletin order",
        feedSource,
        "tsunami-entry-time",
      );
    }
    candidates.push({ entry, epoch });
  }
  candidates.sort(
    (a, b) => b.epoch - a.epoch || b.entry.link.localeCompare(a.entry.link),
  );
  // The same bulletin listed twice at the same epoch is one
  // candidate, not two bulletins that could conflict with each
  // other or consume the fetch cap twice.
  const seenCandidates = new Set<string>();
  const dedupedCandidates = candidates.filter(({ entry, epoch }) => {
    const key = `${epoch}\0${entry.link}`;
    if (seenCandidates.has(key)) return false;
    seenCandidates.add(key);
    return true;
  });
  candidates.length = 0;
  candidates.push(...dedupedCandidates);

  const unresolvedArea = (): TsunamiData["areaFilter"] =>
    areaQuery
      ? {
          query: areaQuery,
          matchedAreas: [],
          state: "unknown" as const,
          gradeCounts: {},
          unresolved: true,
        }
      : undefined;

  let skippedNonOperational = 0;
  let fetches = 0;
  const fetchBulletin = async (
    entry: (typeof feed.data)[number],
  ): Promise<Result<TsunamiBulletin>> => {
    let bulletinUrl: string;
    try {
      const parsedLink = new URL(entry.link, feedUrl);
      if (parsedLink.origin !== feedOrigin) throw new Error("cross-origin");
      if (parsedLink.username || parsedLink.password) {
        throw new Error("userinfo");
      }
      bulletinUrl = parsedLink.toString();
    } catch {
      return err(
        "parse",
        `JMA feed tsunami bulletin link is not on the feed origin (${feedOrigin}) ` +
          "or carries userinfo; refusing to fetch it",
        feedSource,
        "bulletin-link-origin",
      );
    }
    fetches++;
    const bulletinRes = await fetchXmlText(bulletinUrl, fetchFn, options.timeoutMs);
    if (!bulletinRes.ok)
      return withErrorSource(bulletinRes, "気象庁", bulletinUrl);
    return parseTsunamiBulletin(bulletinRes.data, bulletinUrl);
  };
  for (let idx = 0; idx < candidates.length; idx++) {
    const { entry, epoch } = candidates[idx];
    if (fetches >= MAX_BULLETIN_FETCHES) break;
    let parsed = await fetchBulletin(entry);
    if (!parsed.ok) return parsed;
    if (parsed.data.status !== "通常") {
      // Training/test bulletin: never present as real, keep looking
      // for the newest operational one.
      skippedNonOperational++;
      continue;
    }
    // B3: every other bulletin at this same epoch must be checked
    // before this one may be presented. Candidates before idx at
    // this epoch were already fetched and were non-operational
    // (an operational one would have returned or conflicted), so
    // only the ones after idx remain. File-name/feed order must
    // never pick a 解除/取消 over a warning at the same time:
    // agreeing operational bulletins merge, differing ones (or a
    // group the fetch cap cannot cover) are unknown.
    const identity = bulletinStateIdentity(parsed.data);
    const citiesByArea = new Map<string, string>();
    recordBulletinCities(parsed.data, citiesByArea);
    for (let j = idx + 1; j < candidates.length; j++) {
      if (candidates[j].epoch !== epoch) break;
      if (fetches >= MAX_BULLETIN_FETCHES) {
        return err(
          "parse",
          `JMA feed has more tsunami bulletins at the newest time than ` +
            `the ${MAX_BULLETIN_FETCHES}-fetch cap can check; refusing to ` +
            "present one without comparing the rest (state unknown, " +
            "not an all-clear)",
          feedSource,
          "tsunami-same-time-unverifiable",
        );
      }
      const other = await fetchBulletin(candidates[j].entry);
      if (!other.ok) return other;
      if (other.data.status !== "通常") {
        skippedNonOperational++;
        continue;
      }
      if (bulletinStateIdentity(other.data) !== identity ||
          !recordBulletinCities(other.data, citiesByArea)) {
        return err(
          "parse",
          "JMA feed has operational tsunami bulletins at the same " +
            "newest time whose contents differ; their order cannot " +
            "be determined, so the current state is unknown rather " +
            "than whichever a file name or feed order would pick " +
            "(in particular, not a 解除/取消 all-clear)",
          feedSource,
          "tsunami-same-time-conflict",
        );
      }
      const [cities, version] = bulletinRichness(other.data);
      const [keptCities, keptVersion] = bulletinRichness(parsed.data);
      if (cities > keptCities || (cities === keptCities && version > keptVersion)) {
        parsed = other;
      }
    }
    const bulletin = parsed.data;
    const state = deriveState(bulletin);
    const allItems = bulletin.items;
    const data: TsunamiData = {
      state,
      globalState: state,
      hasUnknownGrade: allItems.some((i) => i.grade === "unknown"),
      gradeCounts: gradeCountsOf(allItems),
      bulletin,
      skippedNonOperational,
      feedCoverage,
    };
    if (bulletin.validDateTime) {
      data.expired = Date.parse(bulletin.validDateTime) < Date.now();
    }
    // Stale applies to every state: an old 解除/取消 bulletin in a
    // delayed or stopped feed is not proof of the current state
    // either, so cleared/cancelled get the same freshness caveat as
    // active/forecast/unknown.
    if (
      bulletin.reportDateTime &&
      Date.now() - Date.parse(bulletin.reportDateTime) > STALE_BULLETIN_MS &&
      !(
        bulletin.validDateTime &&
        Date.parse(bulletin.validDateTime) >= Date.now()
      )
    ) {
      data.stale = true;
    }
    if (areaQuery) {
      if (allItems.length === 0) {
        // Cancelled bulletin names no areas: keep the cancelled
        // state and mark the requested coast unjudged instead of
        // erroring the cancellation away.
        data.filteredState = "unknown";
        data.areaFilter = unresolvedArea();
        return ok(data, parsed.source);
      }
      const exact = allItems.filter(
        (i) => i.areaName === areaQuery || i.areaCode === areaQuery,
      );
      const matched =
        exact.length > 0
          ? exact
          : allItems.filter((i) => i.areaName.startsWith(areaQuery));
      if (matched.length === 0) {
        return err(
          "not-found",
          `unknown tsunami forecast area: 「${areaQuery}」に一致する津波予報区が` +
            "最新の津波警報・注意報・予報電文にありません。電文に載っていない" +
            "沿岸は不明であり、津波警報・注意報がないことを意味しません。" +
            "津波予報区名の完全一致・前方一致（例: 宮城県 / 宮城）または" +
            "予報区コードの完全一致で指定してください",
          parsed.source,
          "unknown-tsunami-area",
        );
      }
      if (matched.length > 1) {
        const list = matched
          .map((i) => (i.areaCode ? `${i.areaName}（コード ${i.areaCode}）` : i.areaName))
          .join("、");
        return err(
          "invalid-input",
          `ambiguous tsunami forecast area: 「${areaQuery}」は複数の津波予報区に` +
            `一致します（${list}）。予報区名の完全一致または予報区コードの` +
            "完全一致で1つに絞ってください",
          parsed.source,
          "ambiguous-tsunami-area",
        );
      }
      const filteredState = deriveStateFromGrades(matched.map((i) => i.grade));
      bulletin.items = matched;
      data.filteredState = filteredState;
      data.areaFilter = {
        query: areaQuery,
        matchedAreas: matched.map((i) => ({
          name: i.areaName,
          ...(i.areaCode ? { code: i.areaCode } : {}),
        })),
        state: filteredState,
        gradeCounts: gradeCountsOf(matched),
      };
    }
    return ok(data, parsed.source);
  }

  if (candidates.length > 0 && skippedNonOperational === candidates.length) {
    // Only training/test bulletins in the window: report that
    // explicitly instead of an operational state we do not have.
    const af = unresolvedArea();
    return ok(
      {
        state: "no-bulletin-in-feed",
        globalState: "no-bulletin-in-feed",
        ...(af ? { filteredState: "unknown" as const, areaFilter: af } : {}),
        hasUnknownGrade: false,
        gradeCounts: {},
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
  const af = unresolvedArea();
  return ok(
    {
      state: "no-bulletin-in-feed",
      globalState: "no-bulletin-in-feed",
      ...(af ? { filteredState: "unknown" as const, areaFilter: af } : {}),
      hasUnknownGrade: false,
      gradeCounts: {},
      skippedNonOperational,
      feedCoverage,
    },
    feedSource,
  );
}
