import { XMLParser, XMLValidator } from "fast-xml-parser";
import {
  err,
  fetchXmlText,
  isOptionsObject,
  ok,
  withErrorSource,
  type FetchFn,
  type Result,
  type SourceInfo,
} from "./types.js";
import { validateXmlCharacterReferences } from "./xml-text.js";

/**
 * Address geocoding via the CSIS Simple Geocoding experiment
 * (東京大学空間情報科学研究センター, University of Tokyo), used
 * directly:
 *   GET https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi?addr=<address>&charset=UTF8
 *
 * Terms (checked 2026-12-09): the experiment requires a visible
 * "CSISシンプルジオコーディング実験を利用" notice, with a link to
 * https://geocode.csis.u-tokyo.ac.jp/ where possible. That is why
 * CSIS_GEOCODING_SOURCE_NAME carries the notice and the source URL
 * is the CSIS home page: every output path prints both. It is an
 * experiment and may be limited or ended without notice; on any
 * failure this module fails closed ({ ok: false }) and never
 * fabricates coordinates. Make a single request per lookup and do
 * not bulk-geocode. Each user's environment calls CSIS directly
 * (no proxy, no bundled results); the address string is sent to
 * CSIS. Do not add caching/redistribution of results or bulk
 * lookups without re-checking the terms (see TERMS.md).
 *
 * Response semantics (XML): <iConf> is 3 (only a coarse level
 * matched; lower levels may not match), 4 (same-name ambiguity;
 * never adopt the first candidate unconditionally) or 5 (no
 * ambiguity; 1 and 2 are never returned). <iLvl> is the match
 * level (1=都道府県 .. 5=大字, 6=丁目・小字, 7=街区・地番, 8=号;
 * 0=レベル不明, -1=座標不明 — both official values, not breakage).
 * Coordinates can be the sentinel (-99999.9, -99999.9), so range
 * validation is mandatory. For iConf 3/4 this module never
 * auto-selects a candidate: selection is "ambiguous" and `caution`
 * explains why, so callers show the candidates instead of silently
 * picking one coordinate.
 */

export const CSIS_GEOCODING_URL =
  "https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi";

export const CSIS_GEOCODING_HOME_URL = "https://geocode.csis.u-tokyo.ac.jp/";

export const CSIS_GEOCODING_SOURCE_NAME =
  "CSISシンプルジオコーディング実験を利用（東京大学空間情報科学研究センター）";

export interface GeocodeCandidate {
  /** Address title with CSIS "/" separators removed */
  title: string;
  lat: number;
  lon: number;
  /**
   * CSIS match level (iLvl): 1=都道府県 .. 8=号, 0=レベル不明
   * (kept, but never auto-selected); omitted if absent. Candidates
   * with iLvl=-1 （座標不明） are not listed as coordinates.
   */
  level?: number;
  /**
   * @deprecated CSIS does not return an address code; kept optional
   * for shape compatibility and never set.
   */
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
  /** CSIS iConf: 3=coarse match only, 4=same-name ambiguity, 5=unambiguous */
  confidence: 3 | 4 | 5;
  /**
   * Present for iConf 3/4: why no candidate was auto-selected.
   * Callers must surface this instead of treating the first
   * candidate as the answer.
   */
  caution?: string;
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
 * (二丁目 -> 2), and 丁目/番地/番 notation unified with hyphen
 * notation (綱島西四丁目12番18号 -> 綱島西4-12-18, matching the
 * hyphen form 綱島西4-12-18). The suffix conversion applies only
 * when the suffix directly follows a digit and is followed by a
 * digit or the end of the string, and a trailing 号 / separator is
 * dropped, so place names containing those characters (三番町,
 * 千代田) are not rewritten into hyphen form. This is a deliberately
 * small, predictable normalization — it does not try to resolve
 * old/new place names or building/room detail.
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
  // Unify 丁目・番地・番 notation with hyphen notation, limited to
  // address positions (digit before, digit-or-end after) so place
  // names like 三番町 keep their 番. A trailing 号 is dropped.
  s = s.replace(/(\d)(?:丁目|番地|番)(?=\d|$)/g, "$1-");
  s = s.replace(/(\d)号$/, "$1");
  s = s.replace(/-+$/, "");
  return s;
}

/**
 * Explicit address suffixes (丁目/番地/番/号, 番地 canonicalized to
 * 番) in order. A suffix counts only in address position — followed
 * by a digit, a kanji numeral, a hyphen, or the end — so place
 * names like 三番町 or building names like 1号館 contribute none.
 * Normalization erases these suffixes, so 高島2丁目, 高島2番 and
 * 高島2 all normalize to 高島2; comparing the explicit suffixes
 * keeps a 丁目 query from auto-adopting a 番 candidate (and vice
 * versa), while a bare/hyphen form (no explicit suffix) stays
 * compatible with either, preserving 綱島西4-12-18 =
 * 綱島西四丁目12番18号.
 */
function explicitAddressSuffixes(value: string): string[] {
  const s = value.normalize("NFKC").replace(/[\u2010-\u2015]/g, "-");
  const suffixes: string[] = [];
  for (const m of s.matchAll(
    /(?:\d+|[一二三四五六七八九十百千]+)(丁目|番地|番|号)(?=\d|[一二三四五六七八九十百千]|-|$)/g,
  )) {
    suffixes.push(m[1] === "番地" ? "番" : m[1]);
  }
  return suffixes;
}

/** True unless both sides state explicit suffixes that disagree. */
function suffixesCompatible(a: string[], b: string[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Remainder allowed when the query extends beyond the matched
 * title: only 番地-level detail (after normalization this is
 * hyphenated numbers, e.g. "2-16-1", "-1", "16-3"). If the remainder
 * contains place names （西区高島...), the title matched at a coarser
 * level than the query (city/ward) and its coordinate may be
 * kilometers away, so it must not be auto-selected.
 */
const ADDRESS_DETAIL_REMAINDER =
  /^(\d+丁目)?\d*(番地|番|号)?(-\d+(番地|番|号)?)*$/;

/** Remainder allowed when the title extends beyond the query: only
 * the prefecture the query omitted. */
const PREFECTURE_ONLY = /^(北海道|東京都|大阪府|京都府|.{2,3}県)$/;

function isSafeContainment(
  q: string,
  t: string,
  querySuffixes: string[] = [],
  titleSuffixes: string[] = [],
): boolean {
  if (t.length === 0 || q.length === 0) return false;
  if (!suffixesCompatible(querySuffixes, titleSuffixes)) return false;
  if (q.startsWith(t)) {
    const rest = q.slice(t.length);
    // Digit-boundary guard: suffix erasure can leave a coarse title
    // ending in a bare digit (綱島西一丁目 -> 綱島西1); if the
    // remainder also starts with a digit, the prefix match cut
    // through a number (query 綱島西12-3-4, remainder "2-3-4") and
    // the title is a different address, not a coarser level of it.
    if (/\d$/.test(t) && /^\d/.test(rest)) return false;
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
  const querySuffixes = explicitAddressSuffixes(query);
  // A coordinate at an unknown address level cannot itself be autoselected,
  // but a plausible alternative must not be erased from the ambiguity check.
  const hasPlausibleUnknownLevel = candidates.some((c) => {
    if (c.level !== 0) return false;
    const title = normalizeAddressForMatch(c.title);
    const suffixes = explicitAddressSuffixes(c.title);
    return (title === q && suffixesCompatible(querySuffixes, suffixes)) ||
      isSafeContainment(q, title, querySuffixes, suffixes);
  });
  if (hasPlausibleUnknownLevel) return { kind: "ambiguous", candidates };
  const exact = candidates.filter(
    (c) =>
      c.level !== 0 &&
      normalizeAddressForMatch(c.title) === q &&
      suffixesCompatible(querySuffixes, explicitAddressSuffixes(c.title)),
  );
  if (exact.length === 1) return { kind: "exact", candidate: exact[0] };
  if (exact.length > 1) return { kind: "ambiguous", candidates };
  const containment = candidates.filter((c) =>
    c.level !== 0 &&
    isSafeContainment(
      q,
      normalizeAddressForMatch(c.title),
      querySuffixes,
      explicitAddressSuffixes(c.title),
    ),
  );
  if (containment.length === 1) {
    return candidates.length === 1
      ? { kind: "single", candidate: containment[0] }
      : { kind: "normalized-match", candidate: containment[0] };
  }
  return { kind: "ambiguous", candidates };
}

/** Thrown when a numeric character reference is not a valid XML char. */
class XmlDecodeError extends Error {}

/**
 * Decode XML text in a SINGLE pass: CDATA content is literal, and a
 * decoded "&" is never re-scanned, so "&#38;lt;" / "&amp;lt;" stay
 * the literal text "&lt;" instead of double-decoding to "<".
 * Numeric character references outside the XML 1.0 character range
 * (e.g. &#999999999;, surrogates, NUL) throw XmlDecodeError, which
 * the parser turns into a parse error — never a raw RangeError from
 * String.fromCodePoint and never a fabricated character.
 */
function decodeXmlText(value: string): string {
  const named: Record<string, string> = {
    lt: "<", gt: ">", quot: '"', apos: "'", amp: "&",
  };
  return value.replace(
      /&#x([0-9a-fA-F]+);|&#(\d+);|&(lt|gt|quot|apos|amp);/g,
      (_m, hex, dec, name) => {
        if (name !== undefined) return named[name];
        const cp = parseInt(hex ?? dec, hex !== undefined ? 16 : 10);
        const validXmlChar =
          cp === 0x9 || cp === 0xa || cp === 0xd ||
          (cp >= 0x20 && cp <= 0xd7ff) ||
          (cp >= 0xe000 && cp <= 0xfffd) ||
          (cp >= 0x10000 && cp <= 0x10ffff);
        if (!validXmlChar) {
          throw new XmlDecodeError(
            `invalid numeric character reference: &#${hex !== undefined ? "x" + hex : dec};`,
          );
        }
        return String.fromCodePoint(cp);
      },
    );
}

/**
 * Strict decimal number for CSIS numeric fields. Number("") === 0
 * and Number("0x23") === 35 must never turn an empty/hex coordinate
 * into a real one, so only plain decimal notation is accepted.
 */
const STRICT_DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
function parseStrictDecimal(text: string | undefined): number {
  if (text === undefined || !STRICT_DECIMAL.test(text)) return NaN;
  return Number(text);
}

/**
 * CSIS geocodes Japanese addresses, so a candidate outside Japan's
 * extent (incl. remote islands; same bounds J-SHIS uses) is a
 * broken/sentinel response, not a place: explicit 0,0 and other
 * out-of-area coordinates are dropped, never auto-adopted.
 */
function isJapanCoordinate(lat: number, lon: number): boolean {
  return lat >= 20 && lat <= 47 && lon >= 122 && lon <= 154;
}

type XmlNode = Record<string, unknown>;
const csisParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: false,
  processEntities: false,
  cdataPropName: "#cdata",
});

function childElements(nodes: XmlNode[], name: string): XmlNode[][] {
  return nodes.flatMap((node) => {
    const child = node[name];
    return Array.isArray(child) ? [child as XmlNode[]] : [];
  });
}

function singletonText(nodes: XmlNode[], name: string): string | undefined {
  const matches = childElements(nodes, name);
  if (matches.length > 1) throw new XmlDecodeError(`duplicate <${name}> element`);
  if (matches.length === 0) return undefined;
  return matches[0].map((node) => {
    if (typeof node["#text"] === "string") return decodeXmlText(node["#text"]);
    const cdata = node["#cdata"];
    if (Array.isArray(cdata) && cdata.length === 1 && typeof cdata[0]?.["#text"] === "string") {
      return cdata[0]["#text"];
    }
    throw new XmlDecodeError(`non-text <${name}> element`);
  }).join("").trim();
}

/**
 * Parse a CSIS Simple Geocoding XML response. Exported for tests.
 * Empty candidate list = explicit not-found; a malformed response
 * (no <results>, missing/invalid iConf, non-WGS84 geodetic, or
 * candidates present but none usable) = parse error. Coordinates
 * are never fabricated and out-of-range sentinels are dropped.
 * iConf 3/4 never auto-selects (see module header).
 */
export function parseGeocodeResponse(
  xmlText: string,
  query: string,
  sourceUrl: string,
): Result<GeocodeData> {
  try {
    return parseGeocodeResponseInner(xmlText, query, sourceUrl);
  } catch (e) {
    if (e instanceof XmlDecodeError) {
      return err("parse", `CSIS geocoding response: ${e.message}`, {
        name: CSIS_GEOCODING_SOURCE_NAME,
        url: sourceUrl,
        retrievedAt: new Date().toISOString(),
      });
    }
    throw e;
  }
}

function parseGeocodeResponseInner(
  xmlText: string,
  query: string,
  sourceUrl: string,
): Result<GeocodeData> {
  const source: SourceInfo = {
    name: CSIS_GEOCODING_SOURCE_NAME,
    // CSIS home page (the required visible link); the queried
    // address is user input and is not echoed in the source URL.
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  const fail = (
    kind: "parse" | "not-found",
    message: string,
  ): Result<GeocodeData> => err(kind, message, source);
  const invalidXml = () =>
    fail("parse", "CSIS geocoding response was not a valid XML document");
  if (typeof xmlText !== "string" || /<\s*!(?:DOCTYPE|ENTITY)\b/iu.test(xmlText)) {
    return invalidXml();
  }
  let document: XmlNode[];
  try {
    if (XMLValidator.validate(xmlText) !== true) return invalidXml();
    // DTDs are rejected above, so an undeclared entity or an
    // out-of-range numeric reference is malformed wherever it sits,
    // including the echoed <query>, ignored attributes, and fields
    // this parser never reads. CDATA/comment text stays literal.
    validateXmlCharacterReferences(xmlText);
    document = csisParser.parse(xmlText) as XmlNode[];
  } catch {
    // The parser's own limits can reject XML after syntax validation.
    // Keep the Result contract, without echoing upstream text.
    return invalidXml();
  }
  const roots = document.filter((node) =>
    Object.keys(node).some((key) => !key.startsWith("?") && key !== "#text"),
  );
  const [root] = childElements(roots, "results");
  if (roots.length !== 1 || root === undefined) {
    return fail("parse", "CSIS geocoding response was not a <results> XML document");
  }
  const geodetic = singletonText(root, "geodetic");
  if (geodetic !== "wgs1984") {
    return fail("parse", "CSIS geocoding response geodetic is not wgs1984");
  }
  const iConfText = singletonText(root, "iConf");
  const confidence =
    iConfText !== undefined && /^-?\d+$/.test(iConfText)
      ? Number(iConfText)
      : NaN;
  if (confidence !== 3 && confidence !== 4 && confidence !== 5) {
    return fail("parse", "CSIS geocoding response has missing/invalid iConf");
  }
  const blocks = childElements(root, "candidate");
  if (blocks.length === 0) {
    // The queried address is user input: never echo it in an error
    // message that CLI/MCP callers may log or redistribute.
    return fail("not-found", "no geocoding candidate found for the queried address");
  }
  const internalCandidates: GeocodeCandidate[] = [];
  const seen = new Map<string, number>();
  let coordinateUnknown = 0;
  // Titles of candidates dropped as unusable (broken coordinate or
  // level, incl. official iLvl=-1). A dropped candidate that could
  // have matched the query must not be erased from the ambiguity
  // check: the surviving candidate may be a different place with
  // the same address title.
  const droppedTitles: string[] = [];
  for (const block of blocks) {
    const address = singletonText(block, "address");
    const lonText = singletonText(block, "longitude");
    const latText = singletonText(block, "latitude");
    const iLvlText = singletonText(block, "iLvl");
    const title = (address ?? "").split("/").map((part) => part.trim()).filter(Boolean).join("");
    if (!address || lonText === undefined || latText === undefined) {
      if (title) droppedTitles.push(title);
      continue;
    }
    const lon = parseStrictDecimal(lonText);
    const lat = parseStrictDecimal(latText);
    let level: number | undefined;
    if (iLvlText !== undefined && iLvlText !== "") {
      if (!/^-?\d+$/.test(iLvlText)) { droppedTitles.push(title); continue; }
      level = Number(iLvlText);
      if (level < -1 || level > 8) { droppedTitles.push(title); continue; }
      if (level === -1) {
        // Official 座標不明: the candidate exists but has no usable
        // coordinate. Never list it as one; count it so an all-(-1)
        // response is an explicit not-found, not a parse error.
        coordinateUnknown++;
        droppedTitles.push(title);
        continue;
      }
    }
    if (
      title.length === 0 ||
      !Number.isFinite(lat) || !Number.isFinite(lon) ||
      !isJapanCoordinate(lat, lon)
    ) {
      if (title) droppedTitles.push(title);
      continue;
    }
    const candidate: GeocodeCandidate = {
      title, lat, lon, ...(level !== undefined ? { level } : {}),
    };
    const key = `${candidate.title}\0${candidate.lat}\0${candidate.lon}`;
    const existing = seen.get(key);
    if (existing !== undefined) {
      // Same title and coordinates are one place. Prefer an explicit
      // known level, then an explicit unknown level, then omitted.
      const rank = (level: number | undefined): number =>
        level === undefined ? 0 : level === 0 ? 1 : 2;
      if (rank(candidate.level) > rank(internalCandidates[existing].level)) {
        internalCandidates[existing] = candidate;
      }
      continue;
    }
    seen.set(key, internalCandidates.length);
    internalCandidates.push(candidate);
  }
  // Apply the single-line display policy only after preserving every
  // otherwise usable candidate for matching; dropping one must not
  // turn an ambiguous address into an automatically adopted point.
  const candidates = internalCandidates.filter((c) => !/[\u0000-\u001f\u007f]/.test(c.title));
  if (candidates.length === 0) {
    if (coordinateUnknown === blocks.length) {
      return fail(
        "not-found",
        "CSIS geocoding candidate exists but its coordinate is unknown (iLvl=-1)",
      );
    }
    return fail("parse", "CSIS geocoding response contained no usable candidate");
  }
  const matched = confidence === 5 ? selectGeocodeCandidate(query, internalCandidates) : undefined;
  const q = normalizeAddressForMatch(query);
  const querySuffixes = explicitAddressSuffixes(query);
  const hasPlausibleDropped = droppedTitles.some((title) => {
    const t = normalizeAddressForMatch(title);
    const suffixes = explicitAddressSuffixes(title);
    return (t === q && suffixesCompatible(querySuffixes, suffixes)) ||
      isSafeContainment(q, t, querySuffixes, suffixes);
  });
  const selection: GeocodeSelection = matched && matched.kind !== "ambiguous" &&
    !hasPlausibleDropped &&
    candidates.includes(matched.candidate) ? matched : { kind: "ambiguous", candidates };
  const levelCaution = internalCandidates.some((c) => c.level === 0)
    ? "候補の住所レベルが不明です（CSIS iLvl=0）。自動採用せず、候補を確認してください。"
    : coordinateUnknown > 0
      ? "座標不明の候補（CSIS iLvl=-1）は座標として表示していません。"
      : undefined;
  const caution =
    confidence === 3
      ? "住所の一部（下位の地名・番地など）が一致していない可能性があります（CSIS iConf=3）。候補を確認してください。"
      : confidence === 4
        ? "同名の候補があり曖昧です（CSIS iConf=4）。先頭候補を無条件に採用せず、候補を確認してください。"
        : selection.kind === "ambiguous" && candidates.length !== internalCandidates.length
          ? "表示できない住所の候補があるため、自動採用せず候補を確認してください。"
          : hasPlausibleDropped
            ? "住所が一致しうる候補の座標・レベルが使えないため、自動採用せず候補を確認してください。"
            : levelCaution;
  return ok(
    {
      query,
      candidates,
      selection,
      confidence,
      ...(caution ? { caution } : {}),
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
 * title to the user. See the module header for the experiment caveat: this can stop working without notice, in
 * which case it fails closed rather than guessing. Surface
 * `caution` when present.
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
  const url = `${CSIS_GEOCODING_URL}?addr=${encodeURIComponent(query)}&charset=UTF8`;
  const res = await fetchXmlText(url, fetchFn, options.timeoutMs);
  if (!res.ok) {
    // fetchXmlText error messages embed the request URL, which carries
    // the queried address. Strip the full URL, its encoded query and
    // the raw address before this reaches CLI/MCP output or logs.
    const message = res.error.message
      .split(url).join(CSIS_GEOCODING_URL)
      .split(encodeURIComponent(query)).join("[address withheld]")
      .split(query).join("[address withheld]");
    return withErrorSource(
      { ...res, error: { ...res.error, message } },
      CSIS_GEOCODING_SOURCE_NAME,
      CSIS_GEOCODING_HOME_URL,
    );
  }
  return parseGeocodeResponse(res.data, query, CSIS_GEOCODING_HOME_URL);
}
