/** Synthetic acquire/save/readback acceptance only; not shipped. The same
 * canonical confirmation plan and an exclusive fixture session are held
 * through all awaits. No real provider, browser DB, render or publication
 * is authorized. Evidence deliberately omits location/raw identifiers.
 */
import { describeOfflineVectorSaveConfirmation } from "./offline-map-vector-confirm.mjs";
import { acquireOfflineVectorBundle } from "./offline-map-vector-acquire.mjs";
import { saveOfflineVectorBundle, verifyOfflineVectorStoredBundle,
  OfflineVectorOutcomeUnknownError } from "./offline-map-vector-store.mjs";
import { beginOfflineVectorFixtureAcceptance } from "./offline-map-vector-idb.mjs";
import { saveOfflineVectorDeviceFontBundle }
  from "./offline-map-vector-device-font-save.mjs";
import { verifyOfflineVectorDeviceFontStoredBundle }
  from "./offline-map-vector-device-font-readback.mjs";
import { DEVICE_FONT_PROFILE_ID }
  from "./offline-map-vector-device-font-profile.mjs";
import { OFFLINE_VECTOR_FETCH_LIMITS as LIMITS } from "./offline-map-vector-fetch.mjs";

function evidenceOf(plan, acquired, savedAt, profileId = null) {
  return Object.freeze({ radiusMeters: plan.radiusMeters, minZoom: plan.minZoom,
    maxZoom: plan.maxZoom, tileCount: plan.tileCount, resourceCount: acquired.entries.length,
    preliminaryRequests: acquired.preliminaryRequests, resourceRequests: acquired.resourceRequests,
    tileFetchStarts: acquired.session.tileFetchStarts, maxConcurrency: acquired.session.maxConcurrency,
    receivedBytes: acquired.session.receivedBytes, storedBytes: acquired.totalBytes,
    fontstackCount: acquired.fontstacks.length, sourceMaxZoom: acquired.sourceMaxZoom, savedAt, profileId,
    attribution: LIMITS.attribution });
}
function result(fields) {
  return Object.freeze({ stored: false, reason: null, stage: null, errorName: null,
    evidence: null, inventoryVerified: false, renderingVerified: false,
    attribution: LIMITS.attribution, ...fields });
}
function safeError(error) {
  try { if (error instanceof OfflineVectorOutcomeUnknownError) return "OfflineVectorOutcomeUnknownError"; }
  catch {}
  return "Error"; // never copy an arbitrary thrown name/message
}
export async function acquireAndStoreOfflineVectorBundle(options) {
  const { plan, estimatedBytes, destination, confirmation, fetchImpl,
    store, savedAt, nowMs, maxTotalBytes, syntheticOnly = false, timeoutMs, profileId } = options ?? {};
  const gate = describeOfflineVectorSaveConfirmation({ plan, estimatedBytes, destination, confirmation });
  if (!gate.saveCandidate) return result({ reason: gate.reason, stage: "confirmation" });
  if (syntheticOnly !== true || fetchImpl === globalThis.fetch)
    return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  const deviceFont = profileId === DEVICE_FONT_PROFILE_ID;
  if (profileId !== undefined && !deviceFont)
    return result({ reason: "invalid-profile", stage: "confirmation" });
  // The caller plan/confirmation may change during any async operation.
  const canonical = gate.canonicalPlan;
  const bound = Object.freeze({ radiusMeters: canonical.radiusMeters, tileCount: canonical.tileCount,
    estimatedBytes: gate.summary.estimatedBytes, provider: gate.summary.destination, planKey: gate.summary.planKey });
  const dest = Object.freeze({ provider: gate.summary.destination, sends: gate.summary.sends });
  let lease;
  try { lease = beginOfflineVectorFixtureAcceptance(store); }
  catch { return result({ reason: "fixture-store-unavailable", stage: "confirmation" }); }
  try {
    const acquired = await acquireOfflineVectorBundle({ plan: canonical, estimatedBytes: bound.estimatedBytes,
      destination: dest, confirmation: bound, fetchImpl, maxTotalBytes, syntheticOnly: true, timeoutMs, profileId });
    if (!acquired.acquired) return result({ reason: acquired.reason, stage: acquired.stage });
    // Do not echo unvalidated caller-controlled timestamps or location in a
    // failed result. Existing save/readback validates the actual timestamp.
    let saved;
    try { saved = deviceFont
      ? await saveOfflineVectorDeviceFontBundle({ plan: canonical, resources: acquired.resources,
          entries: acquired.entries, session: acquired.session, blobs: acquired.blobs,
          savedAt, nowMs, store: lease.store })
      : await saveOfflineVectorBundle({ plan: canonical, entries: acquired.entries,
          session: acquired.session, blobs: acquired.blobs, savedAt, nowMs, store: lease.store }); }
    catch (error) { return result({ reason: "save-failed", stage: "save", errorName: safeError(error),
      evidence: evidenceOf(canonical, acquired, null, deviceFont ? DEVICE_FONT_PROFILE_ID : null) }); }
    if (!saved.saved) return result({ reason: saved.reason ?? "save-rejected", stage: "save",
      evidence: evidenceOf(canonical, acquired, null, deviceFont ? DEVICE_FONT_PROFILE_ID : null) });
    const evidence = evidenceOf(canonical, acquired, saved.savedAt,
      deviceFont ? DEVICE_FONT_PROFILE_ID : null);
    let verified;
    try { verified = deviceFont
      ? await verifyOfflineVectorDeviceFontStoredBundle({ plan: canonical,
          resources: acquired.resources, entries: acquired.entries,
          session: acquired.session, nowMs, store: lease.store })
      : await verifyOfflineVectorStoredBundle({ plan: canonical, entries: acquired.entries,
          session: acquired.session, nowMs, store: lease.store }); }
    catch (error) { return result({ reason: "read-back-failed", stage: "read-back", errorName: safeError(error), evidence }); }
    if (!verified.inventoryVerified || (deviceFont && !verified.readbackVerified) || verified.savedAt !== saved.savedAt)
      return result({ reason: verified.reason ?? "read-back-mismatch", stage: "read-back", evidence });
    return result({ stored: true, stage: "read-back", evidence, inventoryVerified: true });
  } finally { lease.release(); }
}
