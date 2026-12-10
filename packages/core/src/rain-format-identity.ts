/**
 * JMA identifies a bulletin series by title, editorial office, status and (for
 * some products) EventID. It does not say that VPOA50 and VPBS50 share a series
 * identifier. Official examples use JPOA and JPSB EventID prefixes, respectively.
 * See https://xml.kishou.go.jp/qanda.html and
 * https://www.data.jma.go.jp/suishin/oshirase/pdf/20260521e.pdf.
 */
type Report = {
  kind: "published" | "correction" | "cancellation";
  issuedAt: string;
  editorialOffice: string;
  source: { url: string };
  issuanceAreas?: readonly { code: string }[];
};

export type CrossGenerationRainIdentity =
  | { state: "one-or-both-formats-unobserved" }
  | {
      state: "unresolved";
      /** Display-only clues, not event IDs or notification deduplication keys. */
      sharedMetadata: { modernUrl: string; legacyUrl: string }[];
    };

function publicationClue(report: Report): string | undefined {
  if (report.kind !== "published" || !report.editorialOffice || !report.issuanceAreas?.length) return;
  const minute = Math.floor(Date.parse(report.issuedAt) / 60_000);
  const codes = [...new Set(report.issuanceAreas.map(({ code }) => code))].sort();
  if (!Number.isFinite(minute) || codes.some((code) => !/^\d{6}$/u.test(code))) return;
  return JSON.stringify([minute, report.editorialOffice, codes]);
}

/**
 * Compare only already parsed, operational records. Even a unique exact
 * metadata match cannot establish a cross-format identity. Neither a missing
 * match nor a missing format proves distinct events or proves no rain.
 *
 * Never suppress a report, let one format cancel/correct the other, or send
 * notifications based on these clues. This helper is read-only and independent
 * of feed order, dispatch and persistent state.
 */
export function assessCrossGenerationRainIdentity(
  modern: readonly Report[],
  legacy: readonly Report[],
): CrossGenerationRainIdentity {
  if (!modern.length || !legacy.length) return { state: "one-or-both-formats-unobserved" };
  const legacyByClue = new Map<string, Set<string>>();
  for (const report of legacy) {
    const clue = publicationClue(report);
    if (!clue) continue;
    const links = legacyByClue.get(clue) ?? new Set<string>();
    links.add(report.source.url);
    legacyByClue.set(clue, links);
  }
  const pairs = new Map<string, Set<string>>();
  for (const report of modern) {
    const clue = publicationClue(report);
    if (!clue) continue;
    const matches = legacyByClue.get(clue);
    if (!matches) continue;
    const links = pairs.get(report.source.url) ?? new Set<string>();
    for (const match of matches) links.add(match);
    pairs.set(report.source.url, links);
  }
  const sharedMetadata = [...pairs.keys()].sort().flatMap((modernUrl) =>
    [...pairs.get(modernUrl)!].sort().map((legacyUrl) => ({ modernUrl, legacyUrl })));
  return { state: "unresolved", sharedMetadata };
}
