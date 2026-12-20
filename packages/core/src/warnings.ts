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
import { hasRepeatedXmlBom, InvalidXmlCharacterReferenceError, parseBulletinXml, unusedHeadFieldHasValue } from "./xml-text.js";
import { isJmaEditorialOffice, readJmaControlOffices } from "./jma-editorial-office.js";

/**
 * JMA (気象庁) weather warnings via the PULL-type 防災情報XML feed.
 * Feed: https://www.data.jma.go.jp/developer/xml/feed/regular.xml
 *
 * Scope: the latest 気象警報・注意報（Ｒ０６）（集約通報） bulletin,
 * which aggregates currently-active warnings/advisories nationwide.
 * One feed fetch + one bulletin fetch per invocation — no hammering.
 *
 * Verified against a live bulletin (2026-12-09, VPWS50): the Body
 * carries four Warning blocks — 気象警報・注意報（府県予報区等）,
 * （一次細分区域等）, （市町村等をまとめた地域等） and （市町村等） —
 * each with the same Item/Kind/Area shape, including explicit
 * "発表警報・注意報はなし" items for areas with no warnings (the
 * municipality block named 1,805 areas with 7-digit codes, some
 * subdivided, e.g. 仙台市東部）. This client exposes the forecast-area
 * block (as before) and the municipality block; the two intermediate
 * granularities are not exposed and are never relabeled as either.
 */

export const JMA_FEED_URL =
  "https://www.data.jma.go.jp/developer/xml/feed/regular.xml";

/**
 * Granularity of a warning item, exactly as the bulletin block it
 * came from declares: "forecast-area" （府県予報区等， roughly
 * prefecture level) or "municipality" （市町村等）. The two are never
 * interchangeable: a forecast-area warning does not say which
 * municipalities it covers, and presenters must not claim finer
 * granularity than the item carries.
 */
export type WarningGranularity = "forecast-area" | "municipality";

export interface WarningItem {
  /** e.g. 大雨警報, 強風注意報 */
  kindName: string;
  kindCode?: string;
  /**
   * 発表 / 継続. A 解除 (cleared) Kind is not an active warning and
   * never appears here; parseWarningBulletin excludes it while
   * keeping its area in the master. Missing or unknown Kind Status
   * is rejected: an unrecognized kind must never be presented as
   * active, nor silently dropped as cleared.
   */
  status?: string;
  areaName: string;
  areaCode?: string;
  /** ISO 8601 announcement time for this item, if present */
  announcedAt?: string;
  /**
   * Which bulletin block this item came from. Always set by
   * parseWarningBulletin; optional in the type so hand-built items
   * (tests, other sources) stay valid — absent means "granularity
   * not declared", never implicitly municipality-level.
   */
  granularity?: WarningGranularity;
}

/** One forecast area （府県予報区等） named in the bulletin. */
export interface WarningArea {
  name: string;
  code?: string;
}

export interface WarningsData {
  title: string;
  /**
   * ISO 8601 report time from the bulletin head. Always set (and
   * validated as parseable) by parseWarningBulletin: a bulletin
   * whose freshness cannot be established is a parse error, never
   * presented as current. Optional in the type for hand-built data.
   */
  reportDateTime?: string;
  /**
   * ISO 8601 transmission time from the bulletin head control block
   * (Control/DateTime, 発信時刻), when present. This is the clock
   * for the XML transmission; it is not the Atom update time or announcement
   * time (reportDateTime) and the two must not be conflated.
   * Absent only for hand-built data or bulletins without the field.
   */
  controlDateTime?: string;
  headlineText?: string;
  warnings: WarningItem[];
  /**
   * Every forecast area named in the bulletin, including areas whose
   * only entry is "発表警報・注意報はなし" (no warnings). This is the
   * area master the bulletin itself carries: it lets callers tell
   * "known area, no warnings" apart from "unknown area" (a typo must
   * never look like an all-clear). No area list is fabricated here.
   */
  areas: WarningArea[];
  /**
   * Present when an `area` filter was applied: the query and the
   * bulletin areas it matched. An unknown area is an error Result,
   * never an empty success, so matchedAreas is non-empty here.
   */
  areaFilter?: { query: string; matchedAreas: WarningArea[] };
  /**
   * Municipality-level （市町村等） warning items from the same
   * bulletin, granularity "municipality". Absent (undefined) when
   * the bulletin carried no municipality block: municipality-level
   * status is then unknown, never an all-clear, and a
   * `municipality` filter errors instead of falling back to
   * forecast-area results.
   */
  municipalityWarnings?: WarningItem[];
  /**
   * Every municipality named in the municipality block, including
   * "発表警報・注意報はなし" ones — the municipality master, with
   * the same unknown-vs-all-clear role as `areas`. Absent exactly
   * when `municipalityWarnings` is absent.
   */
  municipalities?: WarningArea[];
  /**
   * Present when a `municipality` filter was applied: the query and
   * the municipalities it matched (non-empty; an unknown
   * municipality is an error Result, never an empty success).
   */
  municipalityFilter?: {
    query: string;
    matchedMunicipalities: WarningArea[];
    /**
     * Present when an `area` filter was also applied: the
     * municipality match was scoped only by the forecast area's
     * prefecture code prefix. That is not proof the municipality
     * belongs to the named forecast area -- within Hokkaido, for
     * example, every forecast area shares the "01" prefix, so a
     * municipality in a different forecast area of the same
     * prefecture still matches. Absent for municipality-only
     * queries, where no area constraint was applied at all.
     */
    areaConstraint?: "prefecture-prefix-only";
  };
  /**
   * Why municipality-level data is absent when the bulletin carried
   * a municipality block that was malformed (duplicate blocks, or a
   * block naming no municipalities): the forecast-area data is still
   * usable, but municipality status is unknown — never an all-clear.
   * Absent when municipality data is present, and also absent when
   * the bulletin simply had no municipality block.
   */
  municipalityUnavailableReason?: string;
  /** Municipality names were unreadable; forecast-area data remains usable. */
  municipalityIdentityUnverified?: true;
}

/** True when an area query matches a bulletin area (name substring or code prefix). */
export function warningAreaMatches(area: WarningArea, query: string): boolean {
  return area.name.includes(query) || (area.code ?? "").startsWith(query);
}

/**
 * Outcome of resolving an area/municipality query against a bulletin
 * master. "unknown" = no match (typo); "ambiguous" = the query names
 * several distinct places (e.g. 府中市 exists in both Tokyo and
 * Hiroshima) so silently matching all of them would notify about /
 * report the wrong place; "broad" = the query matches so much
 * (市 / 県 / 地方, a 1-2 digit code prefix) that it cannot be one
 * place's scope. Only "ok" may be treated as the checked scope, and
 * its matched list (with codes) is what presenters must show.
 */
export type WarningAreaQueryResolution =
  | { status: "ok"; matched: WarningArea[] }
  | {
      status: "unknown" | "ambiguous" | "broad";
      matched: WarningArea[];
      message: string;
      reason?: "municipality-code-missing";
    };

// A code with an unrecognizable prefecture prefix proves no scope.
function warningPrefecturePrefix(code: string | undefined): string | undefined {
  return typeof code === "string" && /^(?:0[1-9]|[1-3][0-9]|4[0-7])[0-9]+$/.test(code)
    ? code.slice(0, 2)
    : undefined;
}

/** Cap on one query's matched scope; above this it is not one place. */
export const MAX_WARNING_AREA_QUERY_MATCHES = 20;

function describeAreas(areas: WarningArea[], cap = 10): string {
  const shown = areas
    .slice(0, cap)
    .map((a) => (a.code ? `${a.name}（コード ${a.code}）` : a.name))
    .join("、");
  return areas.length > cap ? `${shown}、ほか${areas.length - cap}件` : shown;
}

/**
 * Resolve a municipality query (name substring / code prefix)
 * against the municipality master, fail-closed on ambiguity:
 * - a name shared by several municipalities (different codes) is
 *   ambiguous unless `prefecturePrefixes` (2-digit JIS prefecture
 *   prefixes, e.g. from the place's forecast area) narrows it to
 *   one prefecture;
 * - a substring query matching municipalities in several
 *   prefectures is ambiguous for the same reason;
 * - a code-prefix query shorter than 5 digits (the JIS municipality
 *   code length) or any query matching more than
 *   MAX_WARNING_AREA_QUERY_MATCHES municipalities is broad.
 * Municipalities without usable codes cannot be prefecture-scoped.
 * A matching name with unknown membership prevents claiming a complete
 * scope; an explicit numeric query can still select coded candidates.
 * A query matching several entries of the same name where any lacks a
 * code is ambiguous too: without codes the entries cannot be proven
 * to be one place (or one prefecture), so they are never silently
 * merged. A single codeless match stays usable, and a substring
 * query over differently named subdivisions (e.g. 横浜市北部/南部)
 * keeps returning the explicit matched list.
 * An unknown query that names a ward of a city the bulletin carries
 * under subdivided area names (e.g. 横浜市港北区 when the master has
 * 横浜市北部 / 横浜市南部） stays "unknown" — which subdivision a ward
 * belongs to is never guessed — but the message lists the same-city
 * areas actually named in the bulletin so the caller can re-specify
 * by area name or code after checking the official area definition.
 */
/**
 * Same-city candidate areas for an unknown query such as a designated
 * city's ward （横浜市港北区）: bulletin areas whose city stem (the name
 * up to and including the first 市， e.g. 横浜市北部 -> 横浜市） appears
 * in the query at the start or right after a prefecture name, with
 * something after it (the ward part). Only areas the bulletin itself
 * names are returned; no ward-to-subdivision mapping is inferred.
 * When several different city stems match, only the longest stem's
 * areas are kept so candidates never mix cities.
 */
function sameCityCandidates(
  master: WarningArea[],
  q: string,
): WarningArea[] {
  const byStem = new Map<string, WarningArea[]>();
  for (const area of master) {
    const cityEnd = area.name.indexOf("市");
    if (cityEnd < 1) continue; // no city stem (e.g. a 町/村/区 name)
    const stem = area.name.slice(0, cityEnd + 1);
    const at = q.indexOf(stem);
    if (at < 0) continue;
    const before = q.slice(0, at);
    const after = q.slice(at + stem.length);
    if (after.length === 0) continue; // the city itself would have matched
    if (before.length > 0 && !/[都道府県]$/.test(before)) continue;
    const list = byStem.get(stem) ?? [];
    list.push(area);
    byStem.set(stem, list);
  }
  let best: WarningArea[] = [];
  let bestStemLength = 0;
  for (const [stem, areas] of byStem) {
    if (stem.length > bestStemLength) {
      best = areas;
      bestStemLength = stem.length;
    }
  }
  return best;
}

export function resolveMunicipalityQuery(
  master: WarningArea[],
  query: string,
  prefecturePrefixes?: string[],
): WarningAreaQueryResolution {
  const q = query.trim();
  const scoped = (areas: WarningArea[]): WarningArea[] =>
    prefecturePrefixes && prefecturePrefixes.length > 0
      ? areas.filter(
          (a) =>
            prefecturePrefixes.some((p) => p === warningPrefecturePrefix(a.code)),
        )
      : areas;
  if (/^\d+$/.test(q)) {
    if (q.length < 5) {
      return {
        status: "broad",
        matched: [],
        message:
          `市町村コードの前方一致「${q}」は短すぎます（都道府県全体など` +
          `広範囲に一致します）。5桁以上の市町村コード（例: 14100）か` +
          `市町村名で指定してください`,
      };
    }
    const matched = scoped(master.filter((a) => warningAreaMatches(a, q)));
    if (matched.length === 0) return { status: "unknown", matched, message: "" };
    if (matched.length > MAX_WARNING_AREA_QUERY_MATCHES) {
      return {
        status: "broad",
        matched,
        message:
          `「${q}」は${matched.length}件の市町村等に一致し、対象が広すぎます` +
          `（${describeAreas(matched)}）。市町村名またはより長いコードで` +
          `絞り込んでください`,
      };
    }
    return { status: "ok", matched };
  }
  const byName = master.filter((a) => a.name.includes(q));
  const unproven = byName.filter((a) => warningPrefecturePrefix(a.code) === undefined);
  if (prefecturePrefixes?.length && unproven.length > 0) {
    return {
      status: "unknown",
      matched: [],
      reason: "municipality-code-missing",
      message:
        `「${q}」に一致する市町村等（${describeAreas(unproven)}）には、` +
        `都道府県を特定できる地域コードがなく、指定範囲に属するか確認できません。` +
        `一部の一致だけで対象を確定せず、市町村単位の警報・注意報は不明として扱います`,
    };
  }
  const exact = scoped(byName.filter((a) => a.name === q));
  const matched = scoped(byName);
  if (matched.length === 0) {
    // Distinguish "exists, but outside the scoped prefecture" so a
    // place whose forecast area and municipality disagree is told
    // so instead of a bare unknown.
    const unscoped = master.filter((a) => warningAreaMatches(a, q));
    if (unscoped.length > 0 && prefecturePrefixes?.length) {
      return {
        status: "unknown",
        matched: [],
        message:
          `「${q}」に一致する市町村等（${describeAreas(unscoped)}）は` +
          `ありますが、指定された予報区の都道府県（コード先頭` +
          `${prefecturePrefixes.join("/")}）の範囲にはありません。` +
          `予報区と市町村の組み合わせを確認してください`,
      };
    }
    const candidates = sameCityCandidates(scoped(master), q);
    if (candidates.length > 0) {
      return {
        status: "unknown",
        matched,
        message:
          `「${q}」という区域名は集約通報の市町村等にありません` +
          `（政令市の区などは細分された区域名で載っている場合が` +
          `あります）。同じ市の区域として集約通報には` +
          `${describeAreas(candidates)}があります。どの区域に当たるかは` +
          `推測で割り当てないため、公式の区域定義を確認のうえ` +
          `区域名または市町村コードで指定してください`,
      };
    }
    return { status: "unknown", matched, message: "" };
  }
  if (matched.length > MAX_WARNING_AREA_QUERY_MATCHES) {
    return {
      status: "broad",
      matched,
      message:
        `「${q}」は${matched.length}件の市町村等に一致し、対象が広すぎます` +
        `（${describeAreas(matched)}）。市町村名を具体的に、または` +
        `市町村コードで指定してください`,
    };
  }
  const prefixes = new Set(
    matched
      .map((a) => warningPrefecturePrefix(a.code))
      .filter((c): c is string => c !== undefined),
  );
  const distinctNames = new Set(matched.map((a) => a.name));
  if (
    prefixes.size > 1 &&
    (exact.length > 0 || distinctNames.size > 1)
  ) {
    return {
      status: "ambiguous",
      matched,
      message:
        `「${q}」は複数の都道府県の市町村等に一致します` +
        `（${describeAreas(matched)}）。同名市町村の取り違えを防ぐため、` +
        `市町村コード（例: ${matched.find((a) => a.code)?.code ?? "1410030"}）` +
        `で指定するか、予報区（都道府県）と組み合わせて絞り込んでください`,
    };
  }
  const duplicateNames = matched.filter((a) =>
    warningPrefecturePrefix(a.code) === undefined &&
    matched.some((other) => other !== a && other.name === a.name),
  );
  if (duplicateNames.length > 0) {
    // Same name, several entries, at least one without a code: the
    // prefecture check above cannot prove they are one place, so
    // merging them would silently widen the scope (possibly to a
    // same-named municipality in another prefecture).
    return {
      status: "ambiguous",
      matched,
      reason: "municipality-code-missing",
      message:
        `「${q}」は同名の市町村等に一致しますが、` +
        `地域コードのないものがあり（${describeAreas(matched)}）、` +
        `同じ都道府県の同一市町村か確認できません。` +
        `同名市町村の取り違えを防ぐため、コードのある市町村は` +
        `市町村コードで指定してください`,
    };
  }
  return { status: "ok", matched };
}

/**
 * Resolve a forecast-area query with the same broad-query guard:
 * 県 / 地方 / a 1-digit code prefix matching most of the country is
 * not one place's scope and must not silently widen the watch.
 */
export function resolveForecastAreaQuery(
  master: WarningArea[],
  query: string,
): WarningAreaQueryResolution {
  const q = query.trim();
  const matched = master.filter((a) => warningAreaMatches(a, q));
  if (matched.length === 0) return { status: "unknown", matched, message: "" };
  if (matched.length > MAX_WARNING_AREA_QUERY_MATCHES) {
    return {
      status: "broad",
      matched,
      message:
        `「${q}」は${matched.length}件の予報区に一致し、対象が広すぎます` +
        `（${describeAreas(matched)}）。予報区名を具体的に、または` +
        `地域コードで指定してください`,
    };
  }
  return { status: "ok", matched };
}

interface FeedEntry {
  title: string;
  updated?: string;
  link: string;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  // Character references are decoded once, after parsing, by
  // parseBulletinXml: invalid references fail closed instead of
  // being silently dropped to empty text by the parser.
  processEntities: false,
  trimValues: true,
});

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function text(v: unknown): string | undefined {
  if (typeof v === "string" && v.length > 0) return v;
  if (typeof v === "number") return String(v);
  // Elements with attributes (e.g. <DateTime type="発表時刻">) parse
  // to an object whose text sits under "#text".
  if (typeof v === "object" && v !== null) {
    return text((v as Record<string, unknown>)["#text"]);
  }
  return undefined;
}

/**
 * Identity/clock fields are plain scalars in the official bulletin
 * form. text() would also accept a value embedded in an element
 * carrying attributes or child elements ({"#text": ...}); a
 * duplicated element parses to an array. Neither is a trustworthy
 * identity, status, or clock, so only one scalar string counts.
 */
function scalarText(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** JMA XML transmission clock: strict calendar time with explicit zone. */
function isWarningTransmissionTime(value: string | undefined): value is string {
  if (value === undefined) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!m || m[0] !== value) return false;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] =
    m.slice(1).map((part) => Number(part ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 &&
    day >= 1 && day <= (days[month - 1] ?? 0) &&
    hour <= 23 && minute <= 59 && second <= 59 &&
    zoneHour <= 14 && zoneMinute <= 59 && (zoneHour !== 14 || zoneMinute === 0) &&
    Number.isFinite(Date.parse(value));
}

const qualifiedFeedParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: false,
  parseTagValue: false,
  processEntities: false,
  trimValues: false,
});
const ATOM_NS = "http://www.w3.org/2005/Atom";

// The ordinary parser strips prefixes, so a foreign-namespace
// entry/title/link lookalike (or a prefixed x:href) would be read
// as the Atom field candidate selection keys on. Entries and the
// fields read from them must sit in the Atom namespace, or in the
// namespace-less legacy form throughout; href stays unqualified.
function readQualifiedFeed(xml: string, feedUrl: string): FeedEntry[] | undefined {
  type Node = Record<string, unknown>;
  const record = (v: unknown): Node | undefined =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? v as Node : undefined;
  const namespace = (name: string, scopes: Node[]): string | null | undefined => {
    const parts = name.split(":");
    if (parts.length > 2 || parts.includes("")) return undefined;
    const prefix = parts.length === 2 ? parts[0] : undefined;
    if (prefix === "xml" || prefix === "xmlns") return undefined;
    const binding = prefix === undefined ? "@_xmlns" : "@_xmlns:" + prefix;
    const value = scopes.find((scope) => Object.hasOwn(scope, binding))?.[binding];
    if (typeof value === "string" && value !== "") return value;
    return prefix === undefined ? null : undefined;
  };
  try {
    // Resolve QNames after character reference decoding and extract from
    // this exact tree, without collapsing aliases to local names first.
    const doc = record(parseBulletinXml(qualifiedFeedParser, xml));
    if (!doc) return undefined;
    const feedNames = Object.keys(doc).filter((key) =>
      !key.startsWith("@_") && key.split(":").at(-1) === "feed");
    if (feedNames.length !== 1) return undefined;
    const feedName = feedNames[0];
    const feed = record(doc[feedName]);
    if (!feed) return undefined;
    const feedNs = namespace(feedName, [feed]);
    if (feedNs !== ATOM_NS && feedNs !== null) return undefined;
    const grouped = new Map<string, FeedEntry[]>();
    for (const [name, value] of Object.entries(feed)) {
      if (name.startsWith("@_") || name.split(":").at(-1) !== "entry") continue;
      const group: FeedEntry[] = [];
      for (const entryValue of asArray(value)) {
        const entry = record(entryValue);
        if (!entry || namespace(name, [entry, feed]) !== feedNs) return undefined;
        const seen = new Set<string>();
        let title: string | undefined, updated: string | undefined, link: string | undefined;
        for (const [childName, childValue] of Object.entries(entry)) {
          const local = childName.split(":").at(-1);
          if (childName.startsWith("@_") ||
              (local !== "title" && local !== "updated" && local !== "link")) continue;
          if (Array.isArray(childValue) || seen.has(local)) return undefined;
          seen.add(local);
          const child = record(childValue);
          const scopes = child ? [child, entry, feed] : [entry, feed];
          if (namespace(childName, scopes) !== feedNs) return undefined;
          if (local === "link") {
            if (!child || Object.keys(child).some((key) =>
              key.startsWith("@_") && !key.startsWith("@_xmlns:") &&
              key.includes(":") && key.split(":").at(-1) === "href")) return undefined;
            link = typeof child["@_href"] === "string" ? child["@_href"].trim() : undefined;
            if (link) {
              // Keep existing relative-JMA-link resolution and refuse a
              // supplied xml:base that would silently change its target.
              const bases = [feed, entry, child].map((node) => node["@_xml:base"]);
              if (bases.some((base) => typeof base === "string")) {
                const effective = bases.reduce<string>((base, value) =>
                  typeof value === "string" ? new URL(value, base).href : base, feedUrl);
                if (new URL(link, effective).href !== new URL(link, feedUrl).href) return undefined;
              }
            }
            continue;
          }
          // JMA's entry title and date are scalar text; legitimate
          // qualified metadata such as xml:lang is not child content.
          if (child && Object.keys(child).some((key) => key !== "#text" && !key.startsWith("@_"))) {
            return undefined;
          }
          if (local === "updated" && child && Object.keys(child).some((key) =>
            key.startsWith("@_") && key !== "@_xmlns" && !key.includes(":"))) return undefined;
          const scalar = text(childValue)?.trim() || undefined;
          if (local === "title") title = scalar;
          else updated = scalar;
        }
        if (!title || !link) return undefined;
        group.push({ title, updated, link });
      }
      grouped.set(name, group);
    }
    if (grouped.size < 2) return grouped.values().next().value ?? [];

    // Compact XML groups siblings by lexical QName. If a conforming feed
    // interleaves aliases for the same QName, recover document order for
    // readers whose equal-time ordering is stable (only this rare case
    // needs the ordered parse). Values are still from the verified tree.
    const orderParser = new XMLParser({
      preserveOrder: true, ignoreAttributes: true, parseTagValue: false, processEntities: false,
    });
    const ordered = orderParser.parse(xml) as Node[];
    const root = ordered.find((node) => Object.hasOwn(node, feedName))?.[feedName];
    if (!Array.isArray(root)) return undefined;
    const entries: FeedEntry[] = [];
    const nextIndex = new Map<string, number>();
    for (const node of root) {
      const key = Object.keys(node).find((key) => grouped.has(key));
      if (key === undefined) continue;
      const i = nextIndex.get(key) ?? 0;
      const entry = grouped.get(key)?.[i];
      if (!entry) return undefined;
      entries.push(entry);
      nextIndex.set(key, i + 1);
    }
    return [...grouped].every(([key, values]) => nextIndex.get(key) === values.length)
      ? entries : undefined;
  } catch {
    return undefined;
  }
}

/** Parse the single-bulletin-link JMA Atom profile. Exported for tests. */
export function parseFeed(xml: string, feedUrl: string = JMA_FEED_URL): Result<FeedEntry[]> {
  const source: SourceInfo = {
    name: "気象庁",
    url: feedUrl,
    retrievedAt: new Date().toISOString(),
  };
  // A malformed feed can conceal the newest bulletin behind old entries.
  // This is an observation of unreadable data, not a transport timeout.
  const entries = XMLValidator.validate(xml) === true && !/<!DOCTYPE|<!ENTITY/u.test(xml)
    ? readQualifiedFeed(xml, feedUrl) : undefined;
  if (!entries) {
    return err("parse", "JMA feed XML structure or entry identity is unverified",
      source, "jma-feed-identity-unverified");
  }
  if (entries.length === 0) return err("parse", "JMA feed contained no entries", source);
  return ok(entries, source);
}

const FORECAST_AREA_BLOCK_TYPE = "気象警報・注意報（府県予報区等）";
const MUNICIPALITY_BLOCK_TYPE = "気象警報・注意報（市町村等）";
const NO_WARNINGS_STATUS = "発表警報・注意報はなし";

const ACTIVE_WARNING_STATUSES = new Set(["発表", "継続"]);
const CLEARED_WARNING_STATUS = "解除";
const invalidWarningDisplayName = Symbol("invalid warning display name");

/**
 * Parse one complete block. Every item must describe a named area and
 * at least one Kind. Only an explicit, nameless no-warning Kind is an
 * all-clear; treating missing data as empty would clear active alerts.
 * A named Kind is an active warning only with Status 発表 / 継続: a
 * 解除 (cleared), missing or unknown Status is malformed here, never
 * an active warning (the watcher would keep notifying it as current
 * and never emit its 解除) and never an all-clear either. Contradictory
 * items for one area (no-warning alongside a named warning, the same
 * kind twice, one area code under two names) are likewise malformed:
 * picking either side would fabricate the area's state. The same area
 * may still appear in several items with different kinds, and
 * same-named areas with different codes stay distinct. A named
 * 解除 Kind (verified in a live 2026-12-17 aggregate: 和歌山県
 * 雷注意報 解除 alongside 強風注意報 継続) is a clearance record,
 * not an active warning and not corruption: it is excluded from
 * the warning list, its area stays in the master so the clearance
 * is distinguishable from missing coverage, and the same kind
 * also claimed active (発表/継続) for the same area, or cleared
 * twice, is contradictory and malformed. An area with only named
 * clearances is not an explicit all-clear for its other kinds.
 */
function parseWarningBlock(
  block: any,
  granularity: WarningGranularity,
): { warnings: WarningItem[]; areas: WarningArea[] } | typeof invalidWarningDisplayName | null {
  const warnings: WarningItem[] = [];
  const areas: WarningArea[] = [];
  const areaState = new Map<
    string,
    {
      noWarnings: boolean;
      kindNames: Set<string>;
      clearedKindNames: Set<string>;
      activeKindCodes: Set<string>;
      clearedKindCodes: Set<string>;
    }
  >();
  const nameByCode = new Map<string, string>();
  for (const item of asArray(block.Item)) {
    const areaName = text(item?.Area?.Name);
    const kinds = asArray(item?.Kind);
    // Area/kind names are single-line display/identity text; XML
    // still permits tab/newline inside them, so a name carrying one
    // makes the block malformed (forecast block: parse error;
    // municipality block: degrades to unavailable, as before).
    if (areaName && /[\u0000-\u001f\u007f]/.test(areaName)) return invalidWarningDisplayName;
    if (!areaName || kinds.length === 0) return null;
    const areaCode = text(item?.Area?.Code);
    // Codes are single-line identity/display text too; a code
    // carrying controls is unreadable identity, as with names
    // (forecast: identity hold; municipality: degraded + flagged).
    if (areaCode !== undefined &&
        /[\u0000-\u001f\u007f]/.test(areaCode)) return invalidWarningDisplayName;
    if (areaCode !== undefined) {
      const knownName = nameByCode.get(areaCode);
      if (knownName !== undefined && knownName !== areaName) return null;
      nameByCode.set(areaCode, areaName);
    }
    const key = JSON.stringify([areaName, areaCode]);
    let state = areaState.get(key);
    if (!state) {
      state = {
        noWarnings: false,
        kindNames: new Set(),
        clearedKindNames: new Set(),
        activeKindCodes: new Set(),
        clearedKindCodes: new Set(),
      };
      areaState.set(key, state);
      areas.push({ name: areaName, ...(areaCode ? { code: areaCode } : {}) });
    }
    for (const kind of kinds) {
      const kindName = text(kind?.Name);
      if (kindName !== undefined &&
          /[\u0000-\u001f\u007f]/.test(kindName)) return invalidWarningDisplayName;
      const kindCode = text(kind?.Code);
      if (kindCode !== undefined &&
          /[\u0000-\u001f\u007f]/.test(kindCode)) return invalidWarningDisplayName;
      const status = text(kind?.Status);
      const announcedAt = text(kind?.DateTime);
      // Kind/DateTime is exposed single-line text (announcedAt) and
      // Date.parse tolerates interior tab/newline, so a control-
      // carrying value would leak raw into display/state. Treat it
      // as unreadable identity like names/codes (forecast: identity
      // hold; municipality: degraded + flagged). The official
      // <DateTime type="発表時刻"> form and ordinary ISO values are
      // unchanged.
      if (announcedAt !== undefined &&
          /[\u0000-\u001f\u007f]/.test(announcedAt)) {
        return invalidWarningDisplayName;
      }
      if (
        announcedAt !== undefined &&
        !Number.isFinite(Date.parse(announcedAt))
      ) {
        return null;
      }
      if (status === NO_WARNINGS_STATUS) {
        if (
          kindName ||
          kindCode ||
          kinds.length !== 1 ||
          state.noWarnings ||
          state.kindNames.size > 0 ||
          state.clearedKindNames.size > 0
        ) {
          return null;
        }
        state.noWarnings = true;
        continue;
      }
      if (status === CLEARED_WARNING_STATUS) {
        if (
          !kindName ||
          state.noWarnings ||
          state.kindNames.has(kindName) ||
          state.clearedKindNames.has(kindName) ||
          (kindCode !== undefined &&
            (state.activeKindCodes.has(kindCode) || state.clearedKindCodes.has(kindCode)))
        ) {
          return null;
        }
        state.clearedKindNames.add(kindName);
        if (kindCode !== undefined) state.clearedKindCodes.add(kindCode);
        continue;
      }
      if (
        !kindName ||
        status === undefined ||
        !ACTIVE_WARNING_STATUSES.has(status) ||
        state.noWarnings ||
        state.kindNames.has(kindName) ||
        state.clearedKindNames.has(kindName) ||
        (kindCode !== undefined && state.clearedKindCodes.has(kindCode))
      ) {
        return null;
      }
      state.kindNames.add(kindName);
      if (kindCode !== undefined) state.activeKindCodes.add(kindCode);
      warnings.push({
        kindName,
        kindCode,
        status,
        areaName,
        areaCode,
        announcedAt,
        granularity,
      });
    }
  }
  for (const state of areaState.values()) {
    if (state.clearedKindNames.size > 0 && state.kindNames.size === 0) {
      // The block API exposes an area master plus active items, not
      // per-kind clearance evidence. A clearance alone must not
      // appear as an empty, covered area and clear other conditions.
      return null;
    }
  }
  return { warnings, areas };
}

/**
 * Parse one 気象警報・注意報 bulletin XML into warning items.
 * Reads Body/Warning[@type="気象警報・注意報（府県予報区等）"] into
 * `warnings`/`areas` and, when present,
 * Body/Warning[@type="気象警報・注意報（市町村等）"] into
 * `municipalityWarnings`/`municipalities`. Other blocks （一次細分
 * 区域等 / 市町村等をまとめた地域等） are not exposed and are never
 * relabeled as forecast-area or municipality data. Blocks are
 * selected by exact type only: a bulletin without the forecast-area
 * block is a parse error rather than silently presenting some other
 * granularity as forecast areas, and duplicate forecast-area blocks
 * are a parse error rather than silently dropping one. A malformed
 * municipality block (duplicate blocks, or a block naming no
 * municipalities) degrades only the municipality data to absent
 * (municipalityUnavailableReason set): forecast-area consumers keep
 * working, while a municipality filter still errors loudly instead
 * of falling back.
 * "発表警報・注意報はなし" entries are dropped from the warning
 * lists but their areas stay in the masters, so an unknown-area
 * filter can be told apart from an all-clear. Exported for tests.
 */
export function parseWarningBulletin(
  xml: string,
  sourceUrl: string,
): Result<WarningsData> {
  const source: SourceInfo = {
    name: "気象庁",
    url: sourceUrl,
    retrievedAt: new Date().toISOString(),
  };
  // fast-xml-parser can recover data from some non-well-formed XML.
  // Recovery is not safe for an aggregate bulletin: a missing tail
  // may contain active warnings that would otherwise appear cleared.
  // DOCTYPE/ENTITY declarations are refused as in parseFeed: entity
  // expansion must never rewrite a Kind Status (e.g. 解除) or title
  // that the identity checks below key on.
  // The raw XML validator would otherwise reject at the prolog before
  // the application policy can retain the unread bulletin identity.
  if (hasRepeatedXmlBom(xml)) {
    return err("parse", "Repeated UTF-8 signature in JMA bulletin", source, "warnings-identity-unverified");
  }
  const xmlValidation = XMLValidator.validate(xml);
  if (xmlValidation !== true || /<!DOCTYPE|<!ENTITY/u.test(xml)) {
    return err("parse", "JMA warning bulletin XML is not well formed", source);
  }
  let doc: any;
  try {
    doc = parseBulletinXml(parser, xml);
  } catch (e) {
    // The qualified Control reader already rejected these references.
    // Keep the identity hold so an older bulletin cannot release a clearance.
    if (e instanceof InvalidXmlCharacterReferenceError) {
      return err("parse", "JMA warning bulletin has an invalid XML character reference",
        source, "warnings-identity-unverified");
    }
    return err(
      "parse",
      `failed to parse JMA bulletin XML: ${(e as Error).message}`,
      source,
    );
  }
  const report = doc?.Report;
  if (!report)
    return err("parse", "JMA bulletin had no Report element", source);

  // Bulletin identity: this parser presents its input as the
  // nationwide 集約通報 aggregate, so the bulletin itself must say so.
  // A per-prefecture or otherwise different bulletin carrying the same
  // Warning block type would otherwise read as nationwide coverage
  // (areas it never mentions looking like all-clears), and a missing
  // Control/Status cannot be assumed operational (通常).
  const offices = readJmaControlOffices(xml, "meteorology1");
  const controlStatus = scalarText(report?.Control?.Status);
  if (!offices.status || offices.status !== controlStatus ||
      (controlStatus !== "通常" && controlStatus !== "訓練" && controlStatus !== "試験") ||
      (controlStatus === "通常" && !offices.headerQualified)) {
    return err("parse", "JMA warning bulletin Control/Status or operational " +
      "header namespaces are unverified", source, "warnings-identity-unverified");
  }
  const title = scalarText(report?.Control?.Title);
  const isAggregateTitle = (value: string) =>
    value.includes("気象警報・注意報") && value.includes("集約通報");
  // A control can split the identity words. Check the recovered words
  // only to select the hold, never to accept a normalized title or to
  // turn another bulletin or a drill into an operational observation.
  if (controlStatus === "通常" && title !== undefined &&
      /[\u0000-\u001f\u007f]/.test(title) &&
      isAggregateTitle(title.replace(/[\u0000-\u001f\u007f]/g, ""))) {
    return err("parse", "JMA warning bulletin Control/Title carries display controls",
      source, "warnings-identity-unverified");
  }
  if (title === undefined || !isAggregateTitle(title)) {
    return err(
      "parse",
      "JMA bulletin is not identified as a 気象警報・注意報（集約通報） " +
        "bulletin (Control/Title); refusing to present it as the " +
        "nationwide aggregate",
      source,
    );
  }
  if (controlStatus !== "通常") {
    return err(
      "parse",
      "JMA warning bulletin is not operational (Control/Status is not 通常)",
      source,
    );
  }
  // JMA operation table row 15: the nationwide aggregate has one
  // EditorialOffice, 気象庁本庁. Do not turn an unverified office into
  // current data or allow retry of an older clearance after rejection.
  if (!isJmaEditorialOffice(offices.editorial)) {
    return err(
      "parse",
      "JMA warning bulletin Control/EditorialOffice is not one " +
        "verified editorial office; refusing to present it as the nationwide " +
        "aggregate",
      source,
      "warnings-identity-unverified",
    );
  }
  // Row 15 and the real aggregate fixture carry PublishingOffice.
  // Require its qualified scalar structure; this is not publisher
  // authentication. PublishingOffice is an XML list and accepts XML
  // list whitespace without exposing the raw field in the result.
  if (!offices.publishing) {
    return err(
      "parse",
      "JMA warning bulletin Control/PublishingOffice is not one " +
        "non-empty qualified scalar; refusing to present it as the nationwide " +
        "aggregate",
      source,
      "warnings-identity-unverified",
    );
  }
  // Official operation table (管理部・ヘッダ部の運用整理表,
  // updated 2026-12-09, row 15 気象特別警報・警報・注意報 including
  // the 集約通報 form): InfoType is 発表/訂正 only — there is no
  // 取消 for this bulletin, and EventID/Serial are unused. A
  // missing, duplicated, non-scalar, cancelled, or otherwise
  // unknown InfoType therefore cannot be presented as the current
  // aggregate: its "発表警報・注意報はなし" areas would read as
  // all-clears from a bulletin whose issuance state is unproven.
  // This check strengthens the structure of the aggregate field
  // only; it is not full schema validation of every bulletin.
  // https://xml.kishou.go.jp/jmaxml_guide_20261209_head_control_list.pdf
  // text() also accepts #text inside objects. InfoType is a plain
  // scalar: attributes, child elements and duplicate nodes are not
  // a trustworthy issuance status. The XML parser already trims.
  const rawInfoType: unknown = report?.Head?.InfoType;
  const infoType = typeof rawInfoType === "string" ? rawInfoType : undefined;
  if (infoType === "取消") {
    return err(
      "parse",
      "JMA warning bulletin was cancelled; cancellation is not an all-clear",
      source,
    );
  }
  if (infoType !== "発表" && infoType !== "訂正") {
    return err(
      "parse",
      "JMA warning bulletin Head/InfoType is not a single 発表/訂正; " +
        "refusing to guess whether it is current",
      source,
    );
  }
  // Same table row: EventID/Serial/ValidDateTime are unused for
  // this bulletin (real bulletins carry empty identity elements and
  // no ValidDateTime). A valued, duplicated, or non-scalar unused
  // field means the document is not operating as the aggregate it
  // claims to be -- e.g. another bulletin type carrying the
  // aggregate title, or an expiry this parser would silently ignore
  // while presenting all-clear areas as current. Omission is normal;
  // a single empty element is tolerated for compatibility.
  for (const field of ["EventID", "Serial", "ValidDateTime"] as const) {
    const raw: unknown = report?.Head?.[field];
    if (unusedHeadFieldHasValue(raw)) {
      return err(
        "parse",
        `JMA warning bulletin carries a Head/${field}; the official ` +
          "operation table leaves it unused for this bulletin",
        source,
      );
    }
  }
  // Head identity, as every other bulletin parser here already
  // requires: InfoKind/InfoKindVersion must name this bulletin in
  // its known format version (気象警報・注意報 / 1.5_0, confirmed in
  // the real fixture and the live 2026-12-17 18:00 JST aggregate).
  // Control/Title alone is a display string another bulletin type
  // could carry; a missing, duplicated, non-scalar, or different
  // InfoKind, or an unknown format version whose Warning-block
  // semantics are unproven, must not present all-clear areas as
  // current. A future JMA version bump fails closed (unknown)
  // until reviewed, matching the tsunami/typhoon parsers.
  if (
    report?.Head?.InfoKind !== "気象警報・注意報" ||
    report?.Head?.InfoKindVersion !== "1.5_0"
  ) {
    return err(
      "parse",
      "JMA warning bulletin Head/InfoKind is not 気象警報・注意報 " +
        "1.5_0; refusing to present it as the nationwide aggregate",
      source,
    );
  }
  const reportDateTime = scalarText(report?.Head?.ReportDateTime);
  const retrievedMs = Date.parse(source.retrievedAt);
  if (
    !isWarningTransmissionTime(reportDateTime) ||
    Date.parse(reportDateTime) > retrievedMs
  ) {
    // Freshness is part of the claim "currently active": without a
    // parseable report time this bulletin cannot be told apart from
    // a stale aggregate whose all-clears have since been superseded.
    return err(
      "parse",
      "JMA warning bulletin has an invalid or future Head/ReportDateTime; " +
        "its freshness is unknown",
      source,
    );
  }
  const controlDateTime = scalarText(report?.Control?.DateTime);
  if (
    Object.hasOwn(report.Control, "DateTime") &&
    (!isWarningTransmissionTime(controlDateTime) || Date.parse(controlDateTime) > retrievedMs)
  ) {
    // A present-but-unparseable transmission time is corrupt identity
    // data: ordering this bulletin against the feed (and against a
    // previously adopted bulletin) would be guesswork.
    return err(
      "parse",
      "JMA warning bulletin has an invalid or future Control/DateTime; " +
        "its transmission order is unknown",
      source,
    );
  }
  // ReportDateTime carries note 1 in the JMA operations table
  // (row 15): it can be off by a few minutes, while Control/DateTime
  // is the transmission system clock. Their order alone therefore
  // does not prove corruption and must not erase a valid aggregate;
  // each clock is validated on its own above.
  // This specific failure is an observation of an otherwise identified
  // operational bulletin, not an ordinary network outage. Watchers must
  // not retry old clearances after seeing it.
  for (const field of ["TargetDTDubious", "TargetDuration"] as const) {
    if (unusedHeadFieldHasValue(report?.Head?.[field])) {
      return err(
        "parse",
        `JMA warning bulletin carries a Head/${field}; the official ` +
          "operation table leaves it unused for this bulletin",
        source,
        "warnings-unused-head-field",
      );
    }
  }
  const headlineText = text(report?.Head?.Headline?.Text);

  const warningBlocks = asArray(report?.Body?.Warning);
  const forecastBlocks = warningBlocks.filter(
    (b: any) => b?.["@_type"] === FORECAST_AREA_BLOCK_TYPE,
  );
  const municipalityBlocks = warningBlocks.filter(
    (b: any) => b?.["@_type"] === MUNICIPALITY_BLOCK_TYPE,
  );
  if (forecastBlocks.length === 0) {
    return err(
      "parse",
      "JMA bulletin had no 気象警報・注意報（府県予報区等） Warning block; " +
        "refusing to present another granularity as forecast areas",
      source,
    );
  }
  if (forecastBlocks.length > 1) {
    return err(
      "parse",
      "JMA bulletin had duplicate forecast-area Warning blocks; " +
        "refusing to silently drop one",
      source,
    );
  }

  const forecast = parseWarningBlock(forecastBlocks[0], "forecast-area");
  if (forecast === invalidWarningDisplayName) {
    // This is a newly unreadable operational bulletin, not an outage.
    // The watcher must not let an earlier bulletin release a warning.
    return err("parse", "JMA forecast-area name or kind name carries display controls",
      source, "warnings-identity-unverified");
  }
  if (!forecast || forecast.areas.length === 0) {
    // A real aggregated bulletin always names every forecast area,
    // including all-clear ones. Zero areas means a corrupt/truncated
    // bulletin; reporting it as "no warnings" would fabricate an
    // all-clear (and the watcher would emit false 解除 notices).
    return err(
      "parse",
      "JMA bulletin had an incomplete forecast-area block (empty or corrupt bulletin); " +
        "refusing to report it as no warnings",
      source,
    );
  }

  const data: WarningsData = {
    title,
    reportDateTime,
    ...(controlDateTime !== undefined ? { controlDateTime } : {}),
    headlineText,
    warnings: forecast.warnings,
    areas: forecast.areas,
  };
  if (municipalityBlocks.length > 1) {
    // Degrade, don't fail the whole bulletin: forecast-area data is
    // unaffected, municipality status is unknown (never all-clear).
    data.municipalityUnavailableReason =
      "集約通報に市町村等ブロックが複数あり、市町村単位の警報・注意報を" +
      "特定できません";
  } else if (municipalityBlocks.length === 1) {
    const municipality = parseWarningBlock(
      municipalityBlocks[0],
      "municipality",
    );
    if (!municipality || municipality === invalidWarningDisplayName || municipality.areas.length === 0) {
      // Preserve why this operational block cannot confirm a clearance
      // without turning a forecast-area result into an error.
      if (municipality === invalidWarningDisplayName) data.municipalityIdentityUnverified = true;
      // A present-but-empty municipality block is corrupt, not a
      // nationwide municipality-level all-clear; degrade the same
      // way instead of failing forecast-area consumers.
      data.municipalityUnavailableReason =
        "集約通報の市町村等ブロックが不完全で（空または破損）、" +
        "市町村単位の警報・注意報は不明です";
    } else {
      data.municipalityWarnings = municipality.warnings;
      data.municipalities = municipality.areas;
    }
  }

  return ok(data, { ...source, publishedAt: reportDateTime });
}

export interface GetWarningsOptions {
  /** Filter by area name substring (e.g. 神奈川) or area code prefix (e.g. 14) */
  area?: string;
  /**
   * Filter municipality-level warnings by municipality name
   * substring (e.g. 横浜市） or municipality code prefix (e.g.
   * 1410030). Applies to `municipalityWarnings` only; `warnings`
   * stays forecast-area level. May combine with `area`. An unknown
   * municipality, or a bulletin without a municipality block, is an
   * error — never a silent fallback to forecast-area results
   * presented as municipality data.
   */
  municipality?: string;
  /** For watch state transitions, reject unresolved active same-name rows before filtering. */
  requireProvenMunicipalityWarningScope?: boolean;
  fetchFn?: FetchFn;
  feedUrl?: string;
  /** Per-request timeout in ms (default DEFAULT_FETCH_TIMEOUT_MS) */
  timeoutMs?: number;
}

/**
 * Fetch currently-active JMA warnings/advisories.
 * Fail-closed: any network/parse problem returns { ok: false }, and
 * an `area` filter that matches no area named in the bulletin is an
 * error too — a typo'd area must never read as "no warnings".
 * A known area with no warnings is a success with an empty list and
 * `areaFilter.matchedAreas` naming the area(s) that were checked.
 * The `municipality` filter follows the same rules at municipality
 * granularity (`municipalityFilter.matchedMunicipalities`).
 */
export async function getWarnings(
  options: GetWarningsOptions = {},
): Promise<Result<WarningsData>> {
  // Only `undefined` means "omitted": an explicit null (or any
  // non-object) is invalid input, never a raw TypeError.
  if (!isOptionsObject(options)) {
    return err("invalid-input", "options must be an object");
  }
  if ((options as { fetchFn?: unknown }).fetchFn !== undefined &&
      typeof (options as { fetchFn?: unknown }).fetchFn !== "function") {
    return err("invalid-input", "fetchFn must be a function");
  }
  if (options.feedUrl !== undefined &&
      (typeof options.feedUrl !== "string" || options.feedUrl.length === 0)) {
    return err("invalid-input", "feedUrl must be a non-empty string");
  }
  if (options.area !== undefined && typeof options.area !== "string") {
    return err("invalid-input", "area must be a non-empty string");
  }
  const areaQuery = options.area?.trim();
  if (options.area !== undefined && !areaQuery) {
    return err("invalid-input", "area must be a non-empty string");
  }
  if (
    options.municipality !== undefined &&
    typeof options.municipality !== "string"
  ) {
    return err("invalid-input", "municipality must be a non-empty string");
  }
  const municipalityQuery = options.municipality?.trim();
  if (options.municipality !== undefined && !municipalityQuery) {
    return err("invalid-input", "municipality must be a non-empty string");
  }
  const fetchFn = options.fetchFn ?? fetch;
  const feedUrl = options.feedUrl ?? JMA_FEED_URL;
  let feedOrigin: string;
  try {
    const parsedFeedUrl = new URL(feedUrl);
    if (parsedFeedUrl.protocol !== "https:" && parsedFeedUrl.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    if (parsedFeedUrl.username || parsedFeedUrl.password) {
      throw new Error("userinfo not allowed");
    }
    feedOrigin = parsedFeedUrl.origin;
  } catch {
    // Do not echo the caller-supplied URL: it may embed credentials
    // (userinfo) that must not leak into logs or MCP/CLI output.
    return err("invalid-input", "feedUrl must be an http(s) URL without userinfo");
  }

  const feedRes = await fetchXmlText(feedUrl, fetchFn, options.timeoutMs);
  if (!feedRes.ok) return withErrorSource(feedRes, "気象庁", feedUrl);
  const feed = parseFeed(feedRes.data, feedUrl);
  if (!feed.ok) return feed;

  const candidates = feed.data.filter((e) =>
    e.title.includes("気象警報・注意報") && e.title.includes("集約通報"),
  );
  if (candidates.length === 0) {
    return err(
      "not-found",
      "no 気象警報・注意報（集約通報） bulletin found in JMA feed",
      {
        name: "気象庁",
        url: feedUrl,
        retrievedAt: new Date().toISOString(),
      },
      // Upstream anomaly, not a configuration error: watchers must
      // treat this as a warnings-source outage (partial cycle), not
      // halt quake notifications / pending retries.
      "bulletin-missing",
    );
  }

  // Atom entry order is not evidence of chronology. If several
  // candidates cannot be ordered unambiguously, do not expose an
  // older bulletin as current (particularly an older all-clear).
  let entry = candidates[0];
  if (candidates.length > 1) {
    const ranked = candidates.map((candidate) => ({
      candidate,
      timestamp: Date.parse(candidate.updated ?? ""),
    }));
    const ambiguous = () => err<WarningsData>(
      "parse",
      "cannot determine the newest JMA warning bulletin from Atom updated timestamps",
      feed.source,
    );
    if (ranked.some((item) => !Number.isFinite(item.timestamp))) return ambiguous();
    ranked.sort((a, b) => b.timestamp - a.timestamp);
    if (
      ranked.some(({ candidate, timestamp }) =>
        timestamp === ranked[0].timestamp && candidate.link !== ranked[0].candidate.link
      )
    ) return ambiguous();
    entry = ranked[0].candidate;
  }

  // The bulletin URL comes from feed content, i.e. from the network:
  // only follow it within the feed's own origin. A compromised or
  // malformed feed must not steer a long-lived watcher/MCP process
  // into fetching arbitrary (e.g. link-local / localhost) URLs, and
  // a protocol downgrade is a different origin, so it is rejected
  // too. Relative links resolve against the feed URL. A caller who
  // explicitly points feedUrl at a mirror opts into that origin.
  let bulletinUrl: string;
  try {
    const parsedLink = new URL(entry.link, feedUrl);
    if (parsedLink.origin !== feedOrigin) throw new Error("cross-origin");
    if (parsedLink.username || parsedLink.password) {
      throw new Error("userinfo");
    }
    bulletinUrl = parsedLink.toString();
  } catch {
    return err(
      "parse",
      `JMA feed bulletin link is not on the feed origin (${feedOrigin}) ` +
        `or carries userinfo; refusing to fetch it`,
      {
        name: "気象庁",
        url: feedUrl,
        retrievedAt: new Date().toISOString(),
      },
      // Upstream anomaly, not a configuration error: watchers treat
      // this as a warnings-source outage (partial cycle), like
      // bulletin-missing, not as a reason to halt other sources.
      "bulletin-link-origin",
    );
  }

  const bulletinRes = await fetchXmlText(bulletinUrl, fetchFn, options.timeoutMs);
  if (!bulletinRes.ok) return withErrorSource(bulletinRes, "気象庁", bulletinUrl);
  const parsed = parseWarningBulletin(bulletinRes.data, bulletinUrl);
  if (!parsed.ok) return parsed;

  // Preserve legacy Atom selection. Another link's Atom updated time
  // and this XML's Control/DateTime are different clocks, not proof of
  // which XML was transmitted later. A stronger check requires verified
  // same-series transmission clocks; normal reposts are not outages.
  let matchedAreas: WarningArea[] | undefined;
  if (areaQuery) {
    const resolution = resolveForecastAreaQuery(parsed.data.areas, areaQuery);
    if (resolution.status === "broad") {
      return err(
        "invalid-input",
        `ambiguous warning area: ${resolution.message}`,
        parsed.source,
        "ambiguous-area",
      );
    }
    matchedAreas = resolution.matched;
    if (matchedAreas.length === 0) {
      // Unknown area (typo, or a name the bulletin does not use):
      // fail closed instead of returning an empty list that reads
      // as an all-clear for a place that was never checked.
      return err(
        "not-found",
        `unknown warning area: 「${areaQuery}」に一致する予報区が気象庁の` +
          `集約通報にありません（地域名の誤りか、予報区名と異なる表記の` +
          `可能性があります）。警報がないことを意味しません。` +
          `地域名（例: 神奈川県）または地域コードの前方一致で指定してください`,
        parsed.source,
        // Configuration error (typo): distinct from bulletin-missing.
        "unknown-area",
      );
    }
    parsed.data.warnings = parsed.data.warnings.filter((w) =>
      matchedAreas!.some(
        (a) =>
          a.name === w.areaName &&
          (a.code === undefined || a.code === w.areaCode),
      ),
    );
    parsed.data.areaFilter = { query: areaQuery, matchedAreas };
  }
  if (municipalityQuery) {
    if (
      parsed.data.municipalities === undefined ||
      parsed.data.municipalityWarnings === undefined
    ) {
      // The bulletin carried no municipality block: municipality
      // status is unknown. Falling back to forecast-area warnings
      // would present coarser data as municipality-level.
      const unavailable = err<WarningsData>(
        "not-found",
        "municipality-level warnings unavailable: " +
          (parsed.data.municipalityUnavailableReason ??
            "気象庁の集約通報に市町村等ブロックがありません") +
          "。市町村単位の警報・注意報は不明であり、" +
          "警報がないことを意味しません（予報区単位の結果で代用しません）",
        parsed.source,
        "municipality-unavailable",
      );
      if (!unavailable.ok && parsed.data.municipalityIdentityUnverified === true) {
        unavailable.error.municipalityIdentityUnverified = true;
      }
      return unavailable;
    }
    // Scope by the forecast area's prefecture when both filters are
    // given, so a same-named municipality in another prefecture
    // （府中市 in Tokyo vs Hiroshima) is never silently included.
    // If any matched forecast area carries no code, its prefecture
    // is unprovable: scoping by the coded areas only (or, when none
    // is coded, not scoping at all) would silently drop part of the
    // requested scope or widen the municipality search nationwide.
    // Fail closed instead; the area-only and municipality-only
    // queries stay usable. This is a bulletin-data anomaly, not a
    // caller typo, so watchers treat it as an upstream partial
    // failure (like municipality-unavailable), never a config halt.
    const codelessAreas = matchedAreas?.filter((a) => warningPrefecturePrefix(a.code) === undefined);
    if (codelessAreas && codelessAreas.length > 0) {
      return err(
        "not-found",
        `area code missing: 指定された予報区（${describeAreas(codelessAreas)}）` +
          `に都道府県を特定できる地域コードがないため、` +
          `市町村「${municipalityQuery}」を指定予報区の範囲に` +
          `絞り込めません。全国へ暗黙に広げて検索することはしません。` +
          `市町村単位の警報・注意報は不明であり、警報がないことを` +
          `意味しません`,
        parsed.source,
        "area-code-missing",
      );
    }
    const prefecturePrefixes = matchedAreas
      ?.map((a) => warningPrefecturePrefix(a.code))
      .filter((c): c is string => c !== undefined);
    const resolution = resolveMunicipalityQuery(
      parsed.data.municipalities,
      municipalityQuery,
      prefecturePrefixes?.length ? prefecturePrefixes : undefined,
    );
    if (resolution.status !== "ok" && resolution.reason) {
      return err(
        "not-found",
        `municipality scope unproven: ${resolution.message}。警報がないことを意味しません`,
        parsed.source,
        resolution.reason,
      );
    }
    if (resolution.status === "ambiguous" || resolution.status === "broad") {
      return err(
        "invalid-input",
        `ambiguous municipality: ${resolution.message}`,
        parsed.source,
        "ambiguous-municipality",
      );
    }
    const matchedMunicipalities = resolution.matched;
    if (matchedMunicipalities.length === 0) {
      return err(
        "not-found",
        resolution.status !== "ok" && resolution.message
          ? // The resolution message already explains why (same-city
            // candidates for a ward query, or a prefecture-scope
            // mismatch); repeating the generic guidance would only
            // bury the candidates.
            `unknown municipality: ${resolution.message}。` +
            `警報がないことを意味しません`
          : `unknown municipality: 「${municipalityQuery}」に一致する市町村等が` +
            `気象庁の集約通報にありません（市町村名の誤りか、集約通報の表記と` +
            `異なる可能性があります。政令市の区など細分された区域名の場合も` +
            `あります）。警報がないことを意味しません。` +
            `市町村名（例: 横浜市）または市町村コードの前方一致で指定してください`,
        parsed.source,
        // Configuration error (typo): distinct from bulletin-missing.
        "unknown-municipality",
      );
    }
    if (options.requireProvenMunicipalityWarningScope === true &&
        parsed.data.municipalityWarnings.some((w) => {
          const named = matchedMunicipalities.filter((area) => area.name === w.areaName);
          if (named.length === 0) return false;
          const prefix = (code: string | undefined) =>
            /^[0-9]{7}$/.test(code ?? "") ? warningPrefecturePrefix(code) : undefined;
          if (named.some((area) => area.code === undefined)) {
            // Preserve a proven single codeless identity only for a codeless row.
            return w.areaCode !== undefined;
          }
          const warningPrefix = prefix(w.areaCode);
          if (warningPrefix === undefined) return true;
          if (named.some((area) => area.code === w.areaCode)) return false;
          return named.some((area) =>
            prefix(area.code) === undefined || prefix(area.code) === warningPrefix,
          );
        })) {
      return err(
        "not-found",
        `市町村「${municipalityQuery}」と同名の警報・注意報について地域コードから帰属を確認できません。市町村単位の警報・注意報は不明であり、警報がないことを意味しません`,
        parsed.source,
        "municipality-code-missing",
      );
    }
    parsed.data.municipalityWarnings =
      parsed.data.municipalityWarnings.filter((w) =>
        matchedMunicipalities.some(
          (a) =>
            a.name === w.areaName &&
            (a.code === undefined || a.code === w.areaCode),
        ),
      );
    parsed.data.municipalityFilter = {
      query: municipalityQuery,
      matchedMunicipalities,
      // Name the constraint honestly in the data itself (not only
      // in MCP's scope labels): prefecture-prefix scoping does not
      // prove forecast-area membership.
      ...(matchedAreas
        ? { areaConstraint: "prefecture-prefix-only" as const }
        : {}),
    };
  }
  return parsed;
}
