/**
 * Pre-save confirmation gate for offline vector-map saving
 * (ROADMAP 2026-12-28, OpenFreeMap design, slice 28). Not
 * shipped in the PWA build; no fetch, URL generation,
 * storage, or rendering here.
 *
 * Success ("saveCandidate": true) means only this: the
 * plan re-derives exactly to the canonical bounded plan
 * (radius, zooms, tile count), a positive byte estimate
 * within the 50,000,000-byte cap is present, the
 * destination is the adopted provider with the disclosed
 * payload, and an explicit confirmation bound to this
 * exact plan, estimate, and destination is present. Any
 * missing piece yields saveCandidate false with its own
 * reason while still returning the display summary (area,
 * estimate, destination) a confirmation screen needs, so
 * the user is never asked to approve an undisclosed save.
 * A confirmation for a different center, ordered tiles, zoom, radius, estimate, or
 * destination does not carry over. The estimate is a
 * display figure only; actual bytes stay capped during
 * saving. Real acquisition, storage acceptance, and
 * publication each need their own approval.
 */
import {
  readPlainRecord, rederiveOfflineMapPlan,
} from "./offline-map-plan.mjs";

export const OFFLINE_VECTOR_CONFIRM_LIMITS = Object.freeze({
  maxEstimatedBytes: 50_000_000,
  provider: "OpenFreeMap",
  sends: "tile-coordinates",
});

const summaryOf = (plan, estimatedBytes) => Object.freeze({
  center: Object.freeze({ ...plan.center }),
  radiusMeters: plan.radiusMeters,
  minZoom: plan.minZoom,
  maxZoom: plan.maxZoom,
  tileCount: plan.tileCount,
  // Exact canonical identity for local confirmation only. Never sent to
  // the provider; includes center, zooms, bounds and every ordered tile.
  planKey: JSON.stringify(plan),
  bounds: Object.freeze({ ...plan.bounds }),
  estimatedBytes,
  destination: OFFLINE_VECTOR_CONFIRM_LIMITS.provider,
  sends: OFFLINE_VECTOR_CONFIRM_LIMITS.sends,
  attribution:
    "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors",
});

const verdict = (saveCandidate, reason, summary, canonicalPlan = null) => Object.freeze({
  canonicalPlan,
  saveCandidate,
  reason,
  summary,
  label: summary === null
    ? "保存範囲を確認できません。模式図・一覧も併用してください"
    : `半径${summary.radiusMeters}m・${summary.tileCount}タイル・` +
      `概算${summary.estimatedBytes}バイトを${summary.destination}から` +
      "取得して端末へ保存します（実容量は保存時に上限で停止）",
});

export function describeOfflineVectorSaveConfirmation(options) {
  const { plan, estimatedBytes, destination, confirmation } =
    options ?? {};
  let canonical;
  try {
    canonical = rederiveOfflineMapPlan(plan);
  } catch {
    return verdict(false, "invalid-plan", null);
  }
  if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes <= 0 ||
      estimatedBytes >
        OFFLINE_VECTOR_CONFIRM_LIMITS.maxEstimatedBytes) {
    return verdict(false, "invalid-estimate",
      summaryOf(canonical, null));
  }
  const summary = summaryOf(canonical, estimatedBytes);
  let dest;
  try { dest = readPlainRecord(destination, ["provider", "sends"]); }
  catch { return verdict(false, "unknown-destination", summary); }
  if (!dest ||
      dest.provider !== OFFLINE_VECTOR_CONFIRM_LIMITS.provider ||
      dest.sends !== OFFLINE_VECTOR_CONFIRM_LIMITS.sends) {
    return verdict(false, "unknown-destination", summary);
  }
  if (confirmation === undefined || confirmation === null) {
    return verdict(false, "not-confirmed", summary);
  }
  let bound;
  try { bound = readPlainRecord(confirmation,
    ["radiusMeters", "tileCount", "estimatedBytes", "provider", "planKey"]); }
  catch { return verdict(false, "confirmation-mismatch", summary); }
  if (!bound ||
      bound.planKey !== summary.planKey ||
      bound.radiusMeters !== canonical.radiusMeters ||
      bound.tileCount !== canonical.tileCount ||
      bound.estimatedBytes !== estimatedBytes ||
      bound.provider !== OFFLINE_VECTOR_CONFIRM_LIMITS.provider) {
    return verdict(false, "confirmation-mismatch", summary);
  }
  return verdict(true, null, summary, canonical);
}
