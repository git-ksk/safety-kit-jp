import {
  err,
  fetchText,
  isOptionsObject,
  ok,
  withErrorSource,
  type FetchFn,
  type Result,
  type SourceInfo,
} from "./types.js";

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
 * Terms check (2026-12-09): the endpoint is not mentioned in the GSI
 * content terms (国土地理院コンテンツ利用規約, revised 2025-11-20,
 * PDL1.0), which instead say content obtained via API integration
 * with external databases follows the provider's terms. GSI has
 * explained (gsi-cyberjapan/gsimaps issue #29) that address search in
 * GSI Maps uses the University of Tokyo CSIS Simple Geocoding
 * experiment. Its terms (https://geocode.csis.u-tokyo.ac.jp/home/
 * simple-geocoding/simple-geocoding-tems-of-use/) count developers /
 * providers / users of software that calls the engine indirectly as
 * participants, and require a visible "CSISシンプルジオコーディング
 * 実験を利用" notice (with a link where possible) in standalone and
 * web applications; the experiment may be limited or ended without
 * notice. That is why GSI_ADDRESS_SEARCH_SOURCE_NAME carries the CSIS
 * notice: every output path prints it as the source attribution.
 * Distribution note: each user's environment calls the endpoint
 * directly (no proxy, no bundled results); the address string is sent
 * to GSI. Do not add caching/redistribution of results or bulk
 * lookups without re-checking these terms.
 *
 * The search is fuzzy: unrelated candidates are mixed in and the
 * first hit is NOT guaranteed to be the intended address. That is why
 * this module always returns the full candidate list plus an explicit
 * `selection` (see selectGeocodeCandidate) instead of silently
 * picking one coordinate.
 */

export const GSI_ADDRESS_SEARCH_URL =
  "https://msearch.gsi.go.jp/address-search/AddressSearch";

export const GSI_ADDRESS_SEARCH_SOURCE_NAME =
  "国土地理院 住所検索（地理院地図）／CSISシンプルジオコーディング実験を利用";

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
 *   in a safe containment relation with the query: either the query
 *   adds only 番地-level detail beyond the matched title (e.g.
 *   高島2丁目16-1 vs 高島）, or the title adds only the prefecture
 *   the query omitted (e.g. 横浜市西区高島 vs 神奈川県横浜市西区高島）.
 *   A city-level title contained in a detailed query is NOT enough:
 *   its coordinate can be kilometers from the intended address.
 * - "single": the search returned exactly one candidate AND it is
 *   in the safe containment relation above. A lone unrelated
 *   candidate is "ambiguous", never auto-adopted. Callers should
 *   still show the matched title.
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
 * Remainder allowed when the query extends beyond the matched
 * title: only 番地-level detail (丁目/番地/番/号 and hyphenated
 * numbers, e.g. "2丁目16-1", "-1", "16番地3"). If the remainder
 * contains place names （西区高島...), the title matched at a coarser
 * level than the query (city/ward) and its coordinate may be
 * kilometers away, so it must not be auto-selected.
 */
const ADDRESS_DETAIL_REMAINDER =
  /^(\d+丁目)?\d*(番地|番|号)?(-\d+(番地|番|号)?)*$/;

/** Remainder allowed when the title extends beyond the query: only
 * the prefecture the query omitted. */
const PREFECTURE_ONLY = /^(北海道|東京都|大阪府|京都府|.{2,3}県)$/;

function isSafeContainment(q: string, t: string): boolean {
  if (t.length === 0 || q.length === 0) return false;
  if (q.startsWith(t)) {
    const rest = q.slice(t.length);
    return /\d/.test(rest) && ADDRESS_DETAIL_REMAINDER.test(rest);
  }
  if (t.endsWith(q)) {
    return PREFECTURE_ONLY.test(t.slice(0, t.length - q.length));
  }
  return false;
}

/**
 * Decide whether one candidate may be picked automatically for a
 * query. Fail-closed: anything short of a unique exact match or a
 * unique safe-containment match (see isSafeContainment) is
 * "ambiguous" — including a lone unrelated candidate and a
 * city-level title contained in a detailed query.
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
  const containment = candidates.filter((c) =>
    isSafeContainment(q, normalizeAddressForMatch(c.title)),
  );
  if (containment.length === 1) {
    return candidates.length === 1
      ? { kind: "single", candidate: containment[0] }
      : { kind: "normalized-match", candidate: containment[0] };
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
  const source: SourceInfo = {
    name: GSI_ADDRESS_SEARCH_SOURCE_NAME,
    // Base endpoint only: the queried address is user input and is
    // deliberately not echoed back inside the source URL.
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  const fail = (
    kind: "parse" | "not-found",
    message: string,
  ): Result<GeocodeData> => err(kind, message, source);
  let doc: unknown;
  try {
    doc = JSON.parse(jsonText);
  } catch (e) {
    return fail(
      "parse",
      `failed to parse GSI address-search JSON: ${(e as Error).message}`,
    );
  }
  if (!Array.isArray(doc)) {
    return fail("parse", "GSI address-search response was not an array");
  }
  if (doc.length === 0) {
    return fail(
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
    return fail(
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
    source,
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
  // Only `undefined` means "omitted": an explicit null (or any
  // non-object) is invalid input, never a raw TypeError.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if ((options as { fetchFn?: unknown }).fetchFn !== undefined &&
      typeof (options as { fetchFn?: unknown }).fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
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
  if (!res.ok)
    return withErrorSource(
      res,
      GSI_ADDRESS_SEARCH_SOURCE_NAME,
      GSI_ADDRESS_SEARCH_URL,
    );
  return parseGeocodeResponse(res.data, query, GSI_ADDRESS_SEARCH_URL);
}
