import { XMLParser } from "fast-xml-parser";
import { parseBulletinXml } from "./xml-text.js";

const JMX = "http://xml.kishou.go.jp/jmaxml1/";
const INFORMATION_BASIS = JMX + "informationBasis1/";
const HEAD_OFFICE = "気象庁本庁";
const OSAKA_OFFICE = "大阪管区気象台";

// Only called after XML validation/DTD rejection. The ordinary parsed
// bulletin strips prefixes, so it cannot establish this field's namespace.
const qualifiedParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  // Namespace bindings are exact URIs, not trim-normalized values.
  trimValues: false,
});

type RecordNode = Record<string, unknown>;
function record(value: unknown): RecordNode | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as RecordNode : undefined;
}

function singleChild(parent: RecordNode, localName: string) {
  const names = Object.keys(parent).filter((key) =>
    !key.startsWith("@_") && key.split(":").at(-1) === localName);
  if (names.length !== 1 || Array.isArray(parent[names[0]])) return undefined;
  return { name: names[0], value: parent[names[0]] };
}

// null is the namespace-less legacy fixture form; undefined is an invalid
// or unresolved qualified name and must never match that legacy form.
function namespace(name: string, scopes: RecordNode[]): string | null | undefined {
  const parts = name.split(":");
  if (parts.length > 2 || parts.includes("")) return undefined;
  const prefix = parts.length === 2 ? parts[0] : undefined;
  if (prefix === "xml" || prefix === "xmlns") return undefined;
  const binding = prefix === undefined ? "@_xmlns" : "@_xmlns:" + prefix;
  const value = scopes.find((scope) => Object.hasOwn(scope, binding))?.[binding];
  if (typeof value === "string" && value !== "") return value;
  return prefix === undefined ? null : undefined;
}

function singleOffice(
  name: "EditorialOffice" | "PublishingOffice",
  metadata: RecordNode,
  root: RecordNode,
  ns: string | null,
): string | undefined {
  const office = singleChild(metadata, name);
  if (!office) return undefined;
  const element = record(office.value);
  if (namespace(office.name, element ? [element, metadata, root] : [metadata, root]) !== ns) {
    return undefined;
  }
  // Namespace declarations are not data attributes. Don't accept
  // mixed content, xsi:nil, or any other attribute as scalar text.
  if (element && Object.keys(element).some((key) =>
    key !== "#text" && key !== "@_xmlns" && !key.startsWith("@_xmlns:"))) return undefined;
  const value = element ? element["#text"] : office.value;
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

const CONTROL_SLOTS = new Set([
  "Title", "DateTime", "Status", "EditorialOffice", "PublishingOffice",
]);
const HEAD_SLOTS = new Set([
  "Title", "ReportDateTime", "TargetDateTime", "ValidDateTime",
  "TargetDuration", "TargetDTDubious", "EventID", "InfoType", "Serial",
  "InfoKind", "InfoKindVersion", "Headline",
]);

// Every identity/clock slot that is present must sit in the namespace
// the official form assigns it (Control in jmaxml1, Head in
// informationBasis1; both namespace-less in the legacy form). The
// ordinary parser strips prefixes, so without this a foreign-namespace
// InfoType/Status/clock lookalike would be read as the JMA field --
// e.g. a cancellation or all-clear the bulletin never issued.
function slotsQualified(
  parent: RecordNode, root: RecordNode,
  slots: Set<string>, expected: string | null,
): boolean {
  for (const [name, value] of Object.entries(parent)) {
    if (name.startsWith("@_") || !slots.has(name.split(":").at(-1)!)) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      const element = record(item);
      const scopes = element ? [element, parent, root] : [parent, root];
      if (namespace(name, scopes) !== expected) return false;
    }
  }
  return true;
}

/** Extract the two qualified Control office values in one pass. */
export function readJmaControlOffices(
  xml: string,
): { editorial?: string; publishing?: string; headerQualified: boolean } {
  try {
    const parsed = record(parseBulletinXml(qualifiedParser, xml));
    const report = parsed && singleChild(parsed, "Report");
    const root = record(report?.value);
    if (!report || !root) return { headerQualified: false };
    const ns = namespace(report.name, [root]);
    if (ns !== JMX && ns !== null) return { headerQualified: false };
    const control = singleChild(root, "Control");
    const metadata = record(control?.value);
    if (!control || !metadata || namespace(control.name, [metadata, root]) !== ns) return { headerQualified: false };
    const head = singleChild(root, "Head");
    const headRecord = record(head?.value);
    const headNs = ns === null ? null : INFORMATION_BASIS;
    const headerQualified = !!head && !!headRecord &&
      namespace(head.name, [headRecord, root]) === headNs &&
      slotsQualified(metadata, root, CONTROL_SLOTS, ns) &&
      slotsQualified(headRecord, root, HEAD_SLOTS, headNs);
    return {
      editorial: singleOffice("EditorialOffice", metadata, root, ns),
      publishing: singleOffice("PublishingOffice", metadata, root, ns),
      headerQualified,
    };
  } catch {
    return { headerQualified: false };
  }
}

/** Editorial office eligibility only; never use it as a tsunami event key. */
export function isJmaEditorialOffice(name: string | undefined, tsunami = false): boolean {
  return name === HEAD_OFFICE || (tsunami && name === OSAKA_OFFICE);
}
