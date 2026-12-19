/**
 * Parse JSON text using this project's strict policy: reject duplicate
 * keys in each object after escape decoding. RFC 8259 recommends
 * unique object names for interoperability; JSON.parse alone keeps the
 * last value. Sibling objects can still reuse a key.
 *
 * Preserve native JSON syntax errors and all unambiguous values.
 * Keep this implementation in sync with both dependency-free PWA copies.
 */
export function parseJsonStrict(text: string): unknown {
  if (typeof text !== "string") throw new TypeError("JSON input must be a string");
  const value: unknown = JSON.parse(text);

  // Syntax is already checked by JSON.parse. Track object key sets and
  // array frames without recursion; a string before a colon is a key.
  const containers: Array<Set<string> | null> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") containers.push(new Set<string>());
    else if (ch === "[") containers.push(null);
    else if (ch === "}" || ch === "]") containers.pop();
    else if (ch === '"') {
      const start = i++;
      while (text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      const keys = containers[containers.length - 1];
      if (!keys) continue;
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1)) as string;
      // Never echo keys from upstream content.
      if (keys.has(key)) throw new SyntaxError("duplicate JSON object key");
      keys.add(key);
      i = next;
    }
  }
  return value;
}
