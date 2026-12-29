/**
 * Offline vector-map display-state gate (ROADMAP 2026-12-28,
 * OpenFreeMap design, slice 18). Not shipped in the PWA
 * build; no fetch, storage, URL generation, or rendering
 * here.
 *
 * Success ("candidate") means only this: the slice-17
 * bundle gate verified the synthetic resources on one
 * snapshot, the declared saved-at timestamp is canonical
 * UTC and not in the future against a separate trusted
 * clock, the candidate is not stale (age strictly over
 * 30 days, as in the slice-3 metadata candidate), and a
 * supplied point lies inside the recomputed planned
 * bounds. A missing point (location permission denied or
 * not yet obtained) is the permitted exception: it yields
 * a candidate with insidePlannedBounds null, never a
 * claim that the current position is covered. A stale or
 * out-of-range candidate is reported as such, never as
 * current or safe, and every state keeps the schematic /
 * list fallback. This does not prove anything was stored
 * durably or that a map renders offline;
 * inventoryVerified and renderingVerified therefore
 * remain false. Real acquisition, persistent-storage
 * acceptance, and publication each need their own
 * approval.
 */
import { rederiveOfflineMapPlan, readPlainRecord } from "./offline-map-plan.mjs";
import {
  OFFLINE_MAP_STALE_AFTER_DAYS,
  parseOfflineMapTimestamp,
} from "./offline-map-meta.mjs";
import { verifyOfflineVectorBundle } from "./offline-map-vector-bundle.mjs";

const DAY_MS = 86400000;
const FALLBACK = "模式図・一覧も併用してください";

function result(fields) {
  return Object.freeze({
    state: "unavailable",
    bundleVerified: false,
    inventoryVerified: false,
    renderingVerified: false,
    reason: null,
    savedDate: null,
    ageDays: null,
    stale: false,
    insidePlannedBounds: null,
    totalBytes: null,
    label: `オフライン地図は未確認です。${FALLBACK}`,
    ...fields,
  });
}

/**
 * Describe the display state of a synthetic vector bundle
 * candidate. Fail-closed: a bundle that does not verify,
 * a non-canonical or future saved-at, or a malformed point
 * is "unavailable" even when every other condition holds,
 * so no partial pass can be presented as a usable map.
 */
export async function describeOfflineVectorBundleState(
  plan, entries, session, blobs, savedAt, nowMs, point = null,
) {
  // Snapshot every caller-owned scalar/record synchronously,
  // before any await, so later mutation cannot change the
  // verdict. The bundle gate snapshots entries/blobs itself
  // when called below, still before this function awaits.
  const savedAtMs = parseOfflineMapTimestamp(savedAt, nowMs);
  let savedPoint = null;
  let pointValid = point === null;
  if (point !== null) {
    try {
      const record = readPlainRecord(point, ["lat", "lon"]);
      if (record && Number.isFinite(record.lat) &&
          Number.isFinite(record.lon) &&
          record.lat >= -90 && record.lat <= 90 &&
          record.lon >= -180 && record.lon <= 180) {
        savedPoint = Object.freeze({ lat: record.lat, lon: record.lon });
        pointValid = true;
      }
    } catch {
      pointValid = false;
    }
  }
  let savedPlan = null;
  try {
    savedPlan = rederiveOfflineMapPlan(plan);
  } catch {
    // Keep an invalid initial plan invalid for the bundle gate.
  }
  const bundle = await verifyOfflineVectorBundle(savedPlan, entries, session, blobs);
  const base = {
    bundleVerified: bundle.bundleVerified,
    totalBytes: bundle.totalBytes,
  };
  if (!bundle.bundleVerified || savedPlan === null) {
    return result({ ...base, bundleVerified: false,
      reason: bundle.reason ?? "bundle-not-verified" });
  }
  const bounds = savedPlan.bounds;
  if (savedAtMs === null) {
    return result({ ...base, reason: "invalid-saved-at" });
  }
  if (!pointValid) {
    return result({ ...base, reason: "invalid-point" });
  }
  const elapsed = nowMs - savedAtMs;
  const ageDays = Math.floor(elapsed / DAY_MS);
  const stale = elapsed > OFFLINE_MAP_STALE_AFTER_DAYS * DAY_MS;
  const savedDate = savedAt.slice(0, 10);
  const insidePlannedBounds = savedPoint === null
    ? null
    : savedPoint.lat >= bounds.south && savedPoint.lat <= bounds.north &&
      savedPoint.lon >= bounds.west && savedPoint.lon <= bounds.east;
  const dated = {
    ...base, savedDate, ageDays, stale, insidePlannedBounds,
  };
  if (stale) {
    return result({
      ...dated,
      state: "stale",
      reason: "stale",
      label: `保存日時の候補（未検証）: ${savedDate}（${ageDays}日前）。` +
        `30日超経過しており最新とは限りません。${FALLBACK}`,
    });
  }
  if (insidePlannedBounds === false) {
    return result({
      ...dated,
      state: "out-of-range",
      reason: "out-of-range",
      label: `保存日時の候補（未検証）: ${savedDate}（${ageDays}日前）。` +
        `現在地は保存範囲の候補の外です。${FALLBACK}`,
    });
  }
  return result({
    ...dated,
    state: "candidate",
    label: `保存日時の候補（未検証）: ${savedDate}（${ageDays}日前）。` +
      (insidePlannedBounds === null
        ? "現在地は未確認です。"
        : "現在地は保存範囲の候補内です。") +
      `実保存・表示は未確認のため、${FALLBACK}`,
  });
}
