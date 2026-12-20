import { XMLParser, XMLValidator } from "fast-xml-parser";
import { readJmaControlOffices } from "./jma-editorial-office.js";
import { err, fetchXmlText, isOptionsObject, ok, withErrorSource, type FetchFn, type Result, type SourceInfo } from "./types.js";
import { assessCrossGenerationRainIdentity, type CrossGenerationRainIdentity } from "./rain-format-identity.js";
import { parseFeed } from "./warnings.js";
import { parseBulletinXml, unusedHeadFieldHasValue } from "./xml-text.js";

// Current VPBS50 format, not the transitional VPOA50 format.
// https://www.data.jma.go.jp/suishin/oshirase/pdf/20251222.pdf#page=5
// https://xml.kishou.go.jp/jmaxml_guide_20261209_head_control_list.pdf
// https://xml.kishou.go.jp/jmaxml_20261209_Samples.zip (82_01_02_250630_VPBS50.xml)
const url = /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_VPBS50_\d{6}\.xml$/u;
const titleSuffix = "気象防災速報（記録的短時間大雨）";
const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: false, parseTagValue: false, processEntities: false });
const array = <T>(value: T | T[] | undefined): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
export type RainArea = { name: string; code: string };
type ReportHeader = { title: string; eventId: string; serial: string; issuedAt: string; transmittedAt: string; editorialOffice: string; source: SourceInfo };
export type ShortHeavyRainRead =
  | { kind: "not-record-short-heavy-rain" }
  | { kind: "non-operational"; dataStatus: "訓練" | "試験" }
  | (ReportHeader & { kind: "published" | "correction"; issuanceAreas: RainArea[]; observations: RainObservation[] })
  | (ReportHeader & { kind: "cancellation" });


/** Amount and location as published; never promote an analysis to a point measurement. */
type RainObservation = { endedAt: string; millimeters: number; qualifier: "exact" | "about" | "at-least"; description: string } & (
  { kind: "analyzed"; location: { name: string; code: string; vicinity: boolean } } |
  { kind: "measured"; location: { name: string; code: string; prefecture: string } }
);
const informationNs = "http://xml.kishou.go.jp/jmaxml1/informationBasis1/";

// Preserve namespace prefixes for the Body. For each checked Head slot,
// count unprefixed and equivalent qualified spellings together.
function headSlot(head: Record<string, unknown>, localName: string): unknown {
  return Object.entries(head).find(([name]) =>
    !name.startsWith("@_") && name.split(":").at(-1) === localName)?.[1];
}

function informationSlots(headline: unknown): [string, unknown][] {
  return headline && typeof headline === "object"
    ? Object.entries(headline).filter(([name]) =>
      !name.startsWith("@_") && name.split(":").at(-1) === "Information")
    : [];
}

function allLocalSlots(element: unknown, name: string): unknown[] {
  if (!element || typeof element !== "object") return [];
  return Object.entries(element).flatMap(([key, value]) =>
    !key.startsWith("@_") && key.split(":").at(-1) === name ? array(value) : []);
}

function containsUnsupportedAlias(element: unknown, fields: ReadonlySet<string>): boolean {
  if (!element || typeof element !== "object") return false;
  return Object.entries(element).some(([key, value]) =>
    !key.startsWith("@_") &&
    ((key !== "jmx_eb:Precipitation" && key.includes(":") && fields.has(key.split(":").at(-1)!)) ||
      array(value).some((item) => containsUnsupportedAlias(item, fields))));
}

const RAIN_HEAD_FIELDS = new Set([
  "Information", "Item", "Kind", "Condition", "Name", "Code", "Areas", "Area",
]);
const RAIN_BODY_FIELDS = new Set([
  "MeteorologicalInfos", "MeteorologicalInfo", "DateTime", "Item", "Kind",
  "Property", "Type", "PrecipitationPart", "Precipitation", "Time", "Area",
  "Station", "Name", "Code", "Status", "Location",
]);

function hasRainTagCondition(item: unknown): boolean {
  return allLocalSlots(item, "Kind").some((kind) =>
    allLocalSlots(kind, "Condition").some((condition) => {
      const value = condition && typeof condition === "object"
        ? (condition as Record<string, unknown>)["#text"] : condition;
      return typeof value === "string" && value.split(/\s+/u).includes("記録雨");
    }));
}

function exactRainInfoType(head: Record<string, unknown>, qualified?: string): string | undefined {
  const slot = headSlot(head, "InfoType");
  const raw = typeof slot === "object" && slot !== null
    ? (slot as Record<string, unknown>)["#text"] : slot;
  // Qualified scan establishes unique QName, not the product parser's
  // lexical value. Do not accept reference-introduced padding as 取消.
  return typeof raw === "string" && raw === qualified ? raw : undefined;
}

function carriesUnusedValidity(report: any, field = "ValidDateTime"): boolean {
  const head = report.Head;
  const entries: [string, unknown][] = Object.entries(head);
  const fields = entries.filter(([key]) => !key.startsWith("@_") &&
    (key === field || key.endsWith(":" + field)));
  if (fields.length !== 1) return fields.length > 1;
  const [key, value] = fields[0];
  if (Array.isArray(value)) return true;
  const prefix = key === field ? "" : key.slice(0, -(field.length + 1));
  const name = prefix ? "@_xmlns:" + prefix : "@_xmlns";
  const object = value && typeof value === "object" ? value as Record<string, unknown> : null;
  const uri = object?.[name] ?? head[name] ?? report[name];
  // A foreign or unresolved lookalike is not a valid replacement for this slot.
  if (uri !== informationNs) return true;
  if (!object) return unusedHeadFieldHasValue(value);
  for (const k of Object.keys(object)) {
    if (k === "#text" || k === "@_xmlns" || k.startsWith("@_xmlns:")) continue;
    return true;
  }
  return unusedHeadFieldHasValue(object["#text"]);
}

const bodyNs = "http://xml.kishou.go.jp/jmaxml1/body/meteorology1/";
const elementsNs = "http://xml.kishou.go.jp/jmaxml1/elementBasis1/";
const displayText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 240 && !/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u.test(v);

function observationsFromBody(body: any, issued: string): RainObservation[] | null {
  if (body?.["@_xmlns"] !== bodyNs || body?.["@_xmlns:jmx_eb"] !== elementsNs) return null;
  const groups = array(body.MeteorologicalInfos).filter((x: any) => x?.["@_type"] === "観測実況");
  const out: RainObservation[] = [];
  for (const group of groups as any[]) for (const info of array(group.MeteorologicalInfo) as any[]) {
    if (!timestamp(info?.DateTime) || Date.parse(info.DateTime) > Date.parse(issued)) return null;
    for (const item of array(info.Item) as any[]) {
      const properties = array(item?.Kind?.Property);
      // A redundant namespace declaration still makes FXP expose a
      // scalar as an object. Don't silently omit such a rain observation.
      if (properties.some((x: any) => x?.Type?.["#text"] === "雨の実況")) return null;
      for (const prop of properties.filter((x: any) => x?.Type === "雨の実況") as any[]) {
        const part = prop.PrecipitationPart;
        const rain = part?.["jmx_eb:Precipitation"];
        const amount = rain?.["#text"];
        if (!timestamp(part?.Time) || Date.parse(part.Time) > Date.parse(info.DateTime) ||
            rain?.["@_unit"] !== "mm" || !displayText(rain?.["@_description"]) ||
            typeof amount !== "string" || !/^\d{1,4}(?:\.\d{1,2})?$/u.test(amount)) return null;
        const c = rain["@_condition"];
        const qualifier = c === undefined ? "exact" : c === "約" ? "about" : c === "以上" ? "at-least" : null;
        if (!qualifier) return null;
        const base = { endedAt: part.Time as string, millimeters: Number(amount), qualifier, description: rain["@_description"].trim() } as const;
        const area = item?.Area, station = item?.Station;
        if (rain["@_type"] === "前１時間解析雨量") {
          if (station || area?.["@_codeType"] !== "気象・地震・火山情報／市町村等" ||
              !displayText(area.Name) || typeof area.Code !== "string" || !/^\d{7}$/u.test(area.Code) ||
              (area.Status !== undefined && area.Status !== "付近") || qualifier === "exact") return null;
          out.push({ ...base, kind: "analyzed", location: { name: area.Name.trim(), code: area.Code, vicinity: area.Status === "付近" } });
        } else if (rain["@_type"] === "前１時間降水量") {
          const sc = station?.Code;
          if (area || !displayText(station?.Name) || !displayText(station?.Location) ||
              sc?.["@_type"] !== "アメダス地点番号" || typeof sc?.["#text"] !== "string" ||
              !/^\d{5}$/u.test(sc["#text"]) || qualifier !== "exact") return null;
          out.push({ ...base, kind: "measured", location: { name: station.Name.trim(), code: sc["#text"], prefecture: station.Location.trim() } });
        } else return null;
      }
    }
  }
  return out.length ? out : null;
}

// Official operation table (2026-12-09): legacy VPOA50 (通番18) EventID
// is the issuing-office abbreviation plus the series' first and this
// bulletin's report times (JST, yyyyMMddHHmm each), Serial n(1..).
// Modern VPBS50 (通番82) EventID is an arbitrary per-phenomenon unique
// string (a branch suffix after "_" may be appended), Serial n(1..).
// Refuse malformed or clock-inconsistent IDs, including for cancellations.
// This verifies the header, not whether a preceding report was found.
function eventStamp(v: string): boolean {
  const m = /^(\d{4})(\d{2})(\d{2})([01]\d|2[0-3])([0-5]\d)$/u.exec(v);
  if (!m) return false;
  const day = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === `${m[1]}-${m[2]}-${m[3]}`;
}
function legacyEventId(v: unknown, issuedAt: string): v is string {
  if (typeof v !== "string") return false;
  const m = /^[A-Z]+(\d{12})_(\d{12})$/u.exec(v);
  if (!m || !eventStamp(m[1]) || !eventStamp(m[2]) || m[1] > m[2]) return false;
  // Callers validate the report clock first. Compare at JST minute precision
  // (official examples can carry seconds and equivalent zones must agree).
  const reportJst = new Date(Date.parse(issuedAt) + 9 * 60 * 60_000);
  return reportJst.toISOString().slice(0, 16).replace(/[-T:]/gu, "") === m[2];
}
function modernEventId(v: unknown): v is string {
  return displayText(v) && !/\s/u.test(v);
}

function timestamp(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/u.exec(v);
  if (!m) return false;
  const day = new Date(m[1] + "-" + m[2] + "-" + m[3] + "T00:00:00Z");
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === v.slice(0, 10)
    && Number.isFinite(Date.parse(v));
}

/**
 * Read one supplied JMA VPBS50 report. No network, alert dispatch, geographical match,
 * reconciliation, or active/all-clear classification. Never infer an expiry from its age.
 */
export function readShortHeavyRainBulletin(xml: string, source: SourceInfo, nowMs: number): Result<ShortHeavyRainRead> {
  const bad = (message: string) => err<never>("parse", message, source);
  if (!url.test(source.url) || !Number.isFinite(nowMs)) return bad("invalid VPBS50 source or reference time");
  if (xml.length > 1_000_000 || /<!DOCTYPE|<!ENTITY/u.test(xml) || XMLValidator.validate(xml) !== true) {
    return bad("invalid VPBS50 XML");
  }
  try {
    const report = parseBulletinXml(parser, xml)?.Report;
    if (report?.["@_xmlns"] !== "http://xml.kishou.go.jp/jmaxml1/" ||
        report?.Head?.["@_xmlns"] !== informationNs ||
        report?.Control?.Title !== "府県気象防災速報") return bad("unexpected VPBS50 control");
    const status = report.Control.Status;
    const offices = readJmaControlOffices(xml, "meteorology1");
    if (!offices.status || offices.status !== status) return bad("unverified VPBS50 Control/Status");
    if (status === "訓練" || status === "試験") return ok({ kind: "non-operational", dataStatus: status }, source);
    if (status !== "通常") return bad("unknown VPBS50 data status");
    if (!offices.classificationQualified) return bad("unverified VPBS50 subtype header");
    const head = report.Head;
    if (head.InfoKind !== "気象解説情報" || head.InfoKindVersion !== "1.5_0" ||
        typeof head.Title !== "string" || !head.Title.trim()) return bad("unsupported VPBS50 header");
    const infoType = exactRainInfoType(head, offices.infoType);
    if (infoType !== "発表" && infoType !== "訂正" && infoType !== "取消") {
      return bad("unverified VPBS50 publication type");
    }
    const headline = headSlot(head, "Headline") as { Information?: unknown } | undefined;
    const titleMatches = head.Title.endsWith(titleSuffix);
    const hasTitleControls = /[\u0000-\u001f\u007f]/.test(head.Title);
    const blocks = informationSlots(headline);
    const tagBlocks = blocks.flatMap(([, value]) => array(value))
      .filter((block: any) => block?.["@_type"] === "情報タグ");
    const contradictionItems = tagBlocks.flatMap((block) => allLocalSlots(block, "Item"));
    const tagItems = tagBlocks.flatMap((block: any) => array(block.Item))
      .filter((item: any) => typeof item?.Kind?.Condition === "string" &&
        item.Kind.Condition.split(/\s+/u).includes("記録雨"));
    if (!titleMatches) {
      if (contradictionItems.some(hasRainTagCondition)) return bad("VPBS50 rain title and information tags disagree");
      // An unclassified cancellation without a tagged subtype must never read as all-clear.
      if (infoType === "取消" && !/気象防災速報（[^（）]+）$/u.test(head.Title)) {
        return bad("unclassified VPBS50 cancellation");
      }
      // Another qualified subtype does not expose its heading in this
      // result. Do not let its display prefix abort record-rain lookup.
      if (hasTitleControls && !/気象防災速報（[^（）\u0000-\u001f\u007f]+）$/u.test(head.Title)) {
        return bad("unsupported VPBS50 header");
      }
      return ok({ kind: "not-record-short-heavy-rain" }, source);
    }
    if (hasTitleControls) return bad("unsupported VPBS50 record-rain title");
    // A qualified alias can disprove another subtype, but don't broaden
    // the historical publication body/heading parser in this header check.
    if (infoType !== "取消" && (headline !== head.Headline ||
        contradictionItems.some((item) => hasRainTagCondition(item) && !tagItems.includes(item)) ||
        containsUnsupportedAlias(headline, RAIN_HEAD_FIELDS) ||
        containsUnsupportedAlias(report.Body, RAIN_BODY_FIELDS))) {
      return bad("unsupported VPBS50 record-rain payload representation");
    }
    // Row 82 leaves TargetDTDubious/TargetDuration/ValidDateTime
    // unused for record rain; a valued, duplicated, or non-scalar
    // one must not be silently ignored. Other VPBS50 subtypes
    // returned above keep their own contract.
    for (const field of ["TargetDTDubious", "TargetDuration",
        "ValidDateTime"]) {
      if (carriesUnusedValidity(report, field)) {
        return bad(`VPBS50 record-rain bulletin carries a ${field}; the official operation table leaves it unused`);
      }
    }
    // Row 82 report time carries note 1 (a few minutes of error);
    // transmission is a separate system clock, so no order is
    // required between them (legacy VPOA50 sample likewise).
    const { DateTime: sent } = report.Control;
    // Row 82 prescribes both offices; a missing, empty, duplicated,
    // non-scalar, or wrong-namespace one leaves the issuing
    // identity unproven. Local-office names are kept verbatim.
    const office = offices.editorial;
    if (!timestamp(sent) || !sent.endsWith("Z") || Date.parse(sent) > nowMs ||
        !offices.headerQualified || !office || !offices.publishing ||
        /[\u0000-\u001f\u007f]/.test(office) ||
        /[\u0000-\u001f\u007f]/.test(offices.publishing) ||
        !timestamp(head.ReportDateTime) || Date.parse(head.ReportDateTime) > nowMs ||
        !timestamp(head.TargetDateTime) || Date.parse(head.TargetDateTime) !== Date.parse(head.ReportDateTime) ||
        !modernEventId(head.EventID) ||
        typeof head.Serial !== "string" || !/^[1-9]\d*$/u.test(head.Serial)) {
      return bad("missing or inconsistent VPBS50 report metadata");
    }
    const attribution = { ...source, publishedAt: head.ReportDateTime };
    const metadata: ReportHeader = { title: head.Title, eventId: head.EventID, serial: head.Serial,
      issuedAt: head.ReportDateTime, transmittedAt: sent, editorialOffice: office, source: attribution };
    if (infoType === "取消") return ok({ ...metadata, kind: "cancellation" }, attribution);
    const kind = infoType === "発表" ? "published" : infoType === "訂正" ? "correction" : null;
    if (!kind || !tagItems.length) return bad("missing VPBS50 rain tag or unsupported bulletin type");
    const areas = new Map<string, RainArea>();
    for (const item of tagItems as any[]) {
      if (item.Kind.Name !== "情報タグ" || item.Areas?.["@_codeType"] !== "気象情報／府県予報区・細分区域等") {
        return bad("unknown VPBS50 rain tag area kind");
      }
      const rows = array(item.Areas.Area);
      if (!rows.length) return bad("missing VPBS50 rain tag area");
      for (const a of rows as any[]) {
        if (typeof a?.Name !== "string" || !a.Name.trim() ||
            /[\u0000-\u001f\u007f]/.test(a.Name.trim()) || typeof a?.Code !== "string" ||
            !/^\d{6}$/u.test(a.Code) || (areas.has(a.Code) && areas.get(a.Code)?.name !== a.Name.trim())) {
          return bad("invalid VPBS50 rain tag area");
        }
        areas.set(a.Code, { name: a.Name.trim(), code: a.Code });
      }
    }
    const observations = observationsFromBody(report.Body, head.ReportDateTime);
    if (!observations) return bad("missing or invalid VPBS50 rain observations");
    return ok({ ...metadata, kind, issuanceAreas: [...areas.values()], observations }, attribution);
  } catch {
    return bad("cannot decode VPBS50 XML");
  }
}


const legacyUrl = /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_VPOA50_\d{6}\.xml$/u;
const legacyTitle = "記録的短時間大雨情報";
const legacyArea = legacyTitle + "（発表細分）";

/**
 * Separate official transitional bulletin. The legacy examples encode the report
 * text in Headline.Text, not structured Body precipitation. Preserve it verbatim
 * (after trimming whitespace); do not synthesize measurements or pair generations.
 */
export function readLegacyShortHeavyRainBulletin(xml: string, source: SourceInfo, nowMs: number): Result<
  | { kind: "non-operational"; dataStatus: "訓練" | "試験" }
  | (ReportHeader & { kind: "published" | "correction"; issuanceAreas: RainArea[]; officialHeadline: string })
  | (ReportHeader & { kind: "cancellation" })
> {
  const bad = (message: string) => err<never>("parse", message, source);
  if (!legacyUrl.test(source.url) || !Number.isFinite(nowMs) || xml.length > 1_000_000 ||
      /<!DOCTYPE|<!ENTITY/u.test(xml) || XMLValidator.validate(xml) !== true) return bad("invalid VPOA50 XML or source");
  try {
    const report = parseBulletinXml(parser, xml)?.Report;
    const ctl = report?.Control, head = report?.Head;
    if (report?.["@_xmlns"] !== "http://xml.kishou.go.jp/jmaxml1/" ||
        head?.["@_xmlns"] !== informationNs ||
        ctl?.Title !== legacyTitle || head.InfoKind !== legacyTitle || head.InfoKindVersion !== "1.0_0" ||
        !displayText(head.Title) || !head.Title.endsWith(legacyTitle)) return bad("unsupported VPOA50 header");
    const offices = readJmaControlOffices(xml, "meteorology1");
    if (!offices.status || offices.status !== ctl.Status) return bad("unverified VPOA50 Control/Status");
    if (ctl.Status === "訓練" || ctl.Status === "試験") return ok({ kind: "non-operational", dataStatus: ctl.Status }, source);
    // Row 18 leaves TargetDTDubious/TargetDuration/ValidDateTime
    // unused for VPOA50 record rain.
    for (const field of ["TargetDTDubious", "TargetDuration",
        "ValidDateTime"]) {
      if (carriesUnusedValidity(report, field)) {
        return bad(`VPOA50 record-rain bulletin carries a ${field}; the official operation table leaves it unused`);
      }
    }
    // The official 2011 sample has report time after transmission; do not require their order.
    // Row 18 prescribes both offices, as in the VPBS50 reader above.
    // Keep the historical display bound before normalizing the decoded
    // text. Lexical padding was trimmed by parser, but a reference can
    // decode to padding or a control character subsequently.
    const officeSlot = Object.entries(ctl).find(([name]) =>
      !name.startsWith("@_") && name.split(":").at(-1) === "EditorialOffice")?.[1];
    const officeText = typeof officeSlot === "object" && officeSlot !== null
      ? (officeSlot as Record<string, unknown>)["#text"] : officeSlot;
    if (ctl.Status !== "通常" || !timestamp(ctl.DateTime) || !ctl.DateTime.endsWith("Z") ||
        Date.parse(ctl.DateTime) > nowMs || !timestamp(head.ReportDateTime) || Date.parse(head.ReportDateTime) > nowMs ||
        !timestamp(head.TargetDateTime) || Date.parse(head.TargetDateTime) !== Date.parse(head.ReportDateTime) ||
        !offices.headerQualified || !offices.editorial || !displayText(officeText) || !offices.publishing ||
        /[\u0000-\u001f\u007f]/.test(offices.publishing) ||
        !legacyEventId(head.EventID, head.ReportDateTime) || typeof head.Serial !== "string" ||
        !/^[1-9]\d*$/u.test(head.Serial)) return bad("missing VPOA50 report metadata");
    const infoType = exactRainInfoType(head, offices.infoType);
    const headline = head.Headline;
    const attribution = { ...source, publishedAt: head.ReportDateTime };
    const metadata: ReportHeader = { title: head.Title, eventId: head.EventID, serial: head.Serial,
      issuedAt: head.ReportDateTime, transmittedAt: ctl.DateTime, editorialOffice: officeText.trim(), source: attribution };
    if (infoType === "取消") return ok({ ...metadata, kind: "cancellation" }, attribution);
    const kind = infoType === "発表" ? "published" : infoType === "訂正" ? "correction" : null;
    if (containsUnsupportedAlias(headline, RAIN_HEAD_FIELDS)) {
      return bad("unsupported VPOA50 record-rain Headline representation");
    }
    const description = headline?.Text;
    if (!kind || typeof description !== "string" || !description.trim() || description.length > 6000 ||
        /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u.test(description)) return bad("missing VPOA50 official headline");
    const areas = new Map<string, RainArea>();
    const blocks = array(headline?.Information).filter((x: any) => x?.["@_type"] === legacyArea);
    for (const block of blocks as any[]) for (const item of array(block.Item) as any[]) {
      if (item?.Kind?.Name !== legacyTitle || item.Kind.Code !== "1" || item.Kind.Condition !== "発表" ||
          item.Areas?.["@_codeType"] !== "気象情報／府県予報区・細分区域等") return bad("invalid VPOA50 issuance area kind");
      for (const a of array(item.Areas.Area) as any[]) {
        if (!displayText(a?.Name) || typeof a.Code !== "string" || !/^\d{6}$/u.test(a.Code) ||
            (areas.has(a.Code) && areas.get(a.Code)?.name !== a.Name.trim())) return bad("invalid VPOA50 issuance area");
        areas.set(a.Code, { name: a.Name.trim(), code: a.Code });
      }
    }
    if (!areas.size) return bad("missing VPOA50 issuance area");
    return ok({ ...metadata, kind, issuanceAreas: [...areas.values()], officialHeadline: description.trim() }, attribution);
  } catch {
    return bad("cannot decode VPOA50 XML");
  }
}

const feed = "https://www.data.jma.go.jp/developer/xml/feed/extra_l.xml";
const feedSource = "気象庁防災情報XML（加工）";
const maxDocuments = 8;
const caveat = "確認できた随時長期フィードの発表・訂正・取消を表示します。未掲載・取消は安全や降雨の終了を意味しません。並行配信の新旧電文は別表示で、同一事象を照合していません。";
type RainBulletin = Extract<ShortHeavyRainRead, ReportHeader>;
type LegacyRainBulletin = Extract<Extract<ReturnType<typeof readLegacyShortHeavyRainBulletin>, { ok: true }>["data"], ReportHeader>;
export interface ShortHeavyRainFeedRead {
  state: "bulletins-in-feed" | "no-record-rain-in-inspected-documents" | "no-supported-bulletin-in-feed";
  bulletins: RainBulletin[];
  matchingEntries: number;
  fetched: number;
  uncheckedEntries: number;
  /** Parallel legacy publications; not independently counted incidents. */
  legacyBulletins: LegacyRainBulletin[];
  crossGenerationIdentity: CrossGenerationRainIdentity;
  legacyMatchingEntries: number;
  legacyFetched: number;
  uncheckedLegacyEntries: number;
  /** @deprecated Use uncheckedLegacyEntries; legacy documents outside the cap. */
  unsupportedLegacyEntries: number;
  interpretation: string;
}

/**
 * Inspect at most eight national documents across current VPBS50 and transitional VPOA50.
 * VPBS50 is shared by unrelated reports. Classify by header; never pair formats,
 * keep official publication/correction/cancellation separate and do not infer
 * current conditions, point-level alerts, expiry, or all-clear.
 */
export async function getShortHeavyRainBulletins(options: { fetchFn?: FetchFn; nowMs?: number } = {}): Promise<Result<ShortHeavyRainFeedRead>> {
  // Entry-point validation like the other core getters: only
  // `undefined` means "omitted". A null options object must not
  // throw, and a non-function fetchFn / non-finite nowMs must not
  // be misreported as a network/parse failure (or, when no
  // document matches, silently pass as "no bulletin in feed").
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if (options.fetchFn !== undefined && typeof options.fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  if (options.nowMs !== undefined && !Number.isFinite(options.nowMs)) {
    return err("invalid-input", "nowMs must be a finite number");
  }
  const fetchFn = options.fetchFn ?? fetch;
  const noRedirect: FetchFn = (input, init) => fetchFn(input, { ...init, redirect: "error" });
  const atom = withErrorSource(await fetchXmlText(feed, noRedirect), feedSource, feed);
  if (!atom.ok) return atom;
  const attribution = { ...atom.source, name: feedSource };
  if (XMLValidator.validate(atom.data) !== true || /<!DOCTYPE|<!ENTITY/u.test(atom.data)) {
    return err("parse", "invalid JMA feed XML", attribution);
  }
  const parsed = parseFeed(atom.data, feed);
  if (!parsed.ok) return err(parsed.error.kind, parsed.error.message, attribution);
  type DocumentEntry = { link: string; epoch: number; generation: "modern" | "legacy" };
  const entries = new Map<string, DocumentEntry>();
  let matchingEntries = 0, legacyMatchingEntries = 0;
  for (const entry of parsed.data) {
    const generation = /VPBS50/u.test(entry.link) ? "modern" : /VPOA50/u.test(entry.link) ? "legacy" : null;
    if (!generation) continue;
    if (!(generation === "modern" ? url : legacyUrl).test(entry.link) || !timestamp(entry.updated)) {
      return err("parse", `invalid ${generation === "modern" ? "VPBS50" : "VPOA50"} feed entry`, attribution);
    }
    const epoch = Date.parse(entry.updated);
    const previous = entries.get(entry.link);
    if (previous) {
      if (previous.epoch !== epoch) return err("parse", "conflicting JMA record rain feed timestamps", attribution);
      continue;
    }
    entries.set(entry.link, { link: entry.link, epoch, generation });
    if (generation === "modern") matchingEntries++;
    else legacyMatchingEntries++;
  }
  const sorted = [...entries.values()].sort((a, b) => b.epoch - a.epoch || a.link.localeCompare(b.link));
  const bulletins: RainBulletin[] = [], legacyBulletins: LegacyRainBulletin[] = [];
  let fetched = 0, legacyFetched = 0;
  for (const { link, generation } of sorted.slice(0, maxDocuments)) {
    const loaded = withErrorSource(await fetchXmlText(link, noRedirect), feedSource, link);
    if (!loaded.ok) return loaded;
    const source = { ...loaded.source, name: feedSource };
    if (generation === "legacy") {
      const decoded = readLegacyShortHeavyRainBulletin(loaded.data, source, options.nowMs ?? Date.now());
      if (!decoded.ok) return decoded;
      legacyFetched++;
      if ("issuedAt" in decoded.data) legacyBulletins.push(decoded.data);
    } else {
      const decoded = readShortHeavyRainBulletin(loaded.data, source, options.nowMs ?? Date.now());
      if (!decoded.ok) return decoded;
      fetched++;
      if ("issuedAt" in decoded.data) bulletins.push(decoded.data);
    }
  }
  const uncheckedLegacyEntries = legacyMatchingEntries - legacyFetched;
  return ok({
    state: bulletins.length || legacyBulletins.length ? "bulletins-in-feed"
      : fetched || legacyFetched ? "no-record-rain-in-inspected-documents"
      : "no-supported-bulletin-in-feed",
    bulletins, matchingEntries, fetched, uncheckedEntries: matchingEntries - fetched,
    legacyBulletins, legacyMatchingEntries, legacyFetched, uncheckedLegacyEntries,
    crossGenerationIdentity: assessCrossGenerationRainIdentity(bulletins, legacyBulletins),
    unsupportedLegacyEntries: uncheckedLegacyEntries, interpretation: caveat,
  }, attribution);
}
