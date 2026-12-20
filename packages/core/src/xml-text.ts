/**
 * Decode XML character references in already-parsed values.
 *
 * Some test fixtures of historical bulletins represent
 * bulletin text as numeric character references (&#x5674;...), which
 * fast-xml-parser leaves untouched with processEntities:false.
 * Decoding after parsing keeps the document structure fixed: a decoded
 * "<" or "&" is text, never markup, and is never re-scanned, so
 * "&#38;lt;" stays the literal text "&lt;".
 * Disallowed numeric references throw, so callers fail closed instead
 * of fabricating a character.
 */
export class InvalidXmlCharacterReferenceError extends Error {}

/** Fast XML validation may reject a duplicate BOM before identity checks. */
export function hasRepeatedXmlBom(xml: string): boolean {
  return xml.startsWith("\ufeff\ufeff");
}

const NAMED: Record<string, string> = {
  lt: "<", gt: ">", quot: '"', apos: "'", amp: "&",
};

// Application policy, not XML syntax: DEL/C1, every Unicode
// Bidi_Control character, invisible format characters
// (word joiner, invisible operators, zero-width no-break space),
// deprecated format controls, interlinear annotation anchors,
// invisible tag characters, script-specific invisible format
// characters, and invisible filler / soft-hyphen characters:
// every Unicode format (Cf) character except zero-width space
// and the zero-width joiners, plus the unassigned default-
// ignorable ranges around the tag and variation-selector
// blocks (assigned variation selectors stay allowed, including
// Mongolian U+180B–U+180D and U+180F). U+180E is a format
// control, not a variation selector. Also reject noncharacters,
// line/paragraph separators and U+FFFC/U+FFFD by application
// policy; an explicit U+FFFD is indistinguishable from the
// replacement marker for a decoding error here. Unpaired surrogates
// are additionally forbidden by XML 1.0 even in comments and PIs;
// the raw XML check rejects them independently of display policy.
// Valid astral characters still pass.
// Zero-width space stays allowed:
// official shelter condition text contains it.
const DISALLOWED_XML_DISPLAY_CONTROL = /[\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\ud800-\udfff\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u;
const XML_VALIDATION_TOKEN = new RegExp(
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|&#x([0-9a-fA-F]+);|&#(\d+);|&(?!(?:lt|gt|quot|apos|amp);)/u.source +
    "|" + DISALLOWED_XML_DISPLAY_CONTROL.source,
  "gu",
);

function isAllowedXmlReference(cp: number): boolean {
  const inXmlRange = cp === 0x9 || cp === 0xa || cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff);
  return inXmlRange && !DISALLOWED_XML_DISPLAY_CONTROL.test(String.fromCodePoint(cp));
}

function decodeText(value: string): string {
  return value.replace(
    /&#x([0-9a-fA-F]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/g,
    (_m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED[name];
      const cp = parseInt(hex ?? dec!, hex !== undefined ? 16 : 10);
      if (!isAllowedXmlReference(cp)) {
        throw new InvalidXmlCharacterReferenceError("invalid numeric character reference");
      }
      return String.fromCodePoint(cp);
    },
  );
}

/**
 * Reject every character/entity reference XML 1.0 does not permit in
 * a DTD-free document: undeclared entities, bare ampersands, and
 * numeric references outside the XML character range, wherever they
 * appear (text, attributes, or fields the caller never reads).
 * Comments, processing instructions and CDATA are literal, so
 * reference-like text there is not resolved. The separate application
 * policy rejects its selected controls in text, attributes and CDATA,
 * not in unconsumed comment or PI metadata. Both checks throw the
 * same error type so callers keep their existing identity holds.
 */
export function validateXmlCharacterReferences(xml: string): void {
  // A single leading BOM is a file signature, not displayed text.
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
  // Raw XML-forbidden characters remain invalid even in comments and PIs.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(xml)) {
    throw new InvalidXmlCharacterReferenceError("raw control character in XML");
  }
  xml.replace(
    XML_VALIDATION_TOKEN,
    (part, hex: string | undefined, dec: string | undefined) => {
      if (part.startsWith("<!--") || part.startsWith("<?")) return part;
      if (DISALLOWED_XML_DISPLAY_CONTROL.test(part)) {
        throw new InvalidXmlCharacterReferenceError("raw control character in XML");
      }
      if (part === "&") {
        throw new InvalidXmlCharacterReferenceError("Invalid XML character reference");
      }
      if (hex !== undefined || dec !== undefined) {
        const cp = parseInt(hex ?? dec!, hex !== undefined ? 16 : 10);
        if (!isAllowedXmlReference(cp)) {
          throw new InvalidXmlCharacterReferenceError("invalid numeric character reference");
        }
      }
      return part;
    },
  );
}

/** Recursively decode references in parsed text and attribute values. */
function decodeXmlCharacterReferences<T>(value: T): T {
  if (typeof value === "string") return decodeText(value) as T;
  if (Array.isArray(value)) return value.map(decodeXmlCharacterReferences) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      // The XML parser exposes processing instructions (including the XML
      // declaration) under ?-prefixed keys, impossible for element names.
      // Their pseudo-attributes are literal PI data, not XML references.
      out[k] = k.startsWith("?") ? v : decodeXmlCharacterReferences(v);
    }
    return out as T;
  }
  return value;
}

/**
 * For validated, DTD-free XML with processEntities:false only.
 * The parser merges CDATA and adjacent text. Escape literal ampersands
 * in CDATA before that merge, so even <![CDATA[&]]>lt; stays "&lt;".
 * Skip entire comments and processing instructions (which can contain
 * CDATA-looking text). Reject undeclared entities before text is joined.
 */
export function parseBulletinXml(parser: { parse(xml: string): any }, xml: string) {
  validateXmlCharacterReferences(xml);
  const protectedXml = xml.replace(
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>/gu,
    part => part.startsWith("<![CDATA[") ? part.replaceAll("&", "&amp;") : part,
  );
  return decodeXmlCharacterReferences(parser.parse(protectedXml));
}

/**
 * True when a Head field the official JMA operation table leaves
 * unused ("-") for a bulletin type nevertheless carries content:
 * a value, a duplicate element, attributes, or child elements
 * (including a schema:nil form, which is not an official exception
 * for these fields). Absent or a single empty element is the
 * tolerated historical form and stays accepted. A valued unused field means the
 * document is not operating as the bulletin type it claims to be --
 * e.g. a ValidDateTime expiry this parser would otherwise silently
 * ignore while presenting the bulletin as current -- so callers
 * fail closed (unknown) instead of guessing its semantics.
 */
export function unusedHeadFieldHasValue(value: unknown): boolean {
  return value !== undefined && !(typeof value === "string" && !value.trim());
}
