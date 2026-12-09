import { XMLParser } from "fast-xml-parser";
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
 * JMA (気象庁) weather warnings via the PULL-type 防災情報XML feed.
 * Feed: https://www.data.jma.go.jp/developer/xml/feed/regular.xml
 *
 * v0.1 scope: the latest 気象警報・注意報（Ｒ０６）（集約通報） bulletin,
 * which aggregates currently-active warnings/advisories nationwide.
 * One feed fetch + one bulletin fetch per invocation — no hammering.
 */

export const JMA_FEED_URL =
  "https://www.data.jma.go.jp/developer/xml/feed/regular.xml";

export interface WarningItem {
  /** e.g. 大雨警報, 強風注意報 */
  kindName: string;
  kindCode?: string;
  /** e.g. 発表 / 継続 */
  status?: string;
  areaName: string;
  areaCode?: string;
  /** ISO 8601 announcement time for this item, if present */
  announcedAt?: string;
}

/** One forecast area （府県予報区等） named in the bulletin. */
export interface WarningArea {
  name: string;
  code?: string;
}

export interface WarningsData {
  title: string;
  /** ISO 8601 report time from the bulletin head */
  reportDateTime?: string;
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
}

/** True when an area query matches a bulletin area (name substring or code prefix). */
export function warningAreaMatches(area: WarningArea, query: string): boolean {
  return area.name.includes(query) || (area.code ?? "").startsWith(query);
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
  trimValues: true,
});

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function text(v: unknown): string | undefined {
  if (typeof v === "string" && v.length > 0) return v;
  if (typeof v === "number") return String(v);
  return undefined;
}

/** Parse the Atom feed and return its entries. Exported for tests. */
export function parseFeed(xml: string): Result<FeedEntry[]> {
  const source: SourceInfo = {
    name: "気象庁",
    url: JMA_FEED_URL,
    retrievedAt: new Date().toISOString(),
  };
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    return err(
      "parse",
      `failed to parse JMA feed XML: ${(e as Error).message}`,
      source,
    );
  }
  const entries = asArray(doc?.feed?.entry);
  if (entries.length === 0) {
    return err("parse", "JMA feed contained no entries", source);
  }
  const out: FeedEntry[] = [];
  for (const e of entries) {
    const link = e?.link?.["@_href"];
    const title = text(e?.title);
    if (link && title) {
      out.push({ title, updated: text(e?.updated), link });
    }
  }
  if (out.length === 0)
    return err("parse", "JMA feed entries had no links", source);
  return ok(out, source);
}

/**
 * Parse one 気象警報・注意報 bulletin XML into warning items.
 * Uses Body/Warning[@type="気象警報・注意報（府県予報区等）"] items and
 * drops "発表警報・注意報はなし" (no warning) entries from `warnings`,
 * but keeps every named area (including no-warning areas) in `areas`
 * so an unknown-area filter can be told apart from an all-clear.
 * Exported for tests.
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
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    return err(
      "parse",
      `failed to parse JMA bulletin XML: ${(e as Error).message}`,
      source,
    );
  }
  const report = doc?.Report;
  if (!report)
    return err("parse", "JMA bulletin had no Report element", source);

  const title =
    text(report?.Control?.Title) ?? text(report?.Head?.Title) ?? "気象警報・注意報";
  const reportDateTime = text(report?.Head?.ReportDateTime);
  const headlineText = text(report?.Head?.Headline?.Text);

  const warningBlocks = asArray(report?.Body?.Warning);
  const block =
    warningBlocks.find(
      (b: any) => b?.["@_type"] === "気象警報・注意報（府県予報区等）",
    ) ?? warningBlocks[0];
  if (!block)
    return err("parse", "JMA bulletin had no Warning block", source);

  const warnings: WarningItem[] = [];
  const areas: WarningArea[] = [];
  const seenAreas = new Set<string>();
  for (const item of asArray(block.Item)) {
    const itemAreaName = text(item?.Area?.Name);
    if (itemAreaName) {
      const code = text(item?.Area?.Code);
      const key = `${itemAreaName}\0${code ?? ""}`;
      if (!seenAreas.has(key)) {
        seenAreas.add(key);
        areas.push({ name: itemAreaName, ...(code ? { code } : {}) });
      }
    }
    // Kind may repeat when several warnings apply to one area.
    for (const kind of asArray(item?.Kind)) {
      const kindName = text(kind?.Name);
      if (!kindName) continue; // "発表警報・注意報はなし" has no Name
      const areaName = itemAreaName;
      if (!areaName) continue;
      warnings.push({
        kindName,
        kindCode: text(kind?.Code),
        status: text(kind?.Status),
        areaName,
        areaCode: text(item?.Area?.Code),
        announcedAt: text(kind?.DateTime),
      });
    }
  }

  if (areas.length === 0) {
    // A real aggregated bulletin always names every forecast area,
    // including all-clear ones. Zero areas means a corrupt/truncated
    // bulletin; reporting it as "no warnings" would fabricate an
    // all-clear (and the watcher would emit false 解除 notices).
    return err(
      "parse",
      "JMA bulletin named no forecast areas (empty or corrupt bulletin); " +
        "refusing to report it as no warnings",
      source,
    );
  }

  return ok(
    { title, reportDateTime, headlineText, warnings, areas },
    { ...source, publishedAt: reportDateTime },
  );
}

export interface GetWarningsOptions {
  /** Filter by area name substring (e.g. 神奈川) or area code prefix (e.g. 14) */
  area?: string;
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
  const fetchFn = options.fetchFn ?? fetch;
  const feedUrl = options.feedUrl ?? JMA_FEED_URL;

  const feedRes = await fetchText(feedUrl, fetchFn, options.timeoutMs);
  if (!feedRes.ok) return withErrorSource(feedRes, "気象庁", feedUrl);
  const feed = parseFeed(feedRes.data);
  if (!feed.ok) return feed;

  const entry = feed.data.find((e) =>
    e.title.includes("気象警報・注意報") && e.title.includes("集約通報"),
  );
  if (!entry) {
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

  const bulletinRes = await fetchText(entry.link, fetchFn, options.timeoutMs);
  if (!bulletinRes.ok) return withErrorSource(bulletinRes, "気象庁", entry.link);
  const parsed = parseWarningBulletin(bulletinRes.data, entry.link);
  if (!parsed.ok) return parsed;

  if (areaQuery) {
    const matchedAreas = parsed.data.areas.filter((a) =>
      warningAreaMatches(a, areaQuery),
    );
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
    parsed.data.warnings = parsed.data.warnings.filter(
      (w) =>
        w.areaName.includes(areaQuery) ||
        (w.areaCode ?? "").startsWith(areaQuery),
    );
    parsed.data.areaFilter = { query: areaQuery, matchedAreas };
  }
  return parsed;
}
