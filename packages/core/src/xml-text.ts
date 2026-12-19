/**
 * Decode XML character references in already-parsed values.
 *
 * Some test fixtures of historical bulletins represent
 * bulletin text as numeric character references (&#x5674;...), which
 * fast-xml-parser leaves untouched with processEntities:false.
 * Decoding after parsing keeps the document structure fixed: a decoded
 * "<" or "&" is text, never markup, and is never re-scanned, so
 * "&#38;lt;" stays the literal text "&lt;".
 * References outside the XML 1.0 character range throw, so callers
 * fail closed instead of fabricating a character.
 */
export class InvalidXmlCharacterReferenceError extends Error {}

const NAMED: Record<string, string> = {
  lt: "<", gt: ">", quot: '"', apos: "'", amp: "&",
};

function isValidXmlChar(cp: number): boolean {
  // DEL and the C1 controls (U+007F-U+009F) are legal XML 1.0 but
  // never legitimate bulletin/address text: like the C0 controls
  // rejected below, they would reach terminals and notification
  // bodies verbatim (Q-09 slice 61), so references to them fail
  // closed too. U+00A0 and above stay accepted as before.
  // Bidi controls (LRM/RLM, embeddings, overrides, isolates) are
  // likewise never legitimate bulletin/address text and can spoof
  // display order in terminals and notifications (slice 65).
  // Zero-width joiner/non-joiner stay accepted as before.
  if (cp === 0x200e || cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069)) return false;
  return cp === 0x9 || cp === 0xa || cp === 0xd ||
    (cp >= 0x20 && cp <= 0x7e) ||
    (cp >= 0xa0 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff);
}

function decodeText(value: string): string {
  return value.replace(
    /&#x([0-9a-fA-F]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/g,
    (_m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED[name];
      const cp = parseInt(hex ?? dec!, hex !== undefined ? 16 : 10);
      if (!isValidXmlChar(cp)) {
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
 * Comments, processing instructions, and CDATA sections are literal
 * text, so references there are not references at all and stay
 * accepted. Throws InvalidXmlCharacterReferenceError, the same
 * error parseBulletinXml has always raised for these inputs.
 */
export function validateXmlCharacterReferences(xml: string): void {
  // Raw characters XML 1.0 forbids (C0 controls other than tab/LF/CR,
  // plus DEL/C1 controls per slice 61,
  // U+FFFE/U+FFFF) are invalid everywhere, including CDATA and
  // comments: a raw ESC in a headline or address would otherwise
  // reach terminals and notification bodies verbatim. Tab, LF, and
  // CR remain accepted as before.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufffe\uffff]/u.test(xml)) {
    throw new InvalidXmlCharacterReferenceError("raw control character in XML");
  }
  xml.replace(
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|&#x([0-9a-fA-F]+);|&#(\d+);|&(?!(?:lt|gt|quot|apos|amp);)/gu,
    (part, hex: string | undefined, dec: string | undefined) => {
      if (part === "&") {
        throw new InvalidXmlCharacterReferenceError("Invalid XML character reference");
      }
      if (hex !== undefined || dec !== undefined) {
        const cp = parseInt(hex ?? dec!, hex !== undefined ? 16 : 10);
        if (!isValidXmlChar(cp)) {
          throw new InvalidXmlCharacterReferenceError("invalid numeric character reference");
        }
      }
      return part;
    },
  );
}

/** Recursively decode character references in every string value. */
function decodeXmlCharacterReferences<T>(value: T): T {
  if (typeof value === "string") return decodeText(value) as T;
  if (Array.isArray(value)) return value.map(decodeXmlCharacterReferences) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[k] = decodeXmlCharacterReferences(v);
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
