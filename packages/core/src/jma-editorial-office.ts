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
const ELEMENT_BASIS = JMX + "elementBasis1/";
const ADDITION = JMX + "addition1/";
// Keys that the prefix-stripping product parsers read. An opaque extension
// may not stand in for these fields. Where the XSD references elementBasis,
// a consumed element is allowed only at its corresponding parent.
const BODY_FIELDS = new Set([
  "Area", "AreaClass", "Areas", "ArrivalTime", "Axes", "Axis", "BasePoint",
  "Category", "CenterPart", "Circle", "City", "ClassPart", "Code", "Condition",
  "Coordinate", "DateTime", "Direction", "FirstHeight", "Forecast",
  "IntensityClass", "Item", "Kind", "LastKind", "Location", "MaxHeight",
  "MeteorologicalInfo", "MeteorologicalInfos", "Name", "NameKana", "Number",
  "Precipitation", "PrecipitationPart", "Pressure", "ProbabilityCircle",
  "Property", "Radius", "Remark", "Revise", "Speed", "Station", "Status",
  "Text", "Time", "Tsunami", "TsunamiHeight", "Type", "TyphoonClass",
  "TyphoonNamePart", "VolcanoInfo", "Warning", "WarningAreaPart", "WindPart",
  "WindSpeed",
]);
const BODY_EB_PARENTS: Partial<Record<string, readonly string[]>> = {
  AreaClass: ["ClassPart"],
  Axes: ["Circle", "ProbabilityCircle"],
  Axis: ["Axes"],
  BasePoint: ["Circle", "ProbabilityCircle"],
  Circle: ["Area", "TargetArea", "WarningAreaPart"],
  Coordinate: ["Area", "CenterPart", "Coordinate", "CoordinatePart", "Station", "TargetArea"],
  DateTime: ["WindAboveCrater"],
  Direction: ["Axis", "CenterPart", "LongAxis", "ShortAxis"],
  IntensityClass: ["ClassPart"],
  Precipitation: ["Base", "Becoming", "ClimateValuesPart", "Local", "PrecipitationForecastPart", "PrecipitationPart", "SubArea", "Temporary"],
  Pressure: ["Base", "Becoming", "CenterPart", "IsobarPart", "Local", "PressurePart", "SubArea", "Temporary"],
  Radius: ["Axis", "CenterPart", "LongAxis", "ShortAxis"],
  Speed: ["CenterPart"],
  Text: ["SignificantClimateElement"],
  TsunamiHeight: ["CurrentHeight", "FirstHeight", "MaxHeight"],
  TyphoonClass: ["ClassPart"],
  WindSpeed: ["Base", "Becoming", "Local", "SubArea", "Temporary", "WarningAreaPart", "WindAboveCraterElements", "WindForecastPart", "WindPart", "WindSpeedPart"],
};
// Typed values used by the supported readers. In the official body
// dictionaries these positions reference elementBasis, not a lexical prefix
// or a local element. Retain the historic inherited/namespace-less forms.
const METEO_TYPED_EB: Partial<Record<string, readonly string[]>> = {
  CenterPart: ["Coordinate", "Direction", "Pressure", "Radius", "Speed"],
  ClassPart: ["AreaClass", "IntensityClass", "TyphoonClass"],
  PrecipitationPart: ["Precipitation"],
  ProbabilityCircle: ["Axes", "BasePoint"],
  WarningAreaPart: ["Circle", "WindSpeed"],
  WindPart: ["WindSpeed"],
};
function isTypedBasisSlot(
  bodyNs: string | null, parentName: string, parentNs: string | null, local: string,
): boolean {
  if (parentNs === ELEMENT_BASIS && bodyNs === JMX + "body/meteorology1/") {
    return ((parentName === "Circle" || parentName === "ProbabilityCircle") &&
      (local === "Axes" || local === "BasePoint")) ||
      (parentName === "Axes" && local === "Axis") ||
      (parentName === "Axis" && (local === "Direction" || local === "Radius"));
  }
  return (bodyNs === JMX + "body/meteorology1/" &&
    METEO_TYPED_EB[parentName]?.includes(local) === true) ||
    (bodyNs === JMX + "body/seismology1/" && parentName === "MaxHeight" &&
     local === "TsunamiHeight");
}
const HEADLINE_FIELDS = new Set([
  "Area", "Areas", "Code", "Condition", "Information", "Item", "Kind", "Name", "Text",
]);
const AREA_GEOMETRY = new Set(["Circle", "Coordinate", "Line", "Polygon"]);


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
  return bodyDescendantsQualified(element, [element, root], ns, "Body", ns);
}

// Every element under Body must sit in Body's namespace, except
// the official elementBasis1/addition1 extension elements. The
// ordinary parser strips prefixes, so a foreign-namespace
// Status/Kind/Area lookalike nested under a genuine Warning or
// Tsunami must never be read as content (e.g. an all-clear the
// bulletin never issued). Payload elements themselves are only
// ever accepted in Body's own namespace.
function bodyDescendantsQualified(
  parent: RecordNode, scopes: RecordNode[], ns: string | null, parentName: string, parentNs: string | null,
): boolean {
  let tsunamiCount = 0;
  for (const [childName, childValue] of Object.entries(parent)) {
    if (childName.startsWith("@_") || childName === "#text") continue;
    const local = childName.split(":").at(-1)!;
    const items = Array.isArray(childValue) ? childValue : [childValue];
    if (parentName === "Body" && local === "Tsunami" && (tsunamiCount += items.length) > 1) {
      return false;
    }
    for (const item of items) {
      const child = record(item);
      const childScopes = child ? [child, ...scopes] : scopes;
      const childNs = namespace(childName, childScopes);
      if (childNs === undefined) return false;
      if (childNs !== ELEMENT_BASIS &&
          isTypedBasisSlot(ns, parentName, parentNs, local)) return false;
      if (childNs !== ns) {
        const protectsContent = BODY_FIELDS.has(local);
        const extension = childNs === ELEMENT_BASIS
          ? !protectsContent || BODY_EB_PARENTS[local]?.includes(parentName)
          : childNs === ADDITION && !protectsContent;
        if (ns === null || !extension) return false;
      }
      if (child && !bodyDescendantsQualified(child, childScopes, ns, local, childNs)) {
        return false;
      }
    }
  }
  return true;
}

// Headline children (Text/Information) and everything under
// them (Item/Kind/Areas/Area/Name/Code/Condition) carry the
// areas, kinds and wording headline-only parsers present.
// Consumed fields belong to Head. Preserve the XSD's elementBasis
// area geometry and scoped addition wildcard without letting a
// lookalike in either namespace supply an interpreted field.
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
  return headlineDescendantsQualified(element, [element, head, root], headNs, "Headline", headNs);
}

function headlineDescendantsQualified(
  parent: RecordNode, scopes: RecordNode[], headNs: string | null,
  parentName: string, parentNs: string | null,
): boolean {
  for (const [childName, childValue] of Object.entries(parent)) {
    if (childName.startsWith("@_") || childName === "#text") continue;
    const items = Array.isArray(childValue) ? childValue : [childValue];
    for (const item of items) {
      const child = record(item);
      const childScopes = child ? [child, ...scopes] : scopes;
      const childNs = namespace(childName, childScopes);
      if (childNs === undefined) return false;
      const local = childName.split(":").at(-1)!;
      if (HEADLINE_FIELDS.has(local) && childNs !== headNs) return false;
      if (childNs !== parentNs &&
          !(headNs !== null &&
            ((parentNs === headNs && parentName === "Area" &&
              childNs === ELEMENT_BASIS && AREA_GEOMETRY.has(local)) ||
             (childNs === ADDITION &&
              ((parentNs === headNs && parentName === "Item") ||
               (parentNs === ELEMENT_BASIS && (parentName === "Circle" || parentName === "Axis" ||
               parentName === "LongAxis" || parentName === "ShortAxis"))))))) {
        return false;
      }
      if (child && !headlineDescendantsQualified(child, childScopes, headNs, local, childNs)) {
        return false;
      }
    }
  }
  return true;
}

// The ordinary parser strips attribute prefixes. Check only attributes
// read by the product readers, at their interpreted parent/child slots.
// Namespace declarations and metadata at unrelated slots are not data.
const NUMERIC = ["type", "unit", "condition"];
const CONSUMED_ATTRIBUTES: ReadonlyMap<string, readonly string[]> = new Map([
  ["Body/Warning", ["type"]],
  ["Body/VolcanoInfo", ["type"]],
  ["Body/MeteorologicalInfos", ["type"]],
  ["Headline/Information", ["type"]],
  ["Item/Areas", ["codeType"]],
  ["Item/Area", ["codeType"]],
  ["Station/Code", ["type"]],
  ["PrecipitationPart/Precipitation", ["type", "unit", "description", "condition"]],
  ["MaxHeight/TsunamiHeight", ["description", "unit", "condition"]],
  ["MeteorologicalInfo/DateTime", ["type"]],
  ["Property/WarningAreaPart", ["type"]],
  ["CenterPart/Coordinate", ["type", "condition"]],
  ["CenterPart/Direction", ["condition"]],
  ["CenterPart/Pressure", NUMERIC],
  ["CenterPart/Speed", NUMERIC],
  ["ProbabilityCircle/BasePoint", ["type"]],
  ["Axis/Direction", ["condition"]],
  ["Axis/Radius", NUMERIC],
  ["WindPart/WindSpeed", NUMERIC],
]);
function attributesQualified(node: RecordNode, local: string, parent: string): boolean {
  const consumed = CONSUMED_ATTRIBUTES.get(parent + "/" + local);
  for (const [name, value] of Object.entries(node)) {
    if (name.startsWith("@_")) {
      if (name === "@_xmlns" || name.startsWith("@_xmlns:")) continue;
      if (name.includes(":") && consumed?.includes(name.split(":").at(-1)!)) return false;
      continue;
    }
    if (name === "#text") continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      const child = record(item);
      if (child && !attributesQualified(child, name.split(":").at(-1)!, local)) return false;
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
      attributesQualified(root, "Report", "") &&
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
        attributesQualified(qualifiedHead, "Head", "Report") &&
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
