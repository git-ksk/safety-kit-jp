import { XMLParser, XMLValidator } from "fast-xml-parser";
import { readJmaControlOffices } from "./jma-editorial-office.js";
import {
  err,
  fetchXmlText,
  isOptionsObject,
  ok,
  resolveTimeoutMs,
  withErrorSource,
  type FetchFn,
  type Result,
  type SourceInfo,
} from "./types.js";
import { parseFeed } from "./warnings.js";
import { parseBulletinXml, unusedHeadFieldHasValue } from "./xml-text.js";

// Designated-river flood forecasts (指定河川洪水予報, VXKOii ii=50-89),
// jointly issued by JMA and MLIT / prefectures for designated rivers
// only. Catalogue: https://www.data.jma.go.jp/suishin/cgi-bin/catalogue/make_product_page.cgi?id=KasenKoz
// Kind Name/Code/Condition table (post-2026 flood-season level titles)
// verified against the official 洪水予報 XML explanation and real
// bulletins in the long-term 随時 feed (2026-12-06, e.g. Kind Code 10
// レベル２氾濫注意報解除, 20/21 レベル２氾濫注意報, 30 レベル３氾濫警報).
// The long-term feed is finite, delayed, or unavailable:
// https://xml.kishou.go.jp/xmlpull.html
// Cancellation form (checked 2026-12-17): the official Control/Head
// operations table (2026-12-09, item 16) admits InfoType 発表/訂正/取消
// with Serial n(1..) and EventID = forecast-area code, and the
// 洪水予報 XML explanation (revised 2025-12-22) does not describe a
// distinct cancellation layout. The JMA XML schema makes
// Headline/Information optional (minOccurs=0), and sibling bulletins
// in this format family (tsunami, typhoon, record rain) carry a
// headline-only cancellation with no Information blocks. No real
// VXKO cancellation was found in the current feed or in sampled
// archive listings (2023-2026 flood seasons), so both forms are
// accepted: a full-headline cancellation as a RiverFloodBulletin,
// and a headline-only cancellation as a RiverFloodCancellation
// identified by EventID alone. A partial headline still fails
// closed. Neither form is an all-clear.
const FEED_URL = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
const SOURCE = "気象庁防災情報XML（加工）";
/** Bounded bulletin fetches per call; overflow is reported, never hidden. */
const MAX_FETCH = 32;
/** Latest bulletin older than this is flagged stale (freshness caveat only). */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
});
const acceptableUrl =
  /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_(VXKO[5-8]\d)_(\d{6})\.xml$/u;

export type RiverFloodLevel = 2 | 3 | 4 | 5;
type KindStatus =
  | "new"
  | "continuing"
  | "downgraded-to-level2"
  | "level2-cancelled"
  | "floodwater-forecast";

// Exact Name/Code/Condition triples from the official table. An unknown
// triple is a parse error: the level is never guessed from the title.
const KIND_TABLE: Record<
  string,
  { name: string; condition: string; level: RiverFloodLevel; status: KindStatus }
> = {
  "10": { name: "レベル２氾濫注意報解除", condition: "レベル２氾濫注意報解除", level: 2, status: "level2-cancelled" },
  "20": { name: "レベル２氾濫注意報", condition: "レベル２氾濫注意報（発表）", level: 2, status: "new" },
  "21": { name: "レベル２氾濫注意報", condition: "レベル２氾濫注意報", level: 2, status: "continuing" },
  "22": { name: "レベル２氾濫注意報（警報解除）", condition: "レベル２氾濫注意報（警報解除）", level: 2, status: "downgraded-to-level2" },
  "30": { name: "レベル３氾濫警報", condition: "レベル３氾濫警報（発表）", level: 3, status: "new" },
  "31": { name: "レベル３氾濫警報", condition: "レベル３氾濫警報", level: 3, status: "continuing" },
  "40": { name: "レベル４氾濫危険警報", condition: "レベル４氾濫危険警報（発表）", level: 4, status: "new" },
  "41": { name: "レベル４氾濫危険警報", condition: "レベル４氾濫危険警報", level: 4, status: "continuing" },
  "51": { name: "レベル５氾濫特別警報", condition: "レベル５氾濫特別警報", level: 5, status: "continuing" },
  "53": { name: "レベル５氾濫特別警報（氾濫水の予報）", condition: "レベル５氾濫特別警報", level: 5, status: "floodwater-forecast" },
};

export interface RiverFloodBulletin {
  /** Bulletin code from the URL, e.g. "VXKO54". */
  code: string;
  title: string;
  /** 発表 / 訂正 / 取消. A 取消 cancels the bulletin itself, not the flood. */
  infoType: "published" | "correction" | "cancellation";
  level: RiverFloodLevel;
  kindCode: string;
  kindName: string;
  kindCondition: string;
  kindStatus: KindStatus;
  issuedAt: string;
  /** Control.DateTime, the transmission time that orders the same JMA series. */
  transmittedAt: string;
  editorialOffice: string;
  serial?: string;
  eventId?: string;
  headlineText?: string;
  publishingOffice?: string;
  /** The single forecast area （予報区域） this bulletin covers. */
  forecastArea: { name: string; code: string };
  /** Rivers named in the bulletin （河川 block), as published. */
  rivers: Array<{ name: string; code: string }>;
  /** Related prefectures （府県予報区等 block), as published. */
  prefectures: Array<{ name: string; code: string }>;
  source: SourceInfo;
}

/** A headline-only 取消 bulletin: no Kind/area blocks were published. */
export interface RiverFloodCancellation {
  /** Bulletin code from the URL, e.g. "VXKO54". */
  code: string;
  title: string;
  infoType: "cancellation";
  /** Discriminant: level/kind/rivers were not in the bulletin. */
  kindDetailsAbsent: true;
  issuedAt: string;
  /** Control.DateTime, the transmission time that orders the same JMA series. */
  transmittedAt: string;
  editorialOffice: string;
  /** Positive decimal Serial (n ≥ 1), not used to determine order. */
  serial: string;
  /** EventID: the 12-digit forecast-area code this cancellation targets. */
  eventId: string;
  headlineText?: string;
  publishingOffice?: string;
  /** Area code only; the bulletin published no area name. */
  forecastArea: { code: string };
  source: SourceInfo;
}

export interface RiverFloodAreaState {
  forecastArea: { name: string; code: string };
  /** Latest inspected bulletin for this area: a current-state candidate only. */
  latest: RiverFloodBulletin;
  /** True when the latest bulletin is over 24h old. */
  stale: boolean;
}

export interface RiverFloodFeedRead {
  state:
    | "bulletins-in-feed"
    | "no-bulletin-in-feed"
    | "no-operational-bulletin-inspected"
    | "cancellation-only"
    | "no-matching-bulletin-in-feed";
  /** Inspected operational bulletins (after the river/areaCode filter), newest first. */
  bulletins: Array<RiverFloodBulletin | RiverFloodCancellation>;
  /** Latest bulletin per forecast area (after filtering): current-state candidates. */
  currentStates: RiverFloodAreaState[];
  /** Latest cancellation per matching area; never an all-clear. */
  cancelledAreas: Array<RiverFloodBulletin | RiverFloodCancellation>;
  matchingEntries: number;
  fetched: number;
  /** VXKO entries not fetched because of the bounded fetch cap. */
  uncheckedEntries: number;
  skippedNonOperational: number;
  /** True when uncheckedEntries > 0: the read is partial. */
  incomplete: boolean;
  /** True when every current-state candidate is stale (>24h old). */
  staleOnly: boolean;
  filter?: { river?: string; areaCode?: string };
  /** Coverage scope, stated explicitly; see interpretation for the caveats. */
  coverage: string;
  interpretation: string;
}

export interface GetRiverFloodForecastsOptions {
  /**
   * Filter by river / forecast-area name (substring match against the
   * forecast-area name and the named rivers). No municipality or place
   * mapping is inferred. A compact cancellation can be found via the
   * inspected immediately prior unambiguous announcement in that series.
   * This lookup does not add names or warning levels to the cancellation.
   */
  river?: string;
  /** Filter by exact 12-digit forecast-area code. */
  areaCode?: string;
  fetchFn?: FetchFn;
  nowMs?: number;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS). */
  timeoutMs?: number;
}

const array = <T>(v: T | T[] | undefined): T[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

const COVERAGE =
  "指定河川洪水予報（VXKO）の対象である指定河川の予報区域のみが対象です。" +
  "水位周知河川の水位到達情報（レベル２〜５氾濫情報）は別情報であり対象外です。" +
  "指定河川以外・未掲載の河川については何も分かりません。";

const INTERPRETATION =
  "随時長期フィード（extra_l.xml）で確認できた電文です。フィード内に電文がないこと・" +
  "絞り込みに一致しないこと・古い電文しかないことは「氾濫警報なし」「安全」を意味しません" +
  "（掲載期間外・取得上限・配信遅延・指定河川以外は対象外）。予報区域ごとの最新電文は" +
  "現在状態の候補に過ぎません。レベル２氾濫注意報解除はその予報区域の当該レベル解除で" +
  "あって、他河川・流域全体の安全を意味しません。電文の取消は予報の解除や安全を意味しません" +
  "（見出しのみの取消電文では区域名・レベルは不明です）。" +
  "現行の発表状況は気象庁・川の防災情報を" +
  "ご確認ください。";

function isoTime(time: string): number {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(
      time ?? "",
    );
  if (!m) return NaN;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] = m
    .slice(1)
    .map((v) => Number(v ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0) ||
    hour > 23 || minute > 59 || second > 59 || zoneHour > 14 ||
    zoneMinute > 59 || (zoneHour === 14 && zoneMinute !== 0)
  ) return NaN;
  return Date.parse(time ?? "");
}
const iso = (v: unknown): v is string =>
  typeof v === "string" && Number.isFinite(isoTime(v));

function readAreas(
  block: any,
  codeType: string,
  codePattern: RegExp,
): Array<{ name: string; code: string }> | null {
  if (block?.Areas?.["@_codeType"] !== codeType) return null;
  const areas = array(block.Areas.Area);
  if (!areas.length) return null;
  const out: Array<{ name: string; code: string }> = [];
  for (const a of areas as any[]) {
    if (
      typeof a?.Name !== "string" || !a.Name.trim() ||
      // Area/river names are single-line identity and display
      // fields; C0/DEL controls (tab/newline/CR are legal XML
      // text) never appear in official names.
      /[\u0000-\u001f\u007f]/.test(a.Name.trim()) ||
      typeof a?.Code !== "string" || !codePattern.test(a.Code) ||
      out.some((e) => e.code === a.Code)
    ) return null;
    out.push({ name: a.Name.trim(), code: a.Code });
  }
  return out;
}

/** Decode one operational VXKO bulletin header; null for 訓練/試験. */
export function readRiverFloodBulletin(
  xml: string,
  source: SourceInfo,
  nowMs: number,
): Result<RiverFloodBulletin | RiverFloodCancellation | null> {
  const bad = (message: string) => err<never>("parse", message, source);
  if (!acceptableUrl.test(source.url) || !Number.isFinite(nowMs)) {
    return bad("invalid JMA location or reference time");
  }
  if (XMLValidator.validate(xml) !== true || /<!DOCTYPE|<!ENTITY/u.test(xml)) {
    return bad("invalid JMA river-flood XML");
  }
  try {
    const report = parseBulletinXml(parser, xml)?.Report;
    const control = report?.Control;
    const offices = readJmaControlOffices(xml, "meteorology1");
    if (!offices.status || offices.status !== control?.Status) return bad("unverified JMA river-flood Control/Status");
    if (control?.Status === "訓練" || control?.Status === "試験") {
      return ok(null, source);
    }
    if (control?.Status !== "通常") return bad("unknown JMA river-flood data status");
    if (control?.Title !== "指定河川洪水予報") {
      return bad("unexpected JMA river-flood control title");
    }
    const head = report?.Head;
    if (
      head?.InfoKind !== "指定河川洪水予報" ||
      typeof head?.Title !== "string" || !head.Title.trim() ||
      /[\u0000-\u001f\u007f]/.test(head.Title.trim())
    ) return bad("unexpected JMA river-flood header");
    if (head.InfoKindVersion !== "1.1_1") {
      return bad("unsupported JMA river-flood format version");
    }
    // Operation table row 16 leaves TargetDTDubious/TargetDuration/
    // ValidDateTime unused; a valued, duplicated, or non-scalar one
    // (e.g. an expiry) is content this parser would silently ignore
    // while presenting the forecast as current. Normally omitted;
    // a single empty element stays compatible. (訓練/試験 returned above.)
    for (const field of ["TargetDTDubious", "TargetDuration",
        "ValidDateTime"] as const) {
      if (unusedHeadFieldHasValue(head[field])) {
        return bad(`JMA river-flood bulletin carries a ${field}; the official operation table leaves it unused`);
      }
    }
    const infoType =
      head.InfoType === "発表" ? "published" as const :
      head.InfoType === "訂正" ? "correction" as const :
      head.InfoType === "取消" ? "cancellation" as const : null;
    if (!infoType || !iso(head.ReportDateTime) ||
        Date.parse(head.ReportDateTime) > nowMs) {
      return bad("missing/invalid publication time or bulletin type");
    }
    // Row 16 prescribes both offices (joint JMA/MLIT or municipal
    // publication); either missing, empty, duplicated, non-scalar,
    // or in the wrong namespace leaves the issuing identity
    // unproven, including for a headline-only cancellation. Office
    // names vary (local offices, joint publication) and are kept
    // verbatim; only the qualified single-text form is required.
    const editorialOffice = offices.editorial;
    const publishingOffice = offices.publishing;
    // Office names are single-line display/identity text (joint
    // offices separated by a plain space stay as before).
    if (!offices.headerQualified || !iso(control.DateTime) || !editorialOffice || !publishingOffice ||
        /[\u0000-\u001f\u007f]/.test(editorialOffice) ||
        /[\u0000-\u001f\u007f]/.test(publishingOffice)) {
      return bad("missing/invalid transmission time or editorial/publishing office");
    }
    // Row 16 report time carries note 1 (a few minutes of error);
    // transmission is a separate system clock, so their order is
    // not required and a transmission a few minutes before the
    // report time stays accepted. A future transmission, however,
    // cannot be the area's latest bulletin: ordering is by
    // transmittedAt, so a structured forecast or cancellation
    // stamped ahead of now would supersede the inspected current
    // state (or cancel it) before it was ever sent. Reject it for
    // every form, as the headline-only cancellation already did.
    if (isoTime(control.DateTime) > nowMs) {
      return bad("future transmission in JMA river-flood bulletin");
    }
    const blocks = array(head.Headline?.Information);
    if (infoType === "cancellation" && blocks.length === 0) {
      // Headline-only cancellation: the area is identified by EventID
      // alone (officially the forecast-area code). Level, kind, rivers
      // and the area name were not published and stay unknown; this
      // withdraws the area's prior bulletin, never an all-clear.
      const eventId =
        typeof head.EventID === "string" && /^\d{12}$/u.test(head.EventID)
          ? head.EventID : null;
      const headlineText =
        typeof head.Headline?.Text === "string" && head.Headline.Text.trim()
          ? head.Headline.Text.trim() : null;
      if (!eventId || !headlineText) {
        return bad("headline-only JMA river-flood cancellation lacks EventID or headline text");
      }
      // The JMA Control/Head operations table (item 16) requires n(1..).
      const serial = head.Serial;
      if (typeof serial !== "string" || !/^\d*[1-9]\d*$/u.test(serial)) {
        return bad("headline-only JMA river-flood cancellation lacks a positive Serial");
      }
      const attribution = { ...source, publishedAt: head.ReportDateTime };
      return ok({
        code: acceptableUrl.exec(source.url)?.[1] as string,
        title: head.Title.trim(),
        infoType,
        kindDetailsAbsent: true as const,
        issuedAt: head.ReportDateTime,
        transmittedAt: control.DateTime,
        editorialOffice,
        serial,
        eventId,
        headlineText,
        publishingOffice,
        forecastArea: { code: eventId },
        source: attribution,
      }, attribution);
    }
    const pick = (type: string) => blocks.filter((i: any) => i?.["@_type"] === type);
    const forecastBlocks = pick("指定河川洪水予報（予報区域）");
    const riverBlocks = pick("指定河川洪水予報（河川）");
    const prefectureBlocks = pick("指定河川洪水予報（府県予報区等）");
    if (forecastBlocks.length !== 1 || riverBlocks.length !== 1 ||
        prefectureBlocks.length !== 1) {
      return bad("missing or ambiguous JMA river-flood headline blocks");
    }
    const items = [forecastBlocks[0], riverBlocks[0], prefectureBlocks[0]]
      .map((b: any) => array(b.Item));
    if (items.some((list) => list.length !== 1)) {
      return bad("missing or ambiguous JMA river-flood headline item");
    }
    const kinds = items.map((list) => (list[0] as any)?.Kind);
    const kindCode = kinds[0]?.Code;
    const kind = typeof kindCode === "string" ? KIND_TABLE[kindCode] : undefined;
    if (!kind || kinds.some((k: any) =>
      k?.Code !== kindCode || k?.Name !== kind.name || k?.Condition !== kind.condition)) {
      return bad("unknown or inconsistent JMA river-flood kind; refusing to infer a level");
    }
    const forecastAreas = readAreas(items[0][0], "指定河川洪水予報（予報区域）", /^\d{12}$/u);
    const rivers = readAreas(items[1][0], "河川", /^\d{10}$/u);
    const prefectures = readAreas(
      items[2][0], "気象情報／府県予報区・細分区域等", /^\d{6}$/u);
    if (!forecastAreas || forecastAreas.length !== 1 || !rivers || !prefectures) {
      return bad("malformed JMA river-flood areas");
    }
    const code = acceptableUrl.exec(source.url)?.[1] as string;
    const attribution = { ...source, publishedAt: head.ReportDateTime };
    const serial =
      typeof head.Serial === "string" && /^\d+$/u.test(head.Serial)
        ? head.Serial : undefined;
    const eventId =
      typeof head.EventID === "string" && head.EventID.trim()
        ? head.EventID.trim() : undefined;
    if (eventId !== forecastAreas[0].code) {
      return bad("JMA river-flood EventID does not match the forecast area");
    }
    const headlineText =
      typeof head.Headline?.Text === "string" && head.Headline.Text.trim()
        ? head.Headline.Text.trim() : undefined;
    return ok({
      code,
      title: head.Title.trim(),
      infoType,
      level: kind.level,
      kindCode,
      kindName: kind.name,
      kindCondition: kind.condition,
      kindStatus: kind.status,
      issuedAt: head.ReportDateTime,
      transmittedAt: control.DateTime,
      editorialOffice,
      ...(serial ? { serial } : {}),
      ...(eventId ? { eventId } : {}),
      ...(headlineText ? { headlineText } : {}),
      publishingOffice,
      forecastArea: forecastAreas[0],
      rivers,
      prefectures,
      source: attribution,
    }, attribution);
  } catch {
    return bad("cannot decode JMA river-flood XML header");
  }
}

/**
 * Bounded, read-only lookup of designated-river flood forecast bulletins
 * in the JMA long-term 随時 feed. Absence of a bulletin is unknown, never
 * an all-clear; see RiverFloodFeedRead.interpretation / coverage.
 */
export async function getRiverFloodForecasts(
  options: GetRiverFloodForecastsOptions = {},
): Promise<Result<RiverFloodFeedRead>> {
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  const river = options.river === undefined ? undefined : String(options.river).trim();
  if (options.river !== undefined &&
      (typeof options.river !== "string" || !river || river.length > 100)) {
    return err("invalid-input", "river must be a non-empty string of at most 100 characters");
  }
  if (options.areaCode !== undefined &&
      (typeof options.areaCode !== "string" || !/^\d{12}$/u.test(options.areaCode))) {
    return err("invalid-input", "areaCode must be an exact 12-digit forecast-area code");
  }
  // Entry-point validation like the other core getters: only
  // `undefined` means "omitted". A non-function fetchFn must not be
  // misreported as a network failure, and a null fetchFn/nowMs must
  // not silently fall back to the global fetch / current time (on
  // an empty feed that would pass as "no bulletin" at a reference
  // time the caller never chose).
  if (
    (options as { fetchFn?: unknown }).fetchFn !== undefined &&
    typeof (options as { fetchFn?: unknown }).fetchFn !== "function"
  ) {
    return err("invalid-input", "fetchFn must be a function");
  }
  if (options.nowMs !== undefined && !Number.isFinite(options.nowMs)) {
    return err("invalid-input", "nowMs must be a finite number");
  }
  const referenceMs = options.nowMs;
  const timeout = resolveTimeoutMs(options.timeoutMs);
  if (!timeout.ok) return timeout;
  const transport = options.fetchFn ?? fetch;
  const fetchFn: FetchFn = (input, init) => transport(input, { ...init, redirect: "error" });
  const atom = withErrorSource(
    await fetchXmlText(FEED_URL, fetchFn, timeout.data), SOURCE, FEED_URL);
  if (!atom.ok) return atom;
  const attribution = { ...atom.source, name: SOURCE };
  if (XMLValidator.validate(atom.data) !== true || /<!DOCTYPE|<!ENTITY/u.test(atom.data)) {
    return err("parse", "invalid JMA feed XML", attribution);
  }
  const parsed = parseFeed(atom.data, FEED_URL);
  if (!parsed.ok) return err(parsed.error.kind, parsed.error.message, attribution);
  const latest = new Map<string, { link: string; updated: string }>();
  for (const entry of parsed.data) {
    if (!acceptableUrl.test(entry.link)) {
      if (/VXKO/u.test(entry.link)) {
        return err("parse", "unexpected JMA river-flood bulletin URL", attribution);
      }
      continue;
    }
    if (!iso(entry.updated)) {
      return err("parse", "missing JMA river-flood feed timestamp", attribution);
    }
    const previous = latest.get(entry.link);
    if (previous && Date.parse(previous.updated) !== Date.parse(entry.updated)) {
      return err("parse", "conflicting JMA river-flood feed timestamps", attribution);
    }
    if (!previous) latest.set(entry.link, { link: entry.link, updated: entry.updated });
  }
  const entries = [...latest.values()]
    .sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
  const inspected: Array<RiverFloodBulletin | RiverFloodCancellation> = [];
  let skippedNonOperational = 0;
  let fetched = 0;
  for (const entry of entries.slice(0, MAX_FETCH)) {
    const r = withErrorSource(
      await fetchXmlText(entry.link, fetchFn, timeout.data), SOURCE, entry.link);
    if (!r.ok) return r;
    // During a live read an official bulletin can be issued while either
    // request is in flight. Compare against receipt, not invocation.
    // An explicit reference clock stays fixed for the whole lookup.
    const result = readRiverFloodBulletin(
      r.data, { ...r.source, name: SOURCE }, referenceMs ?? Date.now());
    if (!result.ok) return result;
    fetched++;
    if (result.data) inspected.push(result.data);
    else skippedNonOperational++;
  }
  const newestFirst = (
    a: RiverFloodBulletin | RiverFloodCancellation,
    b: RiverFloodBulletin | RiverFloodCancellation,
  ) =>
    Date.parse(b.transmittedAt) - Date.parse(a.transmittedAt);
  const ordered = [...inspected].sort(newestFirst);
  const structuredNameMatches = (b: RiverFloodBulletin, name: string) =>
    b.forecastArea.name.includes(name) || b.rivers.some((r) => r.name.includes(name));
  const matches = (b: RiverFloodBulletin | RiverFloodCancellation) => {
    if (options.areaCode !== undefined && b.forecastArea.code !== options.areaCode) return false;
    if (river === undefined) return true;
    if (!("kindDetailsAbsent" in b)) return structuredNameMatches(b, river);
    if (b.title.includes(river)) return true;

    // A compact cancellation lacks structured river names. Use only
    // the immediately earlier, unambiguous announcement from the same
    // forecast series as a search alias. Never copy that announcement's
    // names or level into the cancellation or re-activate it.
    const preceding = ordered.filter((older) =>
      older.eventId === b.eventId &&
      older.editorialOffice === b.editorialOffice &&
      older.code === b.code &&
      newestFirst(b, older) < 0
    );
    const prior = preceding[0];
    if (!prior || "kindDetailsAbsent" in prior || prior.infoType === "cancellation") return false;
    if (preceding[1] && newestFirst(prior, preceding[1]) === 0) return false;
    return structuredNameMatches(prior, river);
  };
  const bulletins = ordered.filter(matches);
  // JMA's Control/Head operations table and FAQ: EventID identifies the
  // forecast area, but the editorial office also identifies the series
  // (Control.Title and Status are already constrained by the decoder).
  // Select the latest BEFORE filtering by river name so a correction
  // changing the name cannot revive a superseded announcement.
  const byArea = new Map<string, RiverFloodBulletin | RiverFloodCancellation>();
  for (const b of ordered) {
    if (options.areaCode && b.forecastArea.code !== options.areaCode) continue;
    const current = byArea.get(b.forecastArea.code);
    if (!current) {
      byArea.set(b.forecastArea.code, b);
    } else if (
      b.editorialOffice !== current.editorialOffice ||
      (newestFirst(b, current) === 0 &&
        JSON.stringify({ ...b, source: undefined }) !==
        JSON.stringify({ ...current, source: undefined }))
    ) {
      return err("parse", "ambiguous latest JMA river-flood bulletin for a forecast area", attribution);
    }
  }
  const latestMatching = [...byArea.values()].filter(matches);
  const cancelledAreas = latestMatching.filter((b) => b.infoType === "cancellation");
  const freshnessMs = referenceMs ?? Date.now();
  const currentStates: RiverFloodAreaState[] = latestMatching
    .filter((b): b is RiverFloodBulletin =>
      !("kindDetailsAbsent" in b) && b.infoType !== "cancellation")
    .sort((a, b) => b.level - a.level ||
      Date.parse(b.issuedAt) - Date.parse(a.issuedAt))
    .map((latestBulletin) => ({
      forecastArea: latestBulletin.forecastArea,
      latest: latestBulletin,
      stale: freshnessMs - Date.parse(latestBulletin.issuedAt) > STALE_AFTER_MS,
    }));
  const uncheckedEntries = entries.length - fetched;
  const hasFilter = river !== undefined || options.areaCode !== undefined;
  const state: RiverFloodFeedRead["state"] =
    currentStates.length ? "bulletins-in-feed" :
    cancelledAreas.length ? "cancellation-only" :
    entries.length === 0 ? "no-bulletin-in-feed" :
    hasFilter && inspected.length ? "no-matching-bulletin-in-feed" :
    "no-operational-bulletin-inspected";
  return ok({
    state,
    bulletins,
    currentStates,
    cancelledAreas,
    matchingEntries: entries.length,
    fetched,
    uncheckedEntries,
    skippedNonOperational,
    incomplete: uncheckedEntries > 0,
    staleOnly: currentStates.length > 0 && currentStates.every((s) => s.stale),
    ...(hasFilter
      ? { filter: { ...(river ? { river } : {}),
          ...(options.areaCode ? { areaCode: options.areaCode } : {}) } }
      : {}),
    coverage: COVERAGE,
    interpretation: INTERPRETATION,
  }, attribution);
}
