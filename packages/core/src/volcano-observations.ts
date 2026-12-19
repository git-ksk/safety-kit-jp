import { XMLValidator } from "fast-xml-parser";
import { fetchXmlText, err, isOptionsObject, ok, withErrorSource, type FetchFn, type Result, type SourceInfo } from "./types.js";
import { parseFeed } from "./warnings.js";
import { parseVolcanoBulletin, type VolcanoBulletin } from "./volcano.js";

export const JMA_VOLCANO_OBSERVATION_FEED_URL = "https://www.data.jma.go.jp/developer/xml/feed/eqvol_l.xml";
const CANDIDATE_PATH = /^\/developer\/xml\/data\/\d{14}_\d+_VFVO50_\d{6}\.xml$/;
const EXPECTED_TITLE = /^(?:噴火警報・予報|噴火警報・噴火予報)$/u;
const MAX_DOCUMENTS = 8;

function sameCalendarDay(timestamp: string): boolean {
  const date = timestamp.slice(0, 10);
  const epoch = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === date && Number(timestamp.slice(11, 13)) < 24;
}

export interface VolcanoObservationOptions {
  /** Number of distinct bulletin documents to download, 1 to 8 (default 4). */
  limit?: number;
  /** Timeout for each fetch, up to 10 seconds (default 5 seconds). */
  timeoutMs?: number;
  fetchFn?: FetchFn;
}

export interface VolcanoObservations {
  state: "bulletins-observed" | "no-bulletin-in-feed" | "no-operational-bulletin-in-sample";
  feedEntriesChecked: number;
  matchingDocuments: number;
  documentsFetched: number;
  nonOperationalSkipped: number;
  truncated: boolean;
  interpretation: string;
  /** Issuance history in feed-update order, never an active-warning status. */
  bulletins: Array<{ bulletin: Exclude<VolcanoBulletin, { status: "exercise" }>; feedUpdatedAt: string; source: SourceInfo }>;
}

/**
 * Read only a bounded historical sample from JMA's rolling long-term
 * earthquake/volcano feed. This is not a reconstruction of latest warning
 * state; a quiet feed or absent municipality is not an all-clear.
 * References: https://xml.kishou.go.jp/xmlpull.html and
 * https://www.data.jma.go.jp/suishin/cgi-bin/catalogue/make_product_page.cgi?id=FunkaKei
 */
export async function getVolcanoObservations(options: VolcanoObservationOptions = {}): Promise<Result<VolcanoObservations>> {
  if (!isOptionsObject(options)) return err("invalid-input", "options must be an object");
  const { limit = 4, timeoutMs = 5000, fetchFn = fetch } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DOCUMENTS) return err("invalid-input", "limit must be an integer from 1 to 8");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) return err("invalid-input", "timeoutMs must be an integer from 1 to 10000");
  if (typeof fetchFn !== "function") return err("invalid-input", "fetchFn must be a function");

  const feedUrl = JMA_VOLCANO_OBSERVATION_FEED_URL;
  const fetched = await fetchXmlText(feedUrl, fetchFn, timeoutMs);
  if (!fetched.ok) return withErrorSource(fetched, "気象庁", feedUrl);
  const source = { ...fetched.source, name: "気象庁" };
  if (/<\s*!(?:DOCTYPE|ENTITY)\b/i.test(fetched.data) || XMLValidator.validate(fetched.data) !== true) {
    return err("parse", "Invalid JMA volcano Atom feed XML", source, "volcano-feed-invalid");
  }
  const feed = parseFeed(fetched.data, feedUrl);
  if (!feed.ok) return feed;
  const candidates = new Map<string, { url: string; updated: string; epoch: number }>();
  for (const entry of feed.data) {
    if (!EXPECTED_TITLE.test(entry.title) && !entry.link.includes("_VFVO50_")) continue;
    let url: URL;
    try {
      url = new URL(entry.link, feedUrl);
    } catch {
      return err("parse", "Invalid JMA VFVO50 bulletin URL", source, "volcano-bulletin-url");
    }
    if (url.origin !== new URL(feedUrl).origin || url.username || url.password || url.search || url.hash || !CANDIDATE_PATH.test(url.pathname)) {
      return err("parse", "Unexpected JMA VFVO50 bulletin URL or code", source, "volcano-bulletin-url");
    }
    const updated = entry.updated;
    const epoch = updated === undefined ? NaN : Date.parse(updated);
    if (updated === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(updated) || !Number.isFinite(epoch) || !sameCalendarDay(updated)) {
      return err("parse", "Invalid JMA VFVO50 feed updated time", source, "volcano-bulletin-time");
    }
    const key = url.href;
    const previous = candidates.get(key);
    if (previous && previous.epoch !== epoch) return err("parse", "Conflicting JMA VFVO50 feed entry times", source, "volcano-bulletin-time");
    if (!previous) candidates.set(key, { url: key, updated, epoch });
  }
  const selected = [...candidates.values()].sort((a, b) => b.epoch - a.epoch || a.url.localeCompare(b.url)).slice(0, limit);
  const bulletins: VolcanoObservations["bulletins"] = [];
  let nonOperationalSkipped = 0;
  for (const entry of selected) {
    const xml = await fetchXmlText(entry.url, fetchFn, timeoutMs);
    if (!xml.ok) return withErrorSource(xml, "気象庁", entry.url);
    try {
      const bulletin = parseVolcanoBulletin(xml.data);
      if (bulletin.status === "exercise") nonOperationalSkipped++;
      else bulletins.push({
        bulletin,
        feedUpdatedAt: entry.updated,
        source: {
          ...xml.source,
          name: "気象庁",
          ...(bulletin.status === "withdrawn" ? {} : { publishedAt: bulletin.reportDateTime }),
        },
      });
    } catch {
      return err("parse", "Unexpected or malformed JMA VFVO50 bulletin", { ...xml.source, name: "気象庁" }, "volcano-bulletin-invalid");
    }
  }
  return ok({
    state: bulletins.length ? "bulletins-observed" : candidates.size ? "no-operational-bulletin-in-sample" : "no-bulletin-in-feed",
    feedEntriesChecked: feed.data.length,
    matchingDocuments: candidates.size,
    documentsFetched: selected.length,
    nonOperationalSkipped,
    truncated: candidates.size > selected.length,
    interpretation: "最近の配信履歴の一部です。対象市町村全域が警戒範囲とは限りません。電文未掲載・未取得・市町村の記載なしは現在の警報の有無や安全を示しません。",
    bulletins,
  }, source);
}
