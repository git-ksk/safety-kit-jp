import { XMLParser, XMLValidator } from "fast-xml-parser";
import { readJmaControlOffices } from "./jma-editorial-office.js";
import { err, fetchXmlText, isOptionsObject, ok, withErrorSource, type FetchFn, type Result, type SourceInfo } from "./types.js";
import { parseFeed } from "./warnings.js";
import { parseBulletinXml, unusedHeadFieldHasValue } from "./xml-text.js";

// VPHW50/51 are both retained after the May 2026 title-only change:
// https://www.data.jma.go.jp/suishin/oshirase/pdf/20251222.pdf#page=8
// Head format: https://xml.kishou.go.jp/jmaxml_guide_20261209_head_control_list.pdf
// The long 随時 feed is finite, delayed or unavailable:
// https://xml.kishou.go.jp/xmlpull.html
const FEEDS = {
  "long-term": "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml",
  // High-frequency 随時 feed (updated per minute, retains at least the
  // most recent 10 minutes of bulletins): read-only explicit lookup
  // only. The watcher does not poll tornado bulletins; periodic
  // fetching and notification stay disabled pending separate approval.
  // The long-term feed updates hourly, so a ~1-hour-validity bulletin
  // may only appear there near or after expiry.
  "high-frequency": "https://www.data.jma.go.jp/developer/xml/feed/extra.xml",
} as const;
export type TornadoFeedKind = keyof typeof FEEDS;
const SOURCE = "気象庁防災情報XML（加工）";
const maxFetch = 8;
const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, processEntities: false });
const acceptableUrl = /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_(VPHW5[01])_(\d{6})\.xml$/u;
type Variant = "advisory" | "sighting";
type Kind = "published" | "correction";
type Disposition = "unexpired" | "expired";
export interface TornadoBulletin {
  code: "VPHW50" | "VPHW51";
  title: string;
  variant: Variant;
  kind: Kind;
  disposition: Disposition;
  issuedAt: string;
  validUntil: string;
  /** 情報番号: Serial n(1..) in the official operation table (通番19). */
  serial: string;
  issuanceAreas: Array<{ name: string; code: string }>;
  source: SourceInfo;
}
export interface TornadoFeedRead {
  state: "bulletins-in-feed" | "no-bulletin-in-feed" | "no-operational-bulletin-inspected";
  bulletins: TornadoBulletin[];
  matchingEntries: number;
  fetched: number;
  uncheckedEntries: number;
  skippedNonOperational: number;
  interpretation: string;
}
const array = <T>(v: T | T[] | undefined): T[] => v === undefined ? [] : Array.isArray(v) ? v : [v];
const caveat = (kind: TornadoFeedKind) =>
  `${kind === "high-frequency" ? "随時高頻度" : "随時長期"}フィードで確認できた電文です。未掲載・未取得・期限切れは危険がないことを意味しません。現行の発表状況は気象庁をご確認ください。`;
function isoTime(time: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(time ?? "");
  if (!m) return NaN;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] = m.slice(1).map((v) => Number(v ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0) ||
      hour > 23 || minute > 59 || second > 59 || zoneHour > 14 || zoneMinute > 59 ||
      (zoneHour === 14 && zoneMinute !== 0)) return NaN;
  return Date.parse(time ?? "");
}
const iso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(isoTime(v));

/** Decode an operational bulletin header, never derive sighting from the code or Control/Title. */
export function readTornadoBulletin(
  xml: string, source: SourceInfo, nowMs: number,
): Result<TornadoBulletin | null> {
  const bad = (message: string) => err<never>("parse", message, source);
  if (!acceptableUrl.test(source.url) || !Number.isFinite(nowMs)) return bad("invalid JMA location or reference time");
  if (XMLValidator.validate(xml) !== true || /<!DOCTYPE|<!ENTITY/u.test(xml)) return bad("invalid JMA tornado XML");
  try {
    const report = parseBulletinXml(parser, xml)?.Report;
    const control = report?.Control;
    const offices = readJmaControlOffices(xml, "meteorology1");
    if (!offices.status || offices.status !== control?.Status) return bad("unverified JMA tornado Control/Status");
    if (control?.Status === "訓練" || control?.Status === "試験") return ok(null, source);
    if (control?.Status !== "通常") return bad("unknown JMA tornado data status");
    const head = report?.Head;
    const title = head?.Title;
    if (head?.InfoKind !== "竜巻注意情報" || typeof title !== "string" ||
        /[\u0000-\u001f\u007f]/.test(title)) return bad("unexpected JMA tornado header");
    const variant: Variant | null = /気象防災速報（竜巻注意）$/u.test(title) ? "advisory" :
      /気象防災速報（竜巻目撃）$/u.test(title) ? "sighting" : null;
    if (!variant) return bad("unknown JMA tornado title; refusing to infer a sighting");
    const code = acceptableUrl.exec(source.url)?.[1] as TornadoBulletin["code"];
    const expectedVersion = code === "VPHW51" ? "1.1_0" : "1.0_0";
    const expectedControlTitle = code === "VPHW51" ? "竜巻注意情報（目撃情報付き）" : "竜巻注意情報";
    if (head.InfoKindVersion !== expectedVersion || control.Title !== expectedControlTitle) {
      return bad("unsupported JMA tornado format version or control title");
    }
    const type = head.InfoType;
    if (type === "取消") return bad("unexpected tornado cancellation: current JMA header specifies publication and correction only");
    const kind = type === "発表" ? "published" : type === "訂正" ? "correction" : null;
    if (!kind || !iso(head.ReportDateTime) || Date.parse(head.ReportDateTime) > nowMs) {
      return bad("missing/invalid publication time or bulletin type");
    }
    const expiry = head.ValidDateTime;
    if (!iso(expiry) || Date.parse(expiry) <= Date.parse(head.ReportDateTime)) {
      return bad("missing or inconsistent JMA tornado expiry");
    }
    // JMA management/header table (2026-12-09, row 19 and note 1):
    // TargetDateTime equals ReportDateTime. ReportDateTime can be off
    // by a few minutes; the UTC transmission is a separate system
    // clock. Validate each but do not infer order from their relative
    // values (or from an Atom updated timestamp).
    const sent = control.DateTime;
    // Row 19 prescribes both offices; a missing, empty, duplicated,
    // non-scalar, or wrong-namespace one leaves the issuing
    // identity unproven. Keep qualified presence for both. EditorialOffice
    // is a single-line scalar; inspect the product parser's decoded text
    // to retain lexical formatting behavior at CDATA boundaries and still
    // reject controls introduced by references. PublishingOffice is an
    // XML list, and its separators are not exposed as display text.
    const editorial = control.EditorialOffice;
    const editorialText = typeof editorial === "object" && editorial !== null
      ? (editorial as Record<string, unknown>)["#text"] : editorial;
    if (!iso(sent) || !sent.endsWith("Z") || Date.parse(sent) > nowMs ||
        !offices.headerQualified || !offices.editorial || !offices.publishing ||
        typeof editorialText !== "string" || /[\u0000-\u001f\u007f]/.test(editorialText) ||
        !iso(head.TargetDateTime) ||
        Date.parse(head.TargetDateTime) !== Date.parse(head.ReportDateTime)) {
      return bad("missing or inconsistent JMA tornado transmission/target clock or editorial/publishing office");
    }
    const attribution = { ...source, publishedAt: head.ReportDateTime };
    const disposition = Date.parse(expiry) <= nowMs ? "expired" : "unexpired";
    // Only the issuance geography. Other headline blocks describe different
    // granularities, and the sighting block is not an issuance area.
    const blocks = array(head.Headline?.Information).filter((i: any) => i?.["@_type"] === "竜巻注意情報（発表細分）");
    const issuanceAreas: TornadoBulletin["issuanceAreas"] = [];
    if (blocks.length !== 1) return bad("missing or ambiguous JMA tornado issuance area block");
    for (const item of array((blocks[0] as any).Item)) {
      const row = item as any;
      if (row?.Kind?.Code !== "1" || row?.Kind?.Name !== "竜巻注意情報" || row?.Kind?.Condition !== "発表" ||
          row?.Areas?.["@_codeType"] !== "気象情報／府県予報区・細分区域等") {
        return bad("unexpected JMA tornado issuance area kind");
      }
      const areas = array(row.Areas.Area);
      if (!areas.length) return bad("missing JMA tornado issuance area");
      for (const a of areas as any[]) {
        if (typeof a?.Name !== "string" || !a.Name.trim() ||
            /[\u0000-\u001f\u007f]/.test(a.Name.trim()) ||
            typeof a?.Code !== "string" || !/^\d{6}$/u.test(a.Code)) {
          return bad("malformed JMA tornado issuance area");
        }
        if (issuanceAreas.some((e) => e.code === a.Code)) return bad("duplicate JMA tornado issuance area code");
        issuanceAreas.push({ name: a.Name.trim(), code: a.Code });
      }
    }
    if (!issuanceAreas.length) return bad("empty JMA tornado issuance area block");
    // Official operation table (2026-12-09, 通番19): EventID is unused
    // ("-") and Serial is n(1..). A valued EventID, or a missing,
    // duplicated, non-scalar or non-positive Serial, is outside the
    // official operation: refuse rather than silently dropping the
    // serial and presenting an unidentified bulletin as current.
    // Training/test bulletins returned above, so synthetic IDs there
    // stay skipped, never operational.
    // Row 19 also leaves TargetDTDubious/TargetDuration unused
    // (ValidDateTime is the advisory expiry and stays required).
    for (const field of ["EventID", "TargetDTDubious",
        "TargetDuration"] as const) {
      if (unusedHeadFieldHasValue(head[field])) {
        return bad(`JMA tornado bulletin carries a ${field}; the official operation table leaves ${field} unused for this bulletin`);
      }
    }
    const serial = head.Serial;
    if (typeof serial !== "string" || !/^[1-9]\d*$/u.test(serial)) {
      return bad("JMA tornado bulletin Serial is not a positive integer (official operation table: n(1..))");
    }
    return ok({ code, title, variant, kind, disposition, issuedAt: head.ReportDateTime,
      validUntil: expiry, serial, issuanceAreas, source: attribution }, attribution);
  } catch {
    return bad("cannot decode JMA tornado XML header");
  }
}

/** Bounded, read-only feed sample. This is not an active-alert state machine. */
export async function getTornadoBulletins(options: { fetchFn?: FetchFn; nowMs?: number; feed?: TornadoFeedKind } = {}): Promise<Result<TornadoFeedRead>> {
  // Entry-point validation like the other core getters: only
  // `undefined` means "omitted". A null options object must not
  // throw, a non-function fetchFn / non-finite nowMs must not be
  // misreported as a network/parse failure (or, on an empty feed,
  // silently pass as "no bulletin"), and inherited Object keys
  // ("toString", "constructor", ...) are not feed kinds.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if (options.fetchFn !== undefined && typeof options.fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  if (options.nowMs !== undefined && !Number.isFinite(options.nowMs)) {
    return err("invalid-input", "nowMs must be a finite number");
  }
  const feedKind = options.feed === undefined ? "long-term" : options.feed;
  if (feedKind !== "long-term" && feedKind !== "high-frequency") {
    return err("invalid-input", 'feed must be "long-term" or "high-frequency"');
  }
  const feed = FEEDS[feedKind];
  const transport = options.fetchFn ?? fetch;
  const fetchFn: FetchFn = (input, init) => transport(input, { ...init, redirect: "error" });
  const atom = withErrorSource(await fetchXmlText(feed, fetchFn), SOURCE, feed);
  if (!atom.ok) return atom;
  const attribution = { ...atom.source, name: SOURCE };
  if (XMLValidator.validate(atom.data) !== true || /<!DOCTYPE|<!ENTITY/u.test(atom.data)) {
    return err("parse", "invalid JMA feed XML", attribution);
  }
  const parsed = parseFeed(atom.data, feed);
  if (!parsed.ok) return err(parsed.error.kind, parsed.error.message, attribution);
  const latest = new Map<string, { link: string; updated: string }>();
  for (const entry of parsed.data) {
    const id = acceptableUrl.exec(entry.link);
    if (!id) {
      if (/VPHW5[01]/u.test(entry.link)) return err("parse", "unexpected JMA tornado bulletin URL", attribution);
      continue;
    }
    if (!iso(entry.updated)) return err("parse", "missing JMA tornado feed timestamp", attribution);
    const previous = latest.get(entry.link);
    if (previous && Date.parse(previous.updated) !== Date.parse(entry.updated)) {
      return err("parse", "conflicting JMA tornado feed timestamps", attribution);
    }
    if (!previous) latest.set(entry.link, { link: entry.link, updated: entry.updated });
  }
  const entries = [...latest.values()].sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
  const bulletins: TornadoBulletin[] = [];
  let skippedNonOperational = 0;
  let fetched = 0;
  for (const entry of entries.slice(0, maxFetch)) {
    const r = withErrorSource(await fetchXmlText(entry.link, fetchFn), SOURCE, entry.link);
    if (!r.ok) return r;
    const result = readTornadoBulletin(r.data, { ...r.source, name: SOURCE }, options.nowMs ?? Date.now());
    if (!result.ok) return result;
    fetched++;
    if (result.data) bulletins.push(result.data);
    else skippedNonOperational++;
  }
  // Deliberately retain distinct formats/serials as source observations.
  // Deduplication, geographic matching and cancellation reconciliation need a separate state model.
  return ok({ state: bulletins.length ? "bulletins-in-feed" : entries.length ? "no-operational-bulletin-inspected" : "no-bulletin-in-feed",
    bulletins, matchingEntries: entries.length, fetched, uncheckedEntries: entries.length - fetched, skippedNonOperational, interpretation: caveat(feedKind) }, attribution);
}
