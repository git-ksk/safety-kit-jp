import { createHash } from "node:crypto";
import { gradeFor, type TsunamiData, type TsunamiGrade, type TsunamiItem } from "./tsunami.js";
import type { Result } from "./types.js";

type IssuedGrade = Extract<TsunamiGrade, "advisory" | "warning" | "major-warning">;
const rank: Record<TsunamiGrade, number> = {
  unknown: -1, none: 0, cleared: 0, forecast: 1, advisory: 2, warning: 3, "major-warning": 4,
};
const DAY = 24 * 60 * 60 * 1000;
const officialFile = /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_VTSE(41|42)_\d{6}\.xml$/;

function inspect(read: Result<TsunamiData> | undefined, now: number) {
  if (read?.ok !== true) return;
  const { data, source } = read;
  if (!data || typeof data !== "object" || !source || typeof source !== "object" ||
      typeof source.url !== "string" || typeof source.publishedAt !== "string" ||
      typeof source.retrievedAt !== "string") return;
  const b = data.bulletin;
  if (!b || typeof b !== "object" || !Array.isArray(b.items) || !b.items.length ||
      !Array.isArray(b.eventIds) || typeof b.reportDateTime !== "string" ||
      (b.validDateTime !== undefined && typeof b.validDateTime !== "string") ||
      !["active", "forecast-only", "cleared"].includes(data.state) || data.globalState !== data.state ||
      data.areaFilter !== undefined || data.filteredState !== undefined ||
      (data.stale !== undefined && data.stale !== false) || (data.expired !== undefined && data.expired !== false) ||
      data.hasUnknownGrade !== false ||
      !Number.isInteger(data.feedCoverage?.entriesChecked) || data.feedCoverage.entriesChecked < 1 ||
      b.status !== "通常" || b.infoType !== "発表" || source.name !== "気象庁") return;
  const file = officialFile.exec(source.url);
  const at = Date.parse(b.reportDateTime ?? "");
  const retrieved = Date.parse(source.retrievedAt);
  const expires = b.validDateTime === undefined ? Infinity : Date.parse(b.validDateTime);
  if (!file || b.infoKindVersion !== (file[1] === "41" ? "1.0_1" : "1.1_0") ||
      Date.parse(source.publishedAt ?? "") !== at ||
      !(at <= retrieved && retrieved <= now && now - at < DAY && now < expires) ||
      !b.eventIds.length || !Array.from(b.eventIds).every(id => typeof id === "string" && /^\d{14}$/.test(id)) ||
      new Set(b.eventIds).size !== b.eventIds.length) return;
  const byCode = new Map<string, TsunamiItem>();
  const names = new Set<string>();
  let highest = 0;
  for (const i of b.items) {
    if (!i || typeof i !== "object" || typeof i.areaCode !== "string" || !/^\d{3}$/.test(i.areaCode) ||
        typeof i.areaName !== "string" || !i.areaName || byCode.has(i.areaCode) || names.has(i.areaName) ||
        typeof i.kindCode !== "string" || !/^\d{2}$/.test(i.kindCode) || typeof i.kindName !== "string" ||
        i.grade === "unknown" || gradeFor(i.kindCode, i.kindName) !== i.grade) return;
    byCode.set(i.areaCode, i);
    names.add(i.areaName);
    highest = Math.max(highest, rank[i.grade]);
  }
  if (data.state !== (highest >= 2 ? "active" : highest === 1 ? "forecast-only" : "cleared")) return;
  // Identity of this parsed report, not its raw XML bytes or an authorization
  // to send. Array/property reordering can conservatively withhold a match.
  try {
    const proof = createHash("sha256").update(JSON.stringify([source.url, b])).digest("hex");
    return { at, retrieved, url: source.url, ids: [...b.eventIds].sort().join(","), byCode, names, proof };
  } catch {
    return; // Not a serializable parser result (e.g. a damaged/cyclic object).
  }
}

/**
 * Offline B2 classification only. Two nationwide, parser-accepted, ordered
 * reads are required. Never call this on a saved notification or use it as
 * proof that conditions are current. No watcher, sink or public API uses it.
 */
export function classifyMixedTsunami(
  previous: Result<TsunamiData> | undefined,
  current: Result<TsunamiData> | undefined,
  nowMs: number,
): { beforeProof: string; reportProof: string; issued: { areaCode: string; grade: IssuedGrade }[];
     heldAreaCodes: string[] } | undefined {
  if (!Number.isFinite(nowMs)) return;
  const before = inspect(previous, nowMs);
  const after = inspect(current, nowMs);
  if (!before || !after || before.at >= after.at || before.retrieved > after.retrieved ||
      before.url === after.url || before.ids !== after.ids) return;
  const issued: { areaCode: string; grade: IssuedGrade }[] = [];
  const held = new Set<string>();
  let mixed = false;
  for (const [code, i] of after.byCode) {
    const old = before.byCode.get(code);
    // Missing areas cannot be read as earlier "none". A reused name under
    // another code or a renamed code makes the purported identity ambiguous.
    if (!old && before.names.has(i.areaName)) return;
    if (old && old.areaName !== i.areaName) return;
    if (typeof i.lastKindCode !== "string" || !/^\d{2}$/.test(i.lastKindCode) ||
        typeof i.lastKindName !== "string" || !i.lastKindName) return;
    const from = gradeFor(i.lastKindCode, i.lastKindName);
    if (from === "unknown" || (old && (old.grade !== from || old.kindCode !== i.lastKindCode))) return;
    if (i.kindName.endsWith("：継続") && from !== i.grade) return;
    if (old && (i.grade === "major-warning" || i.grade === "warning" || i.grade === "advisory") &&
        rank[from] < rank[i.grade]) {
      issued.push({ areaCode: code, grade: i.grade });
    } else {
      held.add(code);
    }
    if ((old && rank[from] > rank[i.grade]) || i.grade === "cleared" || i.grade === "none") mixed = true;
  }
  for (const [code, old] of before.byCode) {
    if (after.byCode.has(code)) continue;
    // Omission can make the original mixed, but never proves a clearance.
    held.add(code);
    if (rank[old.grade] >= 2) mixed = true;
  }
  if (!mixed || !issued.length) return;
  return { beforeProof: before.proof, reportProof: after.proof,
    issued: issued.sort((a, b) => a.areaCode.localeCompare(b.areaCode)),
    heldAreaCodes: [...held].sort() };
}
