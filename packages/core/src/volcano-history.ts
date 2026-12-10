import type { VolcanoObservations } from "./volcano-observations.js";

type Entry = VolcanoObservations["bulletins"][number];
type ObservedTime = { entry: Entry; transmittedAt: number; feedAt: number };

export type VolcanoHistorySummary = {
  eventId: string;
} & (
  | { kind: "observed"; entry: Entry }
  | { kind: "withdrawal-observed"; entry: Entry }
  | { kind: "ambiguous"; reason: "invalid-time" | "editorial-series-unresolved" | "inconsistent-order" | "simultaneous-transmissions" }
);

export type VolcanoHistory = {
  scope: "inspected-transmissions-only";
  truncated: boolean;
  byVolcano: VolcanoHistorySummary[];
};

const transmission = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const feedTime = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/u;

function clockTime(value: string, kind: "transmission" | "feed"): number {
  if (!(kind === "transmission" ? transmission : feedTime).test(value)) return NaN;
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) return NaN;
  const localDay = value.slice(0, 10);
  const day = Date.parse(localDay + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== localDay) return NaN;
  if (kind === "transmission" && new Date(epoch).toISOString() !== value.replace("Z", ".000Z")) return NaN;
  return epoch;
}

/**
 * Historical grouping of an already parsed, bounded VFVO50 sample. The parser
 * validates EventID against the target volcano code on normal bulletins; target
 * municipalities are never identities. Control.DateTime (the existing
 * bulletin.issuedAt field) orders observed transmissions, not hazard status.
 *
 * A later withdrawal does not clear a warning, and does not expose an older
 * transmission as authoritative. No synthetic expiry: neither a quiet/partial
 * rolling feed nor an old transmission establishes today's active state.
 * https://www.data.jma.go.jp/suishin/cgi-bin/catalogue/make_product_page.cgi?id=FunkaKei
 * https://xml.kishou.go.jp/qanda.html
 */
export function summarizeVolcanoHistory(sample: VolcanoObservations, nowMs: number): VolcanoHistory {
  const groups = new Map<string, Entry[]>();
  for (const entry of sample.bulletins) {
    const eventId = entry.bulletin.eventId;
    const group = groups.get(eventId);
    if (group) group.push(entry);
    else groups.set(eventId, [entry]);
  }
  const byVolcano: VolcanoHistorySummary[] = [];
  for (const eventId of [...groups.keys()].sort()) {
    const group = groups.get(eventId)!;
    const offices = new Set(group.flatMap(({ bulletin }) => bulletin.status !== "withdrawn" ? [bulletin.editorialOffice] : []));
    if (offices.size > 1 || offices.has("")) {
      byVolcano.push({ eventId, kind: "ambiguous", reason: "editorial-series-unresolved" });
      continue;
    }
    const timed: ObservedTime[] = group.map(entry => ({
      entry,
      transmittedAt: clockTime(entry.bulletin.issuedAt, "transmission"),
      feedAt: clockTime(entry.feedUpdatedAt, "feed"),
    }));
    if (!Number.isFinite(nowMs) || timed.some(x =>
      !Number.isFinite(x.transmittedAt) || !Number.isFinite(x.feedAt) ||
      x.transmittedAt > nowMs || x.feedAt > nowMs || x.feedAt < x.transmittedAt)) {
      byVolcano.push({ eventId, kind: "ambiguous", reason: "invalid-time" });
      continue;
    }
    const descending = timed.sort((a, b) => b.transmittedAt - a.transmittedAt);
    const first = descending[0];
    if (descending.some((x, i) => i > 0 && x.transmittedAt === first.transmittedAt)) {
      byVolcano.push({ eventId, kind: "ambiguous", reason: "simultaneous-transmissions" });
      continue;
    }
    if (descending.some((x, i) => i > 0 && x.feedAt > first.feedAt)) {
      byVolcano.push({ eventId, kind: "ambiguous", reason: "inconsistent-order" });
      continue;
    }
    byVolcano.push({ eventId, kind: first.entry.bulletin.status === "withdrawn" ? "withdrawal-observed" : "observed", entry: first.entry });
  }
  return { scope: "inspected-transmissions-only", truncated: sample.truncated, byVolcano };
}
