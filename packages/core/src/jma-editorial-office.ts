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

function qualifiedText(
  name: "EditorialOffice" | "PublishingOffice" | "Status" | "InfoType",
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
  // Office fields are validated independently as required scalars.
  "Title", "DateTime", "Status",
]);
const CLASS_CONTROL = new Set(["Title"]);
const CLASS_HEAD = new Set(["Title", "InfoType", "InfoKind", "InfoKindVersion", "Headline"]);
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
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(parent)) {
    const localName = name.split(":").at(-1)!;
    if (name.startsWith("@_") || !slots.has(localName)) continue;
    if (seen.has(localName) || Array.isArray(value)) return false;
    seen.add(localName);
    const element = record(value);
    const scopes = element ? [element, parent, root] : [parent, root];
    if (namespace(name, scopes) !== expected) return false;
  }
  return true;
}

type BodyDictionary = "meteorology1" | "seismology1" | "volcanology1";
const BODY_PAYLOAD = new Set(["Warning", "MeteorologicalInfos", "Tsunami", "VolcanoInfo"]);

// A present Body belongs to this product's JMA dictionary. Keep the
// inherited-jmaxml1 and genuinely namespace-less compatibility forms;
// an explicit namespace reset in a qualified report is not legacy.
function bodyQualified(root: RecordNode, reportNs: string | null, dictionary: BodyDictionary): boolean {
  const bodies = Object.entries(root).filter(([name]) =>
    !name.startsWith("@_") && name.split(":").at(-1) === "Body");
  if (bodies.length === 0) return true;
  const body = singleChild(root, "Body");
  if (!body) return false;
  const element = record(body.value);
  const ns = namespace(body.name, element ? [element, root] : [root]);
  const officialNs = JMX + "body/" + dictionary + "/";
  if (ns !== reportNs && !(reportNs === JMX && ns === officialNs)) return false;
  if (!element) return true;
  return bodyDescendantsQualified(element, [element, root], ns, true);
}

// Every element under Body must sit in Body's namespace, except
// the official elementBasis1/addition1 extension elements. The
// ordinary parser strips prefixes, so a foreign-namespace
// Status/Kind/Area lookalike nested under a genuine Warning or
// Tsunami must never be read as content (e.g. an all-clear the
// bulletin never issued). Payload elements themselves are only
// ever accepted in Body's own namespace.
function bodyDescendantsQualified(
  parent: RecordNode, scopes: RecordNode[], ns: string | null, direct: boolean,
): boolean {
  let tsunamiCount = 0;
  for (const [childName, childValue] of Object.entries(parent)) {
    if (childName.startsWith("@_") || childName === "#text") continue;
    const local = childName.split(":").at(-1)!;
    const items = Array.isArray(childValue) ? childValue : [childValue];
    if (direct && local === "Tsunami" && (tsunamiCount += items.length) > 1) {
      return false;
    }
    for (const item of items) {
      const child = record(item);
      const childScopes = child ? [child, ...scopes] : scopes;
      const childNs = namespace(childName, childScopes);
      if (childNs !== ns &&
          (ns === null || BODY_PAYLOAD.has(local) ||
           (childNs !== JMX + "elementBasis1/" &&
            childNs !== JMX + "addition1/"))) {
        return false;
      }
      if (child && !bodyDescendantsQualified(child, childScopes, ns, false)) {
        return false;
      }
    }
  }
  return true;
}

// Headline children (Text/Information) and everything under
// them (Item/Kind/Areas/Area/Name/Code/Condition) carry the
// areas, kinds and wording headline-only parsers present.
// Every element must sit in the same namespace as Head itself;
// a foreign-namespace lookalike at any depth must not supply
// them, because the ordinary parser strips prefixes.
function headlineQualified(
  head: RecordNode, root: RecordNode, headNs: string | null,
): boolean {
  const headlines = Object.entries(head).filter(([name]) =>
    !name.startsWith("@_") && name.split(":").at(-1) === "Headline");
  const count = headlines.reduce(
    (n, [, value]) => n + (Array.isArray(value) ? value.length : 1), 0);
  if (count === 0) return true;
  if (count !== 1) return false;
  const element = record(headlines[0][1]);
  if (!element) return true;
  const texts = Object.entries(element)
    .filter(([name]) => !name.startsWith("@_") && name.split(":").at(-1) === "Text")
    .reduce((n, [, value]) => n + (Array.isArray(value) ? value.length : 1), 0);
  if (texts > 1) return false;
  return headlineDescendantsQualified(element, [element, head, root], headNs);
}

function headlineDescendantsQualified(
  parent: RecordNode, scopes: RecordNode[], headNs: string | null,
): boolean {
  for (const [childName, childValue] of Object.entries(parent)) {
    if (childName.startsWith("@_") || childName === "#text") continue;
    const items = Array.isArray(childValue) ? childValue : [childValue];
    for (const item of items) {
      const child = record(item);
      const childScopes = child ? [child, ...scopes] : scopes;
      if (namespace(childName, childScopes) !== headNs) return false;
      if (child && !headlineDescendantsQualified(child, childScopes, headNs)) {
        return false;
      }
    }
  }
  return true;
}

/** Validate the header and extract qualified Control text in one pass. */
export function readJmaControlOffices(
  xml: string,
  dictionary: BodyDictionary,
): { editorial?: string; publishing?: string; status?: string; infoType?: string; headerQualified: boolean; classificationQualified?: boolean } {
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
    const qualifiedHead = head && headRecord &&
      namespace(head.name, [headRecord, root]) === headNs ? headRecord : undefined;
    const headerQualified = !!qualifiedHead &&
      slotsQualified(metadata, root, CONTROL_SLOTS, ns) &&
      slotsQualified(qualifiedHead, root, HEAD_SLOTS, headNs) &&
      headlineQualified(qualifiedHead, root, headNs) &&
      bodyQualified(root, ns, dictionary);
    return {
      editorial: qualifiedText("EditorialOffice", metadata, root, ns),
      publishing: qualifiedText("PublishingOffice", metadata, root, ns),
      status: qualifiedText("Status", metadata, root, ns),
      infoType: qualifiedHead ? qualifiedText("InfoType", qualifiedHead, root, headNs) : undefined,
      headerQualified,
      classificationQualified: !!qualifiedHead &&
        slotsQualified(metadata, root, CLASS_CONTROL, ns) &&
        slotsQualified(qualifiedHead, root, CLASS_HEAD, headNs) &&
        headlineQualified(qualifiedHead, root, headNs),
    };
  } catch {
    return { headerQualified: false };
  }
}

/** Editorial office eligibility only; never use it as a tsunami event key. */
export function isJmaEditorialOffice(name: string | undefined, tsunami = false): boolean {
  return name === HEAD_OFFICE || (tsunami && name === OSAKA_OFFICE);
}
