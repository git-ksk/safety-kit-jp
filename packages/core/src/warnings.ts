import { XMLParser } from "fast-xml-parser";
import { err, fetchText, ok, type FetchFn, type Result } from "./types.js";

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

export interface WarningsData {
  title: string;
  /** ISO 8601 report time from the bulletin head */
  reportDateTime?: string;
  headlineText?: string;
  warnings: WarningItem[];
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
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    return err("parse", `failed to parse JMA feed XML: ${(e as Error).message}`);
  }
  const entries = asArray(doc?.feed?.entry);
  if (entries.length === 0) {
    return err("parse", "JMA feed contained no entries");
  }
  const out: FeedEntry[] = [];
  for (const e of entries) {
    const link = e?.link?.["@_href"];
    const title = text(e?.title);
    if (link && title) {
      out.push({ title, updated: text(e?.updated), link });
    }
  }
  if (out.length === 0) return err("parse", "JMA feed entries had no links");
  return ok(out, {
    name: "気象庁",
    url: JMA_FEED_URL,
    retrievedAt: new Date().toISOString(),
  });
}

/**
 * Parse one 気象警報・注意報 bulletin XML into warning items.
 * Uses Body/Warning[@type="気象警報・注意報（府県予報区等）"] items and
 * drops "発表警報・注意報はなし" (no warning) entries.
 * Exported for tests.
 */
export function parseWarningBulletin(
  xml: string,
  sourceUrl: string,
): Result<WarningsData> {
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    return err("parse", `failed to parse JMA bulletin XML: ${(e as Error).message}`);
  }
  const report = doc?.Report;
  if (!report) return err("parse", "JMA bulletin had no Report element");

  const title =
    text(report?.Control?.Title) ?? text(report?.Head?.Title) ?? "気象警報・注意報";
  const reportDateTime = text(report?.Head?.ReportDateTime);
  const headlineText = text(report?.Head?.Headline?.Text);

  const warningBlocks = asArray(report?.Body?.Warning);
  const block =
    warningBlocks.find(
      (b: any) => b?.["@_type"] === "気象警報・注意報（府県予報区等）",
    ) ?? warningBlocks[0];
  if (!block) return err("parse", "JMA bulletin had no Warning block");

  const warnings: WarningItem[] = [];
  for (const item of asArray(block.Item)) {
    // Kind may repeat when several warnings apply to one area.
    for (const kind of asArray(item?.Kind)) {
      const kindName = text(kind?.Name);
      if (!kindName) continue; // "発表警報・注意報はなし" has no Name
      const areaName = text(item?.Area?.Name);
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

  return ok(
    { title, reportDateTime, headlineText, warnings },
    {
      name: "気象庁",
      url: sourceUrl,
      retrievedAt: new Date().toISOString(),
      publishedAt: reportDateTime,
    },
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
 * Fail-closed: any network/parse problem returns { ok: false }.
 */
export async function getWarnings(
  options: GetWarningsOptions = {},
): Promise<Result<WarningsData>> {
  const fetchFn = options.fetchFn ?? fetch;
  const feedUrl = options.feedUrl ?? JMA_FEED_URL;

  const feedRes = await fetchText(feedUrl, fetchFn, options.timeoutMs);
  if (!feedRes.ok) return feedRes;
  const feed = parseFeed(feedRes.data);
  if (!feed.ok) return feed;

  const entry = feed.data.find((e) =>
    e.title.includes("気象警報・注意報") && e.title.includes("集約通報"),
  );
  if (!entry) {
    return err(
      "not-found",
      "no 気象警報・注意報（集約通報） bulletin found in JMA feed",
    );
  }

  const bulletinRes = await fetchText(entry.link, fetchFn, options.timeoutMs);
  if (!bulletinRes.ok) return bulletinRes;
  const parsed = parseWarningBulletin(bulletinRes.data, entry.link);
  if (!parsed.ok) return parsed;

  if (options.area) {
    const q = options.area;
    parsed.data.warnings = parsed.data.warnings.filter(
      (w) => w.areaName.includes(q) || (w.areaCode ?? "").startsWith(q),
    );
  }
  return parsed;
}
