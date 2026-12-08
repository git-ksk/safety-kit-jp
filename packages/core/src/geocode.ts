import { err, fetchText, ok, type FetchFn, type Result } from "./types.js";

/**
 * Address geocoding via the GSI (国土地理院) address-search endpoint
 * used by 地理院地図 (GSI Maps):
 *   GET https://msearch.gsi.go.jp/address-search/AddressSearch?q=<address>
 *
 * ⚠️ Experimental external dependency — read before relying on this.
 * This endpoint is NOT officially published as a public API. GSI's
 * stated position (github.com/gsi-cyberjapan/gsimaps issues #29/#113)
 * is that it exists primarily for 地理院地図 itself, may change or stop
 * without notice, and has no specific published rate limit. We use it
 * because no official free Japanese address-geocoding API offers the
 * same coverage, but callers must treat it as best-effort: on any
 * failure this module fails closed ({ ok: false }) and never
 * fabricates coordinates. Make a single request per lookup and do not
 * bulk-geocode against it.
 *
 * The search is fuzzy: unrelated candidates are mixed in and the
 * first hit is NOT guaranteed to be the intended address. That is why
 * this module always returns the full candidate list plus an explicit
 * `selection` (see selectGeocodeCandidate) instead of silently
 * picking one coordinate.
 */

export const GSI_ADDRESS_SEARCH_URL =
  "https://msearch.gsi.go.jp/address-search/AddressSearch";

export interface GeocodeCandidate {
  /** Address / place title as returned by GSI, e.g. 神奈川県横浜市西区高島 */
  title: string;
  lat: number;
  lon: number;
  /** GSI address code; omitted when the endpoint returns an empty code */
  addressCode?: string;
}

/**
 * How (and whether) a single candidate may be picked automatically:
 * - "exact": exactly one candidate whose normalized title equals the
 *   normalized query (see normalizeAddressForMatch).
 * - "normalized-match": no exact title, but exactly one candidate
 *   whose normalized title is a suffix of the query or vice versa
 *   (e.g. the query omitted the prefecture, or added 番地 details
 *   beyond the matched title).
 * - "single": the search returned exactly one candidate. Its title
 *   may differ from the query (e.g. 高島2丁目16-1 matched as
 *   高島二丁目１６番), so callers should still show the matched title.
 * - "ambiguous": multiple plausible candidates and no unique match.
 *   Callers must NOT pick one silently; show the candidates and ask
 *   for a more specific address.
 */
export type GeocodeSelection =
  | {
      kind: "exact" | "normalized-match" | "single";
      candidate: GeocodeCandidate;
    }
  | { kind: "ambiguous"; candidates: GeocodeCandidate[] };

export interface GeocodeData {
  /** The trimmed query address as searched */
  query: string;
  /** All valid candidates, in endpoint order, exact duplicates removed */
  candidates: GeocodeCandidate[];
  selection: GeocodeSelection;
}

const KANJI_DIGITS: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** Convert a run of kanji numerals (一, 二十三, 百五, ...) to a number. */
function kanjiNumeralToNumber(run: string): number | undefined {
  let total = 0;
  let current = 0;
  for (const ch of run) {
    if (ch in KANJI_DIGITS) {
      current = KANJI_DIGITS[ch];
    } else if (ch === "十" || ch === "百" || ch === "千") {
      const unit = ch === "十" ? 10 : ch === "百" ? 100 : 1000;
      total += (current === 0 ? 1 : current) * unit;
      current = 0;
    } else {
      return undefined;
    }
  }
  return total + current;
}

/**
 * Normalize an address/title for match comparison only (never for
 * display): NFKC (full-width digits/letters to ASCII), whitespace and
 * punctuation removed, kanji numerals converted to digits
 * (二丁目 -> 2丁目), and a trailing 番地/番/号 dropped. This is a
 * deliberately small, predictable normalization — it does not try to
 * resolve 丁目/番地/号 structure or old/new place names.
 */
export function normalizeAddressForMatch(value: string): string {
  let s = value.normalize("NFKC").toLowerCase();
  s = s.replace(/[\s、,，・]/g, "");
  s = s.replace(/[‐‑‒–—―]/g, "-");
  // Only numerals in address positions (丁目/番地/番/号), so place
  // names containing kanji numerals (千代田, 一宮, ...) are untouched.
  s = s.replace(/[一二三四五六七八九十百千]+(?=丁目|番地|番|号)/g, (run) => {
    const n = kanjiNumeralToNumber(run);
    return n === undefined ? run : String(n);
  });
  s = s.replace(/(番地|番|号)$/, "");
  return s;
}

/**
 * Decide whether one candidate may be picked automatically for a
 * query. Fail-closed: anything short of a unique exact/normalized
 * match (or a single returned candidate) is "ambiguous".
 */
export function selectGeocodeCandidate(
  query: string,
  candidates: GeocodeCandidate[],
): GeocodeSelection {
  const q = normalizeAddressForMatch(query);
  const exact = candidates.filter(
    (c) => normalizeAddressForMatch(c.title) === q,
  );
  if (exact.length === 1) return { kind: "exact", candidate: exact[0] };
  if (exact.length > 1) return { kind: "ambiguous", candidates };
  if (candidates.length === 1) {
    return { kind: "single", candidate: candidates[0] };
  }
  const containment = candidates.filter((c) => {
    const t = normalizeAddressForMatch(c.title);
    return t.length > 0 && (t.endsWith(q) || q.startsWith(t));
  });
  if (containment.length === 1) {
    return { kind: "normalized-match", candidate: containment[0] };
  }
  return { kind: "ambiguous", candidates };
}

/**
 * Parse a GSI address-search response (GeoJSON Feature array;
 * geometry.coordinates is [lon, lat]). Exported for tests.
 * Empty result = explicit not-found; a non-empty response with no
 * usable feature = parse error. Coordinates are never fabricated.
 */
export function parseGeocodeResponse(
  jsonText: string,
  query: string,
  sourceUrl: string,
): Result<GeocodeData> {
  let doc: unknown;
  try {
    doc = JSON.parse(jsonText);
  } catch (e) {
    return err(
      "parse",
      `failed to parse GSI address-search JSON: ${(e as Error).message}`,
    );
  }
  if (!Array.isArray(doc)) {
    return err("parse", "GSI address-search response was not an array");
  }
  if (doc.length === 0) {
    return err(
      "not-found",
      `no geocoding candidate found for address: ${query}`,
    );
  }
  const candidates: GeocodeCandidate[] = [];
  const seen = new Set<string>();
  for (const feature of doc as any[]) {
    const title = feature?.properties?.title;
    const coords = feature?.geometry?.coordinates;
    if (typeof title !== "string" || title.trim().length === 0) continue;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const [lon, lat] = coords;
    if (
      typeof lat !== "number" ||
      typeof lon !== "number" ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      lat < -90 ||
      lat > 90 ||
      lon < -180 ||
      lon > 180
    ) {
      continue;
    }
    const addressCode = feature?.properties?.addressCode;
    const candidate: GeocodeCandidate = {
      title: title.trim(),
      lat,
      lon,
      ...(typeof addressCode === "string" && addressCode.length > 0
        ? { addressCode }
        : {}),
    };
    const key = `${candidate.title}\0${candidate.lat}\0${candidate.lon}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }
  if (candidates.length === 0) {
    return err(
      "parse",
      "GSI address-search response contained no usable candidate",
    );
  }
  return ok(
    {
      query,
      candidates,
      selection: selectGeocodeCandidate(query, candidates),
    },
    {
      name: "国土地理院 住所検索（地理院地図）",
      // Base endpoint only: the queried address is user input and is
      // deliberately not echoed back inside the source URL.
      url: sourceUrl,
      retrievedAt: new Date().toISOString(),
    },
  );
}

export interface GeocodeAddressOptions {
  fetchFn?: FetchFn;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

/**
 * Geocode a Japanese address to candidate coordinates.
 *
 * Returns the full candidate list plus `selection`; check
 * `selection.kind` before using a coordinate, and surface the matched
 * title to the user. See the module header for the unofficial-API
 * caveat: this can stop working without notice, in which case it
 * fails closed rather than guessing.
 */
export async function geocodeAddress(
  address: string,
  options: GeocodeAddressOptions = {},
): Promise<Result<GeocodeData>> {
  if (typeof address !== "string" || address.trim().length === 0) {
    return err("invalid-input", "address must be a non-empty string");
  }
  const query = address.trim();
  if (query.length > 200) {
    return err(
      "invalid-input",
      `address must be at most 200 characters, got ${query.length}`,
    );
  }
  const fetchFn = options.fetchFn ?? fetch;
  const url = `${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent(query)}`;
  const res = await fetchText(url, fetchFn, options.timeoutMs);
  if (!res.ok) return res;
  return parseGeocodeResponse(res.data, query, GSI_ADDRESS_SEARCH_URL);
}
