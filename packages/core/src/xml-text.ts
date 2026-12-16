/**
 * Decode XML character references in already-parsed values.
 *
 * Some archives (e.g. the 気象庁防災情報XMLデータベース) re-encode
 * bulletin text as numeric character references (&#x5674;...), which
 * fast-xml-parser leaves untouched with processEntities:false.
 * Decoding after parsing keeps the document structure fixed: a decoded
 * "<" or "&" is text, never markup, and is never re-scanned, so
 * "&#38;lt;" stays the literal text "&lt;".
 * References outside the XML 1.0 character range throw, so callers
 * fail closed instead of fabricating a character.
 */
const NAMED: Record<string, string> = {
  lt: "<", gt: ">", quot: '"', apos: "'", amp: "&",
};

function decodeText(value: string): string {
  return value.replace(
    /&#x([0-9a-fA-F]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/g,
    (_m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED[name];
      const cp = parseInt(hex ?? dec!, hex !== undefined ? 16 : 10);
      const validXmlChar =
        cp === 0x9 || cp === 0xa || cp === 0xd ||
        (cp >= 0x20 && cp <= 0xd7ff) ||
        (cp >= 0xe000 && cp <= 0xfffd) ||
        (cp >= 0x10000 && cp <= 0x10ffff);
      if (!validXmlChar) {
        throw new Error(`invalid numeric character reference: &#${hex !== undefined ? "x" + hex : dec};`);
      }
      return String.fromCodePoint(cp);
    },
  );
}

/** Recursively decode character references in every string value. */
export function decodeXmlCharacterReferences<T>(value: T): T {
  if (typeof value === "string") return decodeText(value) as T;
  if (Array.isArray(value)) return value.map(decodeXmlCharacterReferences) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeXmlCharacterReferences(v);
    return out as T;
  }
  return value;
}
