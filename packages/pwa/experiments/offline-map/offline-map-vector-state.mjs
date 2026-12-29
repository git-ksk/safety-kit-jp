/**
 * Offline vector-map display-state gate (ROADMAP 2026-12-28,
 * OpenFreeMap design, slices 18-19). Not shipped in the PWA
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
 * bounds. Slice 19: when the point carries a GPS accuracy
 * radius (accuracyMeters), a conservative geographic envelope of the
 * accuracy circle must lie inside the bounds to claim
 * coverage. Overlap without containment is
 * "uncertain-coverage", never a candidate; out of range
 * requires the entire envelope to be disjoint. A point without accuracyMeters keeps the
 * slice-18 point-only verdict, and a missing point
 * (location permission denied or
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
import { rederiveOfflineMapPlan } from "./offline-map-plan.mjs";
import {
  OFFLINE_MAP_STALE_AFTER_DAYS,
  parseOfflineMapTimestamp,
} from "./offline-map-meta.mjs";
import { verifyOfflineVectorBundle } from "./offline-map-vector-bundle.mjs";

const DAY_MS = 86400000;
const FALLBACK = "模式図・一覧も併用してください";

// Lower than the minimum WGS84 meridional curvature radius
// (b²/a = 6335439.327... m); the prime-vertical radius is
// also larger. Thus a spherical cap with angular radius
// accuracyMeters / this radius conservatively contains the
// corresponding ellipsoidal distance region.
const MIN_CURVATURE_RADIUS_METERS = 6335439;
const TO_DEGREES = 180 / Math.PI;

function snapshotPoint(value) {
  if (!value || typeof value !== "object") return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const withAccuracy = Object.hasOwn(descriptors, "accuracyMeters");
  const keys = withAccuracy ? ["lat", "lon", "accuracyMeters"] : ["lat", "lon"];
  if (Reflect.ownKeys(descriptors).length !== keys.length) return null;
  const record = Object.create(null);
  for (const key of keys) {
    if (!Object.hasOwn(descriptors, key)) return null;
    const descriptor = descriptors[key];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
    record[key] = descriptor.value;
  }
  return { record, withAccuracy };
}

// Conservative bounding rectangle rather than exact circle/edge
// intersection. Positive radii get a tiny outward roundoff margin;
// touching or ambiguous overlap is never definitely outside.
// Longitude is periodic: consider equivalent shifts of the cap
// interval against the canonical nonwrapping plan bounds.
function accuracyCoverage(point, bounds) {
  const { lat, lon, accuracyMeters } = point;
  const angle = accuracyMeters === 0 ? 0 :
    Math.min(Math.PI, accuracyMeters / MIN_CURVATURE_RADIUS_METERS + 1e-12);
  const degrees = angle * TO_DEGREES;
  const south = Math.max(-90, lat - degrees);
  const north = Math.min(90, lat + degrees);
  if (north < bounds.south || south > bounds.north) return false;
  const latitudeContained = south >= bounds.south && north <= bounds.north;
  // A cap reaching either pole has unrestricted longitude.
  if (south <= -90 || north >= 90) return null;
  const longitudeDelta = angle === 0 ? 0 :
    Math.asin(Math.min(1, Math.sin(angle) / Math.cos(lat / TO_DEGREES))) *
      TO_DEGREES + 1e-10;
  const west = lon - longitudeDelta;
  const east = lon + longitudeDelta;
  const shifts = [-360, 0, 360];
  if (latitudeContained && shifts.some(shift =>
    west + shift >= bounds.west && east + shift <= bounds.east)) return true;
  if (shifts.every(shift =>
    east + shift < bounds.west || west + shift > bounds.east)) return false;
  return null;
}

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
    accuracyMeters: null,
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
  let accuracyValid = true;
  if (point !== null) {
    try {
      const { record, withAccuracy } = snapshotPoint(point) ?? {};
      if (record && Number.isFinite(record.lat) &&
          Number.isFinite(record.lon) &&
          record.lat >= -90 && record.lat <= 90 &&
          record.lon >= -180 && record.lon <= 180) {
        const accuracyMeters = withAccuracy ? record.accuracyMeters : null;
        if (withAccuracy &&
            !(Number.isFinite(accuracyMeters) && accuracyMeters >= 0)) {
          accuracyValid = false;
        } else {
          savedPoint = Object.freeze({
            lat: record.lat, lon: record.lon, accuracyMeters,
          });
          pointValid = true;
        }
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
  if (!accuracyValid) {
    return result({ ...base, reason: "invalid-accuracy" });
  }
  if (!pointValid) {
    return result({ ...base, reason: "invalid-point" });
  }
  const elapsed = nowMs - savedAtMs;
  const ageDays = Math.floor(elapsed / DAY_MS);
  const stale = elapsed > OFFLINE_MAP_STALE_AFTER_DAYS * DAY_MS;
  const savedDate = savedAt.slice(0, 10);
  // Without an accuracy radius retain the slice-18 point-only
  // verdict. With one, require proof from a conservative envelope.
  let insidePlannedBounds = null;
  if (savedPoint !== null) {
    const pointInside = savedPoint.lat >= bounds.south &&
      savedPoint.lat <= bounds.north &&
      savedPoint.lon >= bounds.west &&
      savedPoint.lon <= bounds.east;
    insidePlannedBounds = savedPoint.accuracyMeters === null
      ? pointInside : accuracyCoverage(savedPoint, bounds);
  }
  const dated = {
    ...base, savedDate, ageDays, stale, insidePlannedBounds,
    accuracyMeters: savedPoint?.accuracyMeters ?? null,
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
  if (savedPoint !== null && insidePlannedBounds === null) {
    return result({
      ...dated,
      state: "uncertain-coverage",
      reason: "accuracy-crosses-bounds",
      label: `保存日時の候補（未検証）: ${savedDate}（${ageDays}日前）。` +
        `現在地の精度円を考慮すると、保存範囲の候補` +
        `内とは確認できません。${FALLBACK}`,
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
