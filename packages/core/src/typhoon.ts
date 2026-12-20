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
import { InvalidXmlCharacterReferenceError, parseBulletinXml, unusedHeadFieldHasValue } from "./xml-text.js";
import { isJmaEditorialOffice, readJmaControlOffices } from "./jma-editorial-office.js";

/**
 * JMA (気象庁) typhoon analysis / track & intensity forecast
 * （台風解析・予報情報（５日予報）, 電文 VPTW60–65) via the PULL-type
 * 防災情報XML feed.
 *
 * Feed choice: the long-term 随時 feed (extra_l.xml, hourly, several
 * days of entries). The official public-bulletin list
 * (xml.kishou.go.jp/xmllist.pdf, 2026-11-18) classifies
 * 台風解析・予報情報（延長予報）電文（新形式） as 随時； the current
 * data-type codes are VPTW60–65 (配信資料に関する仕様 No.11902).
 * VPTI50–52 （全般台風情報） and VPTW40–55 are not in the public list,
 * so they are not fetched; a typhoon-titled feed entry whose link is
 * not VPTW60–65 is a parse error rather than silently skipped.
 *
 * Element structure follows the official 電文解説資料
 * 「台風解析・予報情報（延長予報）XMLの解説」 (JMA, rev. 2021-04-23):
 * Body/MeteorologicalInfos[@type=台風情報]/MeteorologicalInfo with
 * DateTime[@type] = 実況 / 推定１時間後 / 予報X時間後, each holding
 * one Item whose Kind/Property[@Type] blocks are 呼称 (TyphoonNamePart),
 * 階級 (ClassPart), 中心 (CenterPart, with ProbabilityCircle for
 * forecasts) and 風 (WindPart + WarningAreaPart 暴風域/強風域/
 * 暴風警戒域）. No live VPTW bulletin was in the feed when this was
 * implemented (2026-12-10, December); the parser is based on that
 * official specification and its worked examples, not on a captured
 * operational bulletin.
 *
 * One bulletin covers ONE tropical cyclone (EventID = TC number,
 * e.g. TC2610); simultaneous typhoons arrive as separate bulletins
 * (VPTW60, 61, …). Issuance is every 3 hours (observation times
 * 00/03/…/21 JST, published ~50–90 min later, staggered when several
 * cyclones exist).
 *
 * Fail-closed rules:
 * - "No bulletin in the feed" is reported as exactly that
 *   (state "no-bulletin-in-feed"), never as "no typhoon exists":
 *   the PULL feed can be delayed/stopped and its window is finite.
 * - 訓練/試験 bulletins are skipped, never presented as real.
 *   Unrecognized Status / InfoType / InfoKind / InfoKindVersion
 *   (only 1.0_2, the VPTW60–65 H30 schema) is a parse error.
 * - 取消 (InfoType="取消") withdraws that cyclone's bulletin: it is
 *   counted as cancelled and the older bulletin is NOT resurrected.
 * - Operational identity is official-form only: EventID is "TC" +
 *   2-digit year + 2-digit TC number and Serial is n(1..) (JMA
 *   head/control operation table, row 10). A missing, duplicated,
 *   non-scalar or malformed identity is a parse error: a 取消 whose
 *   cyclone cannot be identified must not leave the older bulletin
 *   standing as current, and an unidentified 発表/訂正 must not be
 *   grouped by guesswork. Training/test bulletins keep their
 *   synthetic identifiers (they are skipped, never presented).
 * - A final bulletin whose Remark says 台風消滅… /
 *   台風発生の可能性が小さくなった is kept but flagged `ended`;
 *   it is never counted as an active typhoon, and its (possibly
 *   omitted) centre/wind fields stay absent rather than fabricated.
 * - Freshness: evaluate each bulletin against the current time. When
 *   older than 6h, retain identification and publication time separately
 *   from current results; never present an old track as current.
 * - Numbers are kept only when present, finite and in the official
 *   value range, in the metric unit (km, km/h, m/s, hPa); the
 *   duplicate knot/nautical-mile expressions are not converted.
 *   Qualitative movement (condition ゆっくり/ほとんど停滞/不定） is
 *   preserved as text, never turned into a number. A present but
 *   malformed centre coordinate / pressure / radius is a parse
 *   error, not a silently dropped field.
 * - The forecast circle is the 70%-probability circle for the centre
 *   position, NOT the size of the typhoon; 暴風警戒域 is likewise an
 *   official warning area. Neither is used here to assert that a
 *   place will or will not enter the storm area.
 */

export const JMA_EXTRA_LONG_FEED_URL =
  "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";

/** One axis of a wind / warning area (direction + radius). */
export interface TyphoonAreaAxis {
  /** 8方位漢字 direction, e.g. 南東. Absent when condition is 全域. */
  direction?: string;
  /** e.g. 全域 (all directions) when no single direction is given. */
  condition?: string;
  /** Radius in km. Absent when condition is なし (no such area). */
  radiusKm?: number;
  /** Radius condition verbatim, e.g. なし. */
  radiusCondition?: string;
}

/** 暴風域 / 強風域 (analysis) or 暴風警戒域 (forecast). */
export interface TyphoonWindArea {
  /** 暴風域 / 強風域 / 暴風警戒域 verbatim from the bulletin. */
  type: string;
  axes: TyphoonAreaAxis[];
}

/** Analysis （実況） or 1-hour estimate （推定１時間後） point. */
export interface TyphoonAnalysisPoint {
  /** ISO 8601 valid (observation/estimate) time. */
  validTime: string;
  /** 熱帯擾乱種類 verbatim, e.g. 台風(TY) / 熱帯低気圧(TD). */
  cycloneClass?: string;
  /** 大きさ階級 verbatim, e.g. 大型 / 超大型. */
  sizeClass?: string;
  /** 強さ階級 verbatim, e.g. 強い / 非常に強い / 猛烈な. */
  intensityClass?: string;
  /** Centre latitude/longitude in degrees, when the bulletin gives it. */
  center?: { lat: number; lon: number };
  /** Centre-position accuracy condition: 正確 / ほぼ正確 / 不確実. */
  centerCondition?: string;
  /** 存在域 verbatim, e.g. 与論島の西北西約80km. */
  location?: string;
  /** 移動方向 verbatim (16方位漢字）, absent when 不定. */
  movementDirection?: string;
  /** Movement condition verbatim, e.g. 不定. */
  movementDirectionCondition?: string;
  /** 移動速度 in km/h, absent when qualitative （ゆっくり等）. */
  movementSpeedKmh?: number;
  /** Movement-speed condition verbatim, e.g. ゆっくり / ほとんど停滞. */
  movementSpeedCondition?: string;
  /** 中心気圧 in hPa. */
  centralPressureHpa?: number;
  /** 最大風速 in m/s (0 is an official value for weak TD/LOW). */
  maxWindSpeedMs?: number;
  /** 最大風速 condition verbatim, e.g. 中心付近 / なし. */
  maxWindSpeedCondition?: string;
  /** 最大瞬間風速 in m/s. */
  maxGustSpeedMs?: number;
  /** 暴風域 / 強風域 present in the bulletin. */
  windAreas: TyphoonWindArea[];
}

/** One forecast point （予報X時間後）: forecast circle + intensity. */
export interface TyphoonForecastPoint {
  /** ISO 8601 valid time of this forecast. */
  validTime: string;
  /** Forecast lead time in hours (X of 予報X時間後）. */
  forecastHours: number;
  cycloneClass?: string;
  intensityClass?: string;
  /** Forecast-circle centre (70% probability circle), when given. */
  center?: { lat: number; lon: number };
  /** Forecast-circle radius in km (centre-in-circle probability 70%). */
  forecastCircleRadiusKm?: number;
  location?: string;
  movementDirection?: string;
  movementDirectionCondition?: string;
  movementSpeedKmh?: number;
  movementSpeedCondition?: string;
  centralPressureHpa?: number;
  maxWindSpeedMs?: number;
  maxWindSpeedCondition?: string;
  maxGustSpeedMs?: number;
  /** 暴風警戒域 when present (absent does not mean no storm risk). */
  stormWarningArea?: TyphoonWindArea;
}

/** One VPTW60–65 bulletin = one tropical cyclone. */
export interface TyphoonBulletin {
  /** Head title verbatim: 台風解析・予報情報. */
  title: string;
  /** Control status: 通常 / 訓練 / 試験. */
  status: string;
  /** 発表 / 訂正 / 取消. */
  infoType: string;
  infoKindVersion?: string;
  /** TC number, e.g. TC2610. */
  eventId?: string;
  /** 情報番号 (serial within this cyclone's series). */
  serial?: string;
  /** ISO 8601 official publication time. */
  reportDateTime?: string;
  /** ISO 8601 analysis base time （基点時刻）. */
  targetDateTime?: string;
  /** 台風の呼名 (Latin), e.g. MORAKOT. Absent for unnamed TDs. */
  name?: string;
  /** 台風の呼名 (kana). */
  nameKana?: string;
  /** 台風番号 as printed, e.g. 2610 (YYNN). Absent before naming. */
  number?: string;
  /** 注意事項・付加事項 verbatim, e.g. 台風発生 / 台風消滅（温帯低気圧化）. */
  remark?: string;
  /** True when the remark reports dissipation （消滅 / 発生可能性低下）. */
  ended: boolean;
  /**
   * True when ReportDateTime is more than 6h old (two missed
   * 3-hourly issuance cycles): presenters must caveat freshness.
   * False/absent never proves the bulletin is the latest issued.
   */
  stale?: boolean;
  /** 実況 analysis. Absent only for 取消 bulletins. */
  analysis?: TyphoonAnalysisPoint;
  /** 推定１時間後 estimate, when the bulletin carries one. */
  estimated1h?: TyphoonAnalysisPoint;
  /** Forecast points in bulletin order (ascending lead time). */
  forecasts: TyphoonForecastPoint[];
}

/**
 * Feed-level state. "no-bulletin-in-feed" and "cancelled" are
 * explicitly NOT "no typhoon exists / no approach".
 */
export type TyphoonsState =
  | "bulletins-in-feed" // ≥1 non-cancellation bulletin, including stale-only results
  | "cancelled" // only cancellation(s) for the newest cyclone(s)
  | "unverified" // only contradictory latest reports; not an absence
  | "no-bulletin-in-feed"; // no VPTW60–65 in the long-term feed window

export type StaleTyphoonBulletin = Pick<
  TyphoonBulletin,
  "eventId" | "number" | "reportDateTime" | "ended"
>;

export interface TyphoonOrderExclusion {
  eventId?: string;
  reportDateTime: string;
  reason: "cancelled" | "conflict";
  sourceUrls: string[];
}

export interface TyphoonsData {
  /** Evidence for ordering only, never an active/ended assertion. */
  orderExclusions?: TyphoonOrderExclusion[];
  state: TyphoonsState;
  /** Current bulletins, newest first. Ended ones are flagged. */
  typhoons: TyphoonBulletin[];
  /** Bulletins in `typhoons` that are not flagged ended. */
  activeCount: number;
  /** Bulletins in `typhoons` flagged ended （消滅等）. */
  endedCount: number;
  /** Cyclones whose newest bulletin is a 取消 (not in `typhoons`). */
  cancelledCount: number;
  /** Older bulletins, without positions or forecasts. */
  staleBulletins: StaleTyphoonBulletin[];
  /** True if all non-cancellation bulletins are stale (>6h old). */
  stale?: boolean;
  /** Non-operational （訓練/試験） bulletins skipped while searching. */
  skippedNonOperational: number;
  /** Feed window actually inspected (entry updated times). */
  feedCoverage: {
    entriesChecked: number;
    oldestEntryUpdated?: string;
    newestEntryUpdated?: string;
    /** Number of typhoon bulletins fetched (not the number of feed entries scanned). */
    bulletinsFetched: number;
    /** VPTW slots whose candidate order or coverage cannot be verified. */
    uncheckedSlots: string[];
    /** Unread tied peers in one slot: no proven cyclone or publication time. */
    orderingGapSlots?: string[];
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

function attr(v: unknown, name: string): string | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  return text((v as Record<string, unknown>)[`@_${name}`]);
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

/** "+27.4+127.7/" → {lat, lon}; undefined when malformed/out of range. */
function parseCoordinate(v: string | undefined): { lat: number; lon: number } | undefined {
  if (v === undefined) return undefined;
  const m = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)\/$/.exec(v.trim());
  if (!m) return undefined;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return undefined;
  return { lat, lon };
}

/**
 * Numeric element value in one exact unit. Returns:
 * - { value } for a finite in-range number,
 * - { absent: true } when the element is missing/empty (qualitative),
 * - { invalid: true } when present but malformed/out of range.
 * Elements in other units (duplicate knot/海里 expressions) are
 * ignored, never converted.
 */
function numericInUnit(
  elements: unknown[],
  type: string,
  unit: string,
  min: number,
  max: number,
): { value?: number; condition?: string; absent?: boolean; invalid?: boolean } {
  const el = elements.find(
    (e) => attr(e, "type") === type && attr(e, "unit") === unit,
  );
  if (el === undefined) return { absent: true };
  const condition = attr(el, "condition");
  const raw = text(el);
  if (raw === undefined) return { absent: true, condition };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return { invalid: true, condition };
  return { value: n, condition };
}

function parseWindArea(part: any): TyphoonWindArea | undefined {
  const type = attr(part, "type");
  if (!type) return undefined;
  const axes: TyphoonAreaAxis[] = [];
  for (const axis of asArray(part?.Circle?.Axes?.Axis)) {
    const directionEl = axis?.Direction;
    const radius = numericInUnit(asArray(axis?.Radius), "半径", "km", 0, 3000);
    if (radius.invalid) return undefined;
    axes.push({
      ...(text(directionEl) ? { direction: text(directionEl) } : {}),
      ...(attr(directionEl, "condition")
        ? { condition: attr(directionEl, "condition") }
        : {}),
      ...(radius.value !== undefined ? { radiusKm: radius.value } : {}),
      ...(radius.condition ? { radiusCondition: radius.condition } : {}),
    });
  }
  return { type, axes };
}

/**
 * Parse one 台風解析・予報情報（５日予報） bulletin (VPTW60–65) XML.
 * Exported for tests. A 取消 bulletin parses with no analysis and
 * empty forecasts — callers must not read that as "no typhoon".
 */
export function parseTyphoonBulletin(
  xml: string,
  sourceUrl: string,
): Result<TyphoonBulletin> {
  const source: SourceInfo = {
    name: "気象庁",
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  const fail = (message: string, code?: string) =>
    err<TyphoonBulletin>("parse", message, source, code);
  if (XMLValidator.validate(xml) !== true || /<!DOCTYPE|<!ENTITY/u.test(xml)) {
    return fail("JMA typhoon bulletin XML is malformed or declares a DTD",
      "typhoon-identity-unverified");
  }
  let doc: any;
  try {
    doc = parseBulletinXml(parser, xml);
  } catch (e) {
    // The qualified Control reader already rejected these references.
    // Keep the identity hold so an older bulletin cannot release a clearance.
    if (e instanceof InvalidXmlCharacterReferenceError) {
      return fail("JMA typhoon bulletin has an invalid XML character reference", "typhoon-identity-unverified");
    }
    return fail(`failed to parse JMA typhoon bulletin XML: ${(e as Error).message}`);
  }
  const report = doc?.Report;
  if (!report) return fail("JMA typhoon bulletin had no Report element");
  const status = report?.Control?.Status;
  const offices = readJmaControlOffices(xml, "meteorology1");
  if (!offices.status || offices.status !== status ||
      (status === "通常" && !offices.headerQualified)) {
    return fail("JMA typhoon bulletin Control/Status or operational " +
      "header namespaces are unverified", "typhoon-identity-unverified");
  }
  // If operational status is unknown, this document may be a withdrawal.
  // A recognized drill/test cannot invalidate the operational series.
  const identityHold = status === "訓練" || status === "試験"
    ? undefined : "typhoon-identity-unverified";
  const infoKind = scalarText(report?.Head?.InfoKind);
  if (infoKind !== "台風解析・予報情報（５日予報）") {
    return fail(
      "JMA bulletin InfoKind is not one scalar 台風解析・予報情報（５日予報）; " +
        "refusing to present another bulletin type as typhoon information",
      identityHold,
    );
  }
  const infoType = report?.Head?.InfoType;
  if (typeof status !== "string" || status === "") {
    return fail(
      "JMA typhoon bulletin needs one scalar Control/Status; " +
        "cannot tell operational from training",
      "typhoon-identity-unverified",
    );
  }
  if (!["通常", "訓練", "試験"].includes(status)) {
    return fail(
      "JMA typhoon bulletin Control/Status is not 通常/訓練/試験; " +
        "refusing to guess whether it is operational",
      "typhoon-identity-unverified",
    );
  }
  if (typeof infoType !== "string" || !["発表", "訂正", "取消"].includes(infoType)) {
    return fail(
      "JMA typhoon bulletin needs one scalar InfoType of 発表/訂正/取消; " +
        "refusing to guess issuance vs cancellation",
      status === "通常" ? "typhoon-identity-unverified" : undefined,
    );
  }
  // Preserve prior parsing of recognized training/test bulletins
  // so their synthetic identifiers do not mask operational ones.
  const operational = status === "通常";
  // JMA row 10: the 5-day bulletin has one office, 気象庁本庁.
  // A rejection must not imply that an existing cyclone has ended.
  if (operational && !isJmaEditorialOffice(offices.editorial)) {
    return fail(
      "JMA typhoon bulletin Control/EditorialOffice is not one " +
        "verified editorial office; refusing to group or cancel a cyclone " +
        "whose issuing identity is unproven",
      "typhoon-identity-unverified",
    );
  }
  // The operation table and a sample use different publisher spellings.
  // Require qualified text without an allowlist. PublishingOffice is
  // an XML list, so ordinary XML list whitespace is valid.
  if (operational && !offices.publishing) {
    return fail(
      "JMA typhoon bulletin Control/PublishingOffice is not one " +
        "non-empty qualified scalar; refusing to group or cancel a cyclone " +
        "whose issuing identity is unproven",
      "typhoon-identity-unverified",
    );
  }
  const rawEventId = report?.Head?.EventID;
  const rawSerial = report?.Head?.Serial;
  if (
    operational &&
    (typeof rawEventId !== "string" || !/^TC\d{4}$/.test(rawEventId))
  ) {
    return fail(
      "JMA typhoon bulletin EventID is not TC + 2-digit year + " +
        "2-digit TC number; refusing to group or cancel a cyclone " +
        "whose identity is not the official form",
      "typhoon-identity-unverified",
    );
  }
  if (
    operational &&
    (typeof rawSerial !== "string" || !/^[1-9]\d*$/.test(rawSerial))
  ) {
    return fail(
      "JMA typhoon bulletin Serial is not a positive integer " +
        "(official n(1..)); refusing to accept an unidentified revision",
      "typhoon-identity-unverified",
    );
  }
  // The operation table leaves ValidDateTime unused for typhoon
  // bulletins; a valued, duplicated, or non-scalar one is an expiry
  // this parser would silently ignore while presenting the cyclone
  // as current. Omission is normal; one empty element remains compatible.
  // Training/test bulletins keep their prior parsing, as with EventID/Serial.
  if (operational && unusedHeadFieldHasValue(report?.Head?.ValidDateTime)) {
    return fail(
      "JMA typhoon bulletin carries a ValidDateTime; the official " +
        "operation table leaves it unused for this bulletin",
      "typhoon-identity-unverified",
    );
  }
  // TargetDuration IS used here (the forecast period, e.g. PT120H
  // for the 5-day bulletin) and stays accepted as before; only
  // TargetDTDubious is unused for typhoon bulletins.
  if (operational && unusedHeadFieldHasValue(report?.Head?.TargetDTDubious)) {
    return fail(
      "JMA typhoon bulletin carries a TargetDTDubious; the official " +
        "operation table leaves it unused for this bulletin",
      "typhoon-identity-unverified",
    );
  }
  const infoKindVersion = report?.Head?.InfoKindVersion;
  if (infoKindVersion !== "1.0_2") {
    return fail(
      "JMA typhoon bulletin needs one scalar InfoKindVersion of 1.0_2; " +
        "refusing to parse an unknown bulletin schema as typhoon information",
      operational ? "typhoon-identity-unverified" : undefined,
    );
  }
  const title = scalarText(report?.Head?.Title);
  // Title and the typhoon name part are single-line display/identity
  // text; XML still permits tab/newline inside them. A cancellation
  // carrying one fails with the same identity hold as a missing
  // title, never as a presented cancellation.
  if (!title) return fail("JMA typhoon bulletin needs one scalar Head/Title", identityHold);
  if (operational && /[\u0000-\u001f\u007f]/.test(title)) {
    return fail("JMA typhoon bulletin title carries display controls", identityHold);
  }
  const rawReportDateTime = scalarText(report?.Head?.ReportDateTime);
  const reportDateTime = operational ? normalizeJmaDateTimePadding(rawReportDateTime) : rawReportDateTime;
  // Display/identity clocks accept legal XML boundary whitespace.
  // Remaining controls in an operational bulletin keep
  // the identity hold, training/test stays as before. An empty
  // Target element and the XSI-nil target stay as before.
  if (operational && reportDateTime !== undefined &&
      /[\u0000-\u001f\u007f]/.test(reportDateTime)) {
    return fail("JMA typhoon bulletin ReportDateTime carries display controls", identityHold);
  }
  if (!parseableDate(reportDateTime)) {
    return fail(
      "JMA typhoon bulletin ReportDateTime is missing or unparseable; " +
        "refusing to present a bulletin of unknown freshness",
      identityHold,
    );
  }
  // Optional clock: an empty element stays absent, but a present
  // non-scalar or unparseable value is corrupt, not "no target".
  const rawTargetDateTime = report?.Head?.TargetDateTime;
  const targetText = scalarText(rawTargetDateTime);
  const targetDateTime = operational ? normalizeJmaDateTimePadding(targetText) : targetText;
  if (operational && targetDateTime !== undefined &&
      /[\u0000-\u001f\u007f]/.test(targetDateTime)) {
    return fail("JMA typhoon bulletin TargetDateTime carries display controls", identityHold);
  }
  if (rawTargetDateTime !== undefined && rawTargetDateTime !== "" &&
      !parseableDate(targetDateTime) && !isJmaNilTargetDateTime(xml, rawTargetDateTime)) {
    return fail("JMA typhoon bulletin TargetDateTime is unparseable", identityHold);
  }
  const bulletin: TyphoonBulletin = {
    title,
    status,
    infoType,
    infoKindVersion,
    eventId: operational ? (rawEventId as string) : text(rawEventId),
    serial: operational ? (rawSerial as string) : text(rawSerial),
    reportDateTime,
    targetDateTime,
    ended: false,
    forecasts: [],
  };
  if (infoType === "取消") {
    return ok(bulletin, { ...source, publishedAt: reportDateTime });
  }

  const infos = asArray(report?.Body?.MeteorologicalInfos).filter(
    (i) => attr(i, "type") === "台風情報",
  );
  if (infos.length !== 1) {
    return fail(
      `JMA typhoon bulletin had ${infos.length} MeteorologicalInfos[@type=台風情報] blocks; ` +
        "refusing to guess which one is the typhoon analysis/forecast",
    );
  }
  const seenTypes = new Set<string>();
  for (const info of asArray(infos[0]?.MeteorologicalInfo)) {
    const dateTimeEl = info?.DateTime;
    const rawType = attr(dateTimeEl, "type");
    const validText = text(dateTimeEl);
    const validTime = operational ? normalizeJmaDateTimePadding(validText) : validText;
    if (operational && validTime !== undefined &&
        /[\u0000-\u001f\u007f]/.test(validTime)) {
      return fail("JMA typhoon bulletin MeteorologicalInfo DateTime carries display controls", identityHold);
    }
    if (!rawType || !parseableDate(validTime)) {
      return fail(
        "JMA typhoon bulletin MeteorologicalInfo lacked a typed, parseable DateTime; " +
          "refusing to guess whether it is analysis or forecast",
      );
    }
    // Official type strings contain spacing variants （推定 １時間後）.
    const type = rawType.replace(/[０-９]/g, (digit) => digit.normalize("NFKC")).replace(/[\s　]+/g, "");
    if (seenTypes.has(type)) {
      return fail(`JMA typhoon bulletin duplicated MeteorologicalInfo type ${rawType}`);
    }
    seenTypes.add(type);
    const forecastMatch = /^(?:延長)?予報(\d+)時間後$/.exec(type);
    if (type !== "実況" && type !== "推定1時間後" && !forecastMatch) {
      return fail(
        `JMA typhoon bulletin MeteorologicalInfo type is unrecognized (got: ${rawType}); ` +
          "refusing to guess its meaning",
      );
    }
    const items = asArray(info?.Item);
    if (items.length !== 1) {
      return fail(
        `JMA typhoon bulletin ${rawType} had ${items.length} Item elements; ` +
          "refusing to guess which cyclone they describe",
      );
    }
    // Kind/Property blocks keyed by Property/Type （呼称/階級/中心/風）.
    const props = new Map<string, any>();
    for (const kind of asArray(items[0]?.Kind)) {
      for (const prop of asArray(kind?.Property)) {
        const propType = text(prop?.Type);
        if (!propType) {
          return fail("JMA typhoon bulletin Kind/Property had no Type");
        }
        if (props.has(propType)) {
          return fail(`JMA typhoon bulletin duplicated Property type ${propType}`);
        }
        props.set(propType, prop);
      }
    }
    for (const propType of props.keys()) {
      if (!["呼称", "階級", "中心", "風"].includes(propType)) {
        return fail(
          `JMA typhoon bulletin Property type is unrecognized (got: ${propType}); ` +
            "refusing to parse an unknown schema extension silently",
        );
      }
    }

    if (type === "実況") {
      const namePart = props.get("呼称")?.TyphoonNamePart;
      bulletin.name = text(namePart?.Name);
      bulletin.nameKana = text(namePart?.NameKana);
      bulletin.number = text(namePart?.Number);
      if (operational && [bulletin.name, bulletin.nameKana, bulletin.number].some(
        (v) => v !== undefined && /[\u0000-\u001f\u007f]/.test(v))) {
        return fail("JMA typhoon bulletin name part carries display controls", identityHold);
      }
      bulletin.remark = text(namePart?.Remark);
      bulletin.ended =
        bulletin.remark !== undefined &&
        (bulletin.remark.startsWith("台風消滅") ||
          bulletin.remark === "台風発生の可能性が小さくなった");
    }

    const classPart = props.get("階級")?.ClassPart;
    const centerPart = props.get("中心")?.CenterPart;
    const windProp = props.get("風");
    const windPart = windProp?.WindPart;
    const windSpeeds = asArray(windPart?.WindSpeed);
    const maxWind = numericInUnit(windSpeeds, "最大風速", "m/s", 0, 155);
    const maxGust = numericInUnit(windSpeeds, "最大瞬間風速", "m/s", 0, 155);
    if (maxWind.invalid || maxGust.invalid) {
      return fail(`JMA typhoon bulletin ${rawType} had a malformed wind speed`);
    }
    const directionEl = centerPart?.Direction;
    const speed = numericInUnit(asArray(centerPart?.Speed), "移動速度", "km/h", 0, 190);
    if (speed.invalid) {
      return fail(`JMA typhoon bulletin ${rawType} had a malformed movement speed`);
    }
    const pressure = numericInUnit(
      asArray(centerPart?.Pressure),
      "中心気圧",
      "hPa",
      800,
      1100,
    );
    if (pressure.invalid) {
      return fail(`JMA typhoon bulletin ${rawType} had a malformed central pressure`);
    }
    const common = {
      validTime: validTime as string,
      cycloneClass: text(classPart?.TyphoonClass),
      intensityClass: text(classPart?.IntensityClass),
      location: text(centerPart?.Location),
      movementDirection: text(directionEl),
      movementDirectionCondition: attr(directionEl, "condition"),
      ...(speed.value !== undefined ? { movementSpeedKmh: speed.value } : {}),
      ...(speed.condition ? { movementSpeedCondition: speed.condition } : {}),
      ...(pressure.value !== undefined
        ? { centralPressureHpa: pressure.value }
        : {}),
      ...(maxWind.value !== undefined ? { maxWindSpeedMs: maxWind.value } : {}),
      ...(maxWind.condition
        ? { maxWindSpeedCondition: maxWind.condition }
        : {}),
      ...(maxGust.value !== undefined ? { maxGustSpeedMs: maxGust.value } : {}),
    };
    // Class/location/direction/condition wording is single-line
    // display text; like the title/name part above, controls in an
    // operational bulletin keep the identity hold, while
    // training/test stays as before.
    if (operational && [common.cycloneClass, common.intensityClass, common.location,
        common.movementDirection, common.movementDirectionCondition,
        speed.condition, maxWind.condition].some((v) =>
        v !== undefined && /[\u0000-\u001f\u007f]/.test(v))) {
      return fail(
        `JMA typhoon bulletin ${rawType} point wording carries display controls`,
        identityHold,
      );
    }

    if (forecastMatch) {
      const circle = centerPart?.ProbabilityCircle;
      const basePoint = asArray(circle?.BasePoint).find(
        (b) => attr(b, "type") === "中心位置（度）",
      );
      let center: { lat: number; lon: number } | undefined;
      if (basePoint !== undefined) {
        center = parseCoordinate(text(basePoint));
        if (!center) {
          return fail(
            `JMA typhoon bulletin ${rawType} forecast-circle centre was malformed`,
          );
        }
      }
      let radiusKm: number | undefined;
      for (const axis of asArray(circle?.Axes?.Axis)) {
        const r = numericInUnit(
          asArray(axis?.Radius),
          "７０パーセント確率半径",
          "km",
          0,
          3000,
        );
        if (r.invalid) {
          return fail(
            `JMA typhoon bulletin ${rawType} forecast-circle radius was malformed`,
          );
        }
        if (r.value !== undefined) radiusKm = r.value;
      }
      let stormWarningArea: TyphoonWindArea | undefined;
      for (const part of asArray(windProp?.WarningAreaPart)) {
        if (attr(part, "type") !== "暴風警戒域") {
          return fail(
            `JMA typhoon bulletin ${rawType} had an unexpected warning area ` +
              `(got: ${attr(part, "type") ?? "none"})`,
          );
        }
        stormWarningArea = parseWindArea(part);
        if (!stormWarningArea) {
          return fail(
            `JMA typhoon bulletin ${rawType} 暴風警戒域 was malformed`,
          );
        }
      }
      bulletin.forecasts.push({
        ...common,
        forecastHours: Number(forecastMatch[1]),
        ...(center ? { center } : {}),
        ...(radiusKm !== undefined ? { forecastCircleRadiusKm: radiusKm } : {}),
        ...(stormWarningArea ? { stormWarningArea } : {}),
      });
    } else {
      const coordinateEl = asArray(centerPart?.Coordinate).find(
        (c) => attr(c, "type") === "中心位置（度）",
      );
      let center: { lat: number; lon: number } | undefined;
      if (coordinateEl !== undefined && text(coordinateEl) !== undefined) {
        center = parseCoordinate(text(coordinateEl));
        if (!center) {
          return fail(`JMA typhoon bulletin ${rawType} centre was malformed`);
        }
      }
      const windAreas: TyphoonWindArea[] = [];
      for (const part of asArray(windProp?.WarningAreaPart)) {
        const areaType = attr(part, "type");
        if (areaType !== "暴風域" && areaType !== "強風域") {
          return fail(
            `JMA typhoon bulletin ${rawType} had an unexpected warning area ` +
              `(got: ${areaType ?? "none"})`,
          );
        }
        const area = parseWindArea(part);
        if (!area) {
          return fail(`JMA typhoon bulletin ${rawType} ${areaType} was malformed`);
        }
        windAreas.push(area);
      }
      const sizeClass = text(classPart?.AreaClass);
      const centerCondition = attr(coordinateEl, "condition");
      if (operational && [sizeClass, centerCondition].some((v) =>
          v !== undefined && /[\u0000-\u001f\u007f]/.test(v))) {
        return fail(
          `JMA typhoon bulletin ${rawType} point wording carries display controls`,
          identityHold,
        );
      }
      const point: TyphoonAnalysisPoint = {
        ...common,
        sizeClass,
        ...(center ? { center } : {}),
        ...(centerCondition ? { centerCondition } : {}),
        windAreas,
      };
      if (type === "実況") bulletin.analysis = point;
      else bulletin.estimated1h = point;
    }
  }
  if (!bulletin.analysis) {
    return fail(
      "JMA typhoon bulletin (not a cancellation) had no 実況 analysis; " +
        "refusing to present forecasts without an analysis",
    );
  }
  bulletin.forecasts.sort((a, b) => a.forecastHours - b.forecastHours);
  return ok(bulletin, { ...source, publishedAt: reportDateTime });
}

export interface GetTyphoonsOptions {
  fetchFn?: FetchFn;
  feedUrl?: string;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

/** Cap on bulletin fetches (≤6 code slots + training-skip retries). */
const MAX_BULLETIN_FETCHES = 12;

/** Older than this (two missed 3-hourly cycles) ⇒ stale. */
const STALE_BULLETIN_MS = 6 * 60 * 60 * 1000;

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
 * Fetch the current JMA typhoon analysis/forecast bulletins from the
 * long-term 随時 feed. See the module comment for the fail-closed
 * semantics: no bulletin in the feed, a cancellation, an ended
 * cyclone and a stale bulletin are all reported as such, never as
 * "no typhoon / no approach".
 */
export async function getTyphoons(
  options: GetTyphoonsOptions = {},
): Promise<Result<TyphoonsData>> {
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
  const fetchFn = options.fetchFn ?? fetch;
  const feedUrl = options.feedUrl ?? JMA_EXTRA_LONG_FEED_URL;
  let feedOrigin: string;
  try {
    const parsedFeedUrl = new URL(feedUrl);
    if (parsedFeedUrl.protocol !== "https:" && parsedFeedUrl.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    if (parsedFeedUrl.username || parsedFeedUrl.password) {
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
  const dated = feed.data
    .map((e) => ({ updated: e.updated, ms: e.updated ? Date.parse(e.updated) : NaN }))
    .filter((e) => e.updated !== undefined && Number.isFinite(e.ms))
    .sort((a, b) => a.ms - b.ms);
  const feedCoverage: TyphoonsData["feedCoverage"] = {
    entriesChecked: feed.data.length,
    oldestEntryUpdated: dated[0]?.updated,
    newestEntryUpdated: dated[dated.length - 1]?.updated,
    bulletinsFetched: 0,
    uncheckedSlots: [],
  };
  const empty = (
    state: TyphoonsState,
    extra: Partial<TyphoonsData> = {},
  ): TyphoonsData => ({
    state,
    typhoons: [],
    activeCount: 0,
    endedCount: 0,
    cancelledCount: 0,
    staleBulletins: [],
    skippedNonOperational: 0,
    feedCoverage,
    ...extra,
  });

  // A typhoon-titled entry whose link is not VPTW60–65 is an anomaly
  // (e.g. an older-format bulletin) we must not silently skip.
  for (const e of feed.data) {
    if (e.title.includes("台風解析・予報情報") && !/_VPTW6[0-5]_/.test(e.link)) {
      return err(
        "parse",
        "JMA feed has a 台風解析・予報情報 entry whose link is not a " +
          "VPTW60–65 bulletin; refusing to silently skip it",
        feedSource,
        "typhoon-entry-link",
      );
    }
  }

  // Candidates newest first, grouped by code slot (60–65): each slot
  // carries one cyclone at a time, so the newest bulletin per slot is
  // that cyclone's current state. Fetching only the globally newest
  // few could miss a second cyclone whose bulletin is older than
  // several updates of the first.
  const bySlot = new Map<string, { entry: (typeof feed.data)[number]; epoch: number }[]>();
  for (const entry of feed.data.filter((e) => /_VPTW6[0-5]_/.test(e.link))) {
    const epoch = candidateEpoch(entry);
    if (epoch === undefined) {
      return err(
        "parse",
        "JMA feed typhoon bulletin entry has no parseable updated time " +
          "and no file-name timestamp; refusing to guess bulletin order",
        feedSource,
        "typhoon-entry-time",
      );
    }
    const slot = /_VPTW(6[0-5])_/.exec(entry.link)?.[1] as string;
    const list = bySlot.get(slot) ?? [];
    // Identical feed links are one candidate, not evidence of a tie.
    const duplicate = list.findIndex((c) => c.entry.link === entry.link);
    if (duplicate < 0) list.push({ entry, epoch });
    else if (epoch > list[duplicate].epoch) list[duplicate] = { entry, epoch };
    bySlot.set(slot, list);
  }
  if (bySlot.size === 0) {
    return ok(empty("no-bulletin-in-feed"), feedSource);
  }
  for (const list of bySlot.values()) {
    list.sort((a, b) => b.epoch - a.epoch || b.entry.link.localeCompare(a.entry.link));
  }

  let skippedNonOperational = 0;
  let fetches = 0;
  const operational: { slot: string; bulletin: TyphoonBulletin; source: SourceInfo }[] = [];
  const unverifiedSlots = new Set<string>();
  const orderingGapSlots = new Set<string>();
  // Round-robin by recency within each slot: first the newest of
  // every slot, then (only where that was 訓練/試験） the next one.
  const resolvedSlots = new Set<string>();
  const fetchedPerSlot = new Map<string, number>();
  for (let depth = 0; resolvedSlots.size < bySlot.size; depth++) {
    const round = [...bySlot.entries()]
      .filter(([slot, list]) => !resolvedSlots.has(slot) && list[depth] !== undefined)
      .map(([slot, list]) => ({ slot, ...list[depth] }))
      .sort((a, b) => b.epoch - a.epoch);
    if (round.length === 0 || fetches >= MAX_BULLETIN_FETCHES) break;
    for (const { slot, entry, epoch } of round) {
      if (fetches >= MAX_BULLETIN_FETCHES) break;
      // A different URL at the same newest feed epoch is not ordered
      // by its filename. Do not publish either from this slot without
      // positive proof; continue reading unaffected slots.
      if (bySlot.get(slot)?.[depth + 1]?.epoch === epoch) {
        unverifiedSlots.add(slot);
        orderingGapSlots.add(slot);
        resolvedSlots.add(slot);
        continue;
      }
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
          `JMA feed typhoon bulletin link is not on the feed origin (${feedOrigin}) ` +
            "or carries userinfo; refusing to fetch it",
          feedSource,
          "bulletin-link-origin",
        );
      }
      fetches++;
      fetchedPerSlot.set(slot, (fetchedPerSlot.get(slot) ?? 0) + 1);
      const bulletinRes = await fetchXmlText(bulletinUrl, fetchFn, options.timeoutMs);
      if (!bulletinRes.ok)
        return withErrorSource(bulletinRes, "気象庁", bulletinUrl);
      const parsed = parseTyphoonBulletin(bulletinRes.data, bulletinUrl);
      if (!parsed.ok) return parsed;
      if (parsed.data.status !== "通常") {
        skippedNonOperational++;
        continue;
      }
      resolvedSlots.add(slot);
      operational.push({ slot, bulletin: parsed.data, source: parsed.source });
    }
  }

  feedCoverage.bulletinsFetched = fetches;
  for (const [slot, list] of bySlot) {
    if (!resolvedSlots.has(slot) && (fetchedPerSlot.get(slot) ?? 0) < list.length) {
      unverifiedSlots.add(slot);
      const firstUnread = fetchedPerSlot.get(slot) ?? 0;
      const entry = list[firstUnread];
      if (entry && (list[firstUnread - 1]?.epoch === entry.epoch ||
          list[firstUnread + 1]?.epoch === entry.epoch)) orderingGapSlots.add(slot);
    }
  }

  // Across slots the same cyclone may appear twice. Only a strictly
  // newer publication can displace a conflicting epoch. Identical
  // parsed copies can be deduplicated; never choose by fetch order.
  const byEvent = new Map<string, {
    bulletin: TyphoonBulletin;
    slots: Set<string>;
    sources: SourceInfo[];
    conflict: boolean;
  }>();
  for (const { slot, bulletin: b, source } of operational) {
    const key = b.eventId ?? `serial:${b.serial ?? ""}:${b.reportDateTime}`;
    const prev = byEvent.get(key);
    const thisAt = Date.parse(b.reportDateTime as string);
    const prevAt = Date.parse(prev?.bulletin.reportDateTime ?? "");
    if (!prev || thisAt > prevAt) {
      byEvent.set(key, { bulletin: b, slots: new Set([slot]), sources: [source], conflict: false });
    } else if (thisAt === prevAt) {
      prev.slots.add(slot);
      prev.sources.push(source);
      prev.conflict ||= JSON.stringify(b) !== JSON.stringify(prev.bulletin);
    }
  }
  const orderExclusions: TyphoonOrderExclusion[] = [];
  const markOrder = (entry: { bulletin: TyphoonBulletin; sources: SourceInfo[] },
      reason: TyphoonOrderExclusion["reason"]) => {
    const at = entry.bulletin.reportDateTime;
    if (at === undefined) return;
    orderExclusions.push({
      ...(entry.bulletin.eventId ? { eventId: entry.bulletin.eventId } : {}),
      reportDateTime: at,
      reason,
      sourceUrls: [...new Set(entry.sources.map((source) => source.url))].sort(),
    });
  };
  for (const [key, entry] of byEvent) {
    if (!entry.conflict) continue;
    for (const slot of entry.slots) unverifiedSlots.add(slot);
    markOrder(entry, "conflict");
    byEvent.delete(key);
  }
  feedCoverage.uncheckedSlots = [...unverifiedSlots].map((slot) => `VPTW${slot}`).sort();
  if (orderingGapSlots.size > 0) {
    feedCoverage.orderingGapSlots = [...orderingGapSlots].map((slot) => `VPTW${slot}`).sort();
  }
  if (byEvent.size === 0) {
    if (orderExclusions.length > 0 || orderingGapSlots.size > 0) {
      return ok(empty("unverified", {
        ...(orderExclusions.length > 0 ? { orderExclusions } : {}), skippedNonOperational,
      }), feedSource);
    }
    if (skippedNonOperational > 0 && feedCoverage.uncheckedSlots.length === 0) {
      return ok(empty("no-bulletin-in-feed", { skippedNonOperational }), feedSource);
    }
    return err(
      "parse",
      `checked ${fetches} typhoon bulletins without an orderable operational result; ` +
        "refusing to guess the operational state",
      feedSource,
      "typhoon-bulletin-unavailable",
    );
  }
  const now = Date.now();
  const typhoons: TyphoonBulletin[] = [];
  const staleBulletins: StaleTyphoonBulletin[] = [];
  let cancelledCount = 0;
  let newestSource: SourceInfo | undefined;
  for (const entry of byEvent.values()) {
    const b = entry.bulletin;
    if (!newestSource || Date.parse(b.reportDateTime as string) >
        Date.parse(newestSource.publishedAt ?? "")) newestSource = entry.sources[0];
    if (b.infoType === "取消") {
      cancelledCount++;
      markOrder(entry, "cancelled");
    } else if (now - Date.parse(b.reportDateTime as string) > STALE_BULLETIN_MS) {
      staleBulletins.push({
        eventId: b.eventId,
        number: b.number,
        reportDateTime: b.reportDateTime,
        ended: b.ended,
      });
    } else {
      typhoons.push({ ...b, stale: false });
    }
  }
  staleBulletins.sort((a, b) =>
    Date.parse(b.reportDateTime as string) - Date.parse(a.reportDateTime as string),
  );
  typhoons.sort(
    (a, b) =>
      Date.parse(b.reportDateTime as string) -
      Date.parse(a.reportDateTime as string),
  );
  const endedCount = typhoons.filter((t) => t.ended).length;
  const data: TyphoonsData = {
    state:
      typhoons.length + staleBulletins.length > 0
        ? "bulletins-in-feed"
        : cancelledCount > 0
          ? "cancelled"
          : "no-bulletin-in-feed",
    typhoons,
    activeCount: typhoons.length - endedCount,
    endedCount,
    cancelledCount,
    ...(orderExclusions.length > 0 ? { orderExclusions } : {}),
    staleBulletins,
    ...(typhoons.length + staleBulletins.length > 0
      ? { stale: typhoons.length === 0 }
      : {}),
    skippedNonOperational,
    feedCoverage,
  };
  return ok(data, byEvent.size === 1 ? (newestSource ?? feedSource) : feedSource);
}
