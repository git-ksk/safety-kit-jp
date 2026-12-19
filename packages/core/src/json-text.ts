/**
 * Strict JSON parsing for untrusted upstream responses.
 *
 * JSON.parse silently keeps the LAST value of a duplicated object
 * key, so `{"elevation":"-----","elevation":10}` reads as a real
 * elevation and the explicit no-data marker disappears. A
 * conforming producer never duplicates a key; a document that does
 * is ambiguous about which value it asserts, so it fails closed
 * like a duplicated XML element does elsewhere in core. Keys are
 * compared after escape decoding, so "a" and "\u0061" collide.
 * The same key in sibling or nested objects is ordinary JSON and
 * stays accepted, as do braces/quotes inside string values.
 * Syntax errors keep JSON.parse's own SyntaxError, unchanged.
 */
export function parseJsonStrict(text: string): unknown {
  const value: unknown = JSON.parse(text);
  assertNoDuplicateKeys(text);
  return value;
}

function assertNoDuplicateKeys(text: string): void {
  let i = 0;
  const skipWs = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i++;
  };
  const readString = (): string => {
    const start = i;
    i++; // opening quote; syntax already validated by JSON.parse
    while (text[i] !== '"') {
      if (text[i] === "\\") i++;
      i++;
    }
    i++; // closing quote
    return JSON.parse(text.slice(start, i)) as string;
  };
  const readValue = (): void => {
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const keys = new Set<string>();
      skipWs();
      if (text[i] === "}") { i++; return; }
      for (;;) {
        skipWs();
        const key = readString();
        if (keys.has(key)) {
          // Never echo the key: it is upstream text.
          throw new SyntaxError("duplicate JSON object key");
        }
        keys.add(key);
        skipWs();
        i++; // colon
        readValue();
        skipWs();
        if (text[i] === "}") { i++; return; }
        i++; // comma
      }
    } else if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") { i++; return; }
      for (;;) {
        readValue();
        skipWs();
        if (text[i] === "]") { i++; return; }
        i++; // comma
      }
    } else if (ch === '"') {
      readString();
    } else {
      // Number / true / false / null: runs to the next delimiter.
      while (i < text.length && !" \t\n\r,}]".includes(text[i])) i++;
    }
  };
  readValue();
}
