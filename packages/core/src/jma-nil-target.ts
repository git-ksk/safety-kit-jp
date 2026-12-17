import { XMLParser } from "fast-xml-parser";

const XSI = "http://www.w3.org/2001/XMLSchema-instance";
const JMX = "http://xml.kishou.go.jp/jmaxml1/";
const INFORMATION_BASIS = JMX + "informationBasis1/";

// Only used for an object-shaped optional clock after XML validation and
// DTD rejection. Preserve qualified names for this namespace-sensitive
// check without changing the ordinary bulletin parser or its body contract.
const qualifiedParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  trimValues: false,
});

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function singleChild(parent: Record<string, unknown>, localName: string) {
  const keys = Object.keys(parent).filter((key) =>
    !key.startsWith("@_") && key.split(":").at(-1) === localName);
  if (keys.length !== 1) return undefined;
  const element = record(parent[keys[0]]);
  return element === undefined ? undefined : { name: keys[0], element };
}

function namespace(name: string, scopes: Record<string, unknown>[]): unknown {
  const parts = name.split(":");
  if (parts.length > 2) return undefined;
  const prefix = parts.length === 2 ? parts[0] : undefined;
  if (prefix === "xml" || prefix === "xmlns" || prefix === "") return undefined;
  const binding = prefix === undefined ? "@_xmlns" : "@_xmlns:" + prefix;
  // First scope declaring the prefix wins, including a rebind on the target.
  return scopes.find((scope) => Object.hasOwn(scope, binding))?.[binding];
}

/** Match only the JMAXML TargetDateTime xsi:nil form; never an actual clock. */
export function isJmaNilTargetDateTime(xml: string, compact: unknown): boolean {
  const candidate = record(compact);
  if (!candidate || typeof candidate["@_nil"] !== "string") return false;
  try {
    const parsed = record(qualifiedParser.parse(xml));
    const report = parsed && singleChild(parsed, "Report");
    if (!report || namespace(report.name, [report.element]) !== JMX) return false;
    const head = singleChild(report.element, "Head");
    if (!head || namespace(head.name, [head.element, report.element]) !== INFORMATION_BASIS) return false;
    const target = singleChild(head.element, "TargetDateTime");
    if (!target) return false;
    const scopes = [target.element, head.element, report.element];
    if (namespace(target.name, scopes) !== INFORMATION_BASIS) return false;
    const fields = Object.keys(target.element).filter((key) =>
      key !== "@_xmlns" && !key.startsWith("@_xmlns:"));
    if (fields.length !== 1) return false;
    const attribute = /^@_([^:]+):nil$/u.exec(fields[0]);
    if (!attribute || namespace(attribute[1] + ":nil", scopes) !== XSI) return false;
    const value = target.element[fields[0]];
    return typeof value === "string" && ["true", "1"].includes(value.trim());
  } catch {
    return false;
  }
}
