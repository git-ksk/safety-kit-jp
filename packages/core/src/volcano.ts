import { XMLParser, XMLValidator } from "fast-xml-parser";
import { parseBulletinXml } from "./xml-text.js";

export interface VolcanoKind { name: string; code: string }
export interface VolcanoArea { name: string; code: string }
export interface VolcanoAreaNotice {
  area: VolcanoArea;
  kind: VolcanoKind;
  lastKind?: VolcanoKind;
}

export type VolcanoBulletin =
  | { status: "exercise" }
  | { status: "withdrawn"; eventId: string; issuedAt: string; title: string }
  | {
      status: "issued" | "corrected";
      eventId: string;
      /** Control.DateTime: transmission ordering, not the public report clock. */
      issuedAt: string;
      reportDateTime: string;
      editorialOffice: string;
      title: string;
      volcano: VolcanoAreaNotice;
      municipalities: VolcanoAreaNotice[];
    };

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  processEntities: false,
  removeNSPrefix: true,
  trimValues: true,
});
const INFO_KIND = "噴火警報・予報";
const VOLCANO = "噴火警報・予報（対象火山）";
const MUNICIPAL = "噴火警報・予報（対象市町村等）";

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid VFVO50 element");
  return value as Record<string, unknown>;
}

function string(value: unknown, pattern?: RegExp): string {
  if (typeof value !== "string" || !value.trim() || (pattern && !pattern.test(value))) throw new Error("Invalid VFVO50 text");
  return value;
}

function list(value: unknown): unknown[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function kind(value: unknown): VolcanoKind {
  const item = record(value);
  return { name: string(item.Name), code: string(item.Code, /^\d{2}$/) };
}

function notices(section: Record<string, unknown>, codeType: string, codePattern: RegExp): VolcanoAreaNotice[] {
  const result: VolcanoAreaNotice[] = [];
  const seen = new Set<string>();
  const items = list(section.Item);
  if (!items.length) throw new Error("Empty VFVO50 scope");
  for (const value of items) {
    const item = record(value);
    const areaList = record(item.Areas);
    if (areaList["@_codeType"] !== codeType) throw new Error("Unrecognized VFVO50 area code type");
    const current = kind(item.Kind);
    const lastKind = item.LastKind === undefined ? undefined : kind(item.LastKind);
    const areas = list(areaList.Area);
    if (!areas.length) throw new Error("Empty VFVO50 area list");
    for (const value of areas) {
      const area = record(value);
      const code = string(area.Code, codePattern);
      if (seen.has(code)) throw new Error("Ambiguous VFVO50 area");
      seen.add(code);
      result.push({ area: { code, name: string(area.Name) }, kind: current, ...(lastKind ? { lastKind } : {}) });
    }
  }
  return result;
}

/**
 * Parse one VFVO50 1.0_0 bulletin (JMA 2026-12-09 official worked examples).
 * Returned information is historical issuance content, never a current
 * hazard assessment. VFVO50 admits 発表 and 訂正, not 取消. The official
 * operation table (2026-12-09, 通番45) sets EventID to the volcano
 * number and leaves Serial unused ("-"), so a valued Serial is outside
 * the official operation and is refused, never silently ignored.
 * Issuance containing "警報解除" stays verbatim.
 * https://xml.kishou.go.jp/jmaxml_guide_20261209_head_control_list.pdf
 * Municipality absence is not safety nor a zero-warning assertion.
 */
export function parseVolcanoBulletin(xml: string): VolcanoBulletin {
  if (/<\s*!(?:DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error("Invalid VFVO50 XML");
  }
  const { Control, Head, Body } = record(record(parseBulletinXml(parser, xml)).Report);
  const control = record(Control);
  const head = record(Head);
  if (control.Title !== INFO_KIND || head.InfoKind !== INFO_KIND || head.InfoKindVersion !== "1.0_0") {
    throw new Error("Unrecognized VFVO50 bulletin");
  }
  if (control.Status === "訓練" || control.Status === "試験") return { status: "exercise" };
  if (control.Status !== "通常") throw new Error("Unrecognized VFVO50 status");
  const serial = head.Serial;
  if (serial !== undefined && !(typeof serial === "string" && !serial.trim())) {
    throw new Error("VFVO50 bulletin carries a Serial; the official operation table leaves Serial unused");
  }
  const eventId = string(head.EventID, /^\d{3}$/);
  const title = string(head.Title);
  const issuedAt = string(control.DateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const issuedMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedMs) || new Date(issuedMs).toISOString() !== issuedAt.replace("Z", ".000Z")) {
    throw new Error("Invalid VFVO50 issuance time");
  }
  if (head.InfoType !== "発表" && head.InfoType !== "訂正") throw new Error("Unrecognized VFVO50 info type");
  const editorialOffice = string(control.EditorialOffice);
  const reportDateTime = string(head.ReportDateTime, /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/u);
  const reportMs = Date.parse(reportDateTime);
  const day = reportDateTime.slice(0, 10);
  const midnight = Date.parse(day + "T00:00:00Z");
  if (!Number.isFinite(reportMs) || !Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new Error("Invalid VFVO50 report time");
  }
  // Q-01 slice 15: TargetDateTime and the report/transmission order
  // were unchecked, unlike the sibling tornado/rain/river parsers.
  // Every archived VFVO50 bulletin (three official worked examples
  // and the real 2026-11-04 Meakandake bulletin) carries
  // TargetDateTime equal to the report instant and a transmission
  // clock 16-40 s after it; no nil-target form is defined for
  // VFVO50 (that exception belongs to tsunami/typhoon). A missing,
  // duplicated, non-scalar or disagreeing target leaves which
  // instant the bulletin describes unproven, and a transmission
  // clock before the report instant cannot order the bulletin
  // against the feed history that sorts by issuedAt. Refuse rather
  // than present an unorderable bulletin; the observations reader
  // turns this into a parse error for the whole query, never a
  // false "no warning". Exercise bulletins returned above, so
  // synthetic clocks there stay skipped.
  const targetDateTime = string(head.TargetDateTime, /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/u);
  const targetMs = Date.parse(targetDateTime);
  const targetDay = targetDateTime.slice(0, 10);
  const targetMidnight = Date.parse(targetDay + "T00:00:00Z");
  if (!Number.isFinite(targetMs) || !Number.isFinite(targetMidnight) ||
      new Date(targetMidnight).toISOString().slice(0, 10) !== targetDay ||
      targetMs !== reportMs || reportMs > issuedMs) {
    throw new Error("Invalid VFVO50 target time or transmission order");
  }
  const rows = list(record(Body).VolcanoInfo).map(record);
  const volcanoRows = rows.filter(row => row["@_type"] === VOLCANO);
  const municipalRows = rows.filter(row => row["@_type"] === MUNICIPAL);
  if (volcanoRows.length !== 1 || municipalRows.length > 1) throw new Error("Ambiguous VFVO50 scope");
  const volcanoes = notices(volcanoRows[0], "火山名", /^\d{3}$/);
  if (volcanoes.length !== 1 || volcanoes[0].area.code !== eventId) throw new Error("VFVO50 event mismatch");
  const municipalities = municipalRows.length ? notices(municipalRows[0], "気象・地震・火山情報／市町村等", /^\d{7}$/) : [];
  return { status: head.InfoType === "訂正" ? "corrected" : "issued", eventId, title, issuedAt, reportDateTime, editorialOffice, volcano: volcanoes[0], municipalities };
}
