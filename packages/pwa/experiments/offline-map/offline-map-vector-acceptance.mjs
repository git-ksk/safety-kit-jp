/** Synthetic acquire/save/readback acceptance only; not shipped. The same
 * canonical confirmation plan and an exclusive session are held through
 * all awaits. With an explicitly injected IndexedDB factory (device-font
 * profile only) the save goes through the real IndexedDB adapter and the
 * read-back / offline-render consumption use separate adapter instances
 * over the same factory, under one in-process factory lease; that lease
 * is not a cross-tab lock and proves no browser durability. No real
 * provider fetch, real rendering or publication is authorized here:
 * syntheticOnly and a non-global fetch are still required. Evidence
 * deliberately omits location/raw identifiers.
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
import { createOfflineVectorDeviceFontIndexedDbStore }
  from "./offline-map-vector-device-font-idb.mjs";
import { consumeOfflineVectorDeviceFontStoredBundle }
  from "./offline-map-vector-device-font-render.mjs";
import { acquireOfflineVectorAdapter, releaseOfflineVectorAdapter }
  from "./offline-map-vector-adapter-lease.mjs";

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
    offlineConsumed: false,
    attribution: LIMITS.attribution, ...fields });
}
function safeError(error) {
  try { if (error instanceof OfflineVectorOutcomeUnknownError) return "OfflineVectorOutcomeUnknownError"; }
  catch {}
  return "Error"; // never copy an arbitrary thrown name/message
}
export async function acquireAndStoreOfflineVectorBundle(options) {
  const { plan, estimatedBytes, destination, confirmation, fetchImpl,
    store, indexedDB, renderAdapter, savedAt, nowMs, maxTotalBytes,
    syntheticOnly = false, timeoutMs, profileId } = options ?? {};
  const gate = describeOfflineVectorSaveConfirmation({ plan, estimatedBytes, destination, confirmation });
  if (!gate.saveCandidate) return result({ reason: gate.reason, stage: "confirmation" });
  if (syntheticOnly !== true || fetchImpl === globalThis.fetch)
    return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  const deviceFont = profileId === DEVICE_FONT_PROFILE_ID;
  if (profileId !== undefined && !deviceFont)
    return result({ reason: "invalid-profile", stage: "confirmation" });
  // Exactly one storage route, chosen before any request starts. The
  // IndexedDB route is device-font only; the render-consumption step
  // likewise only exists for that profile.
  if (indexedDB !== undefined &&
      (!deviceFont || store !== undefined))
    return result({ reason: "invalid-storage-route", stage: "confirmation" });
  if (renderAdapter !== undefined && !deviceFont)
    return result({ reason: "invalid-render-route", stage: "confirmation" });
  // The caller plan/confirmation may change during any async operation.
  const canonical = gate.canonicalPlan;
  const bound = Object.freeze({ radiusMeters: canonical.radiusMeters, tileCount: canonical.tileCount,
    estimatedBytes: gate.summary.estimatedBytes, provider: gate.summary.destination, planKey: gate.summary.planKey });
  const dest = Object.freeze({ provider: gate.summary.destination, sends: gate.summary.sends });
  let lease;
  if (indexedDB !== undefined) {
    // One in-process lease on the factory object spans acquisition,
    // save, independent read-back and render consumption, so a second
    // flow over the same factory cannot interpose. Separate adapter
    // instances per stage keep the read-back independent of the save
    // instance's staging state. An ambiguous outcome fences the
    // factory instead of releasing it for reuse.
    let factoryLease;
    try {
      factoryLease = acquireOfflineVectorAdapter(indexedDB);
      const saveStore = createOfflineVectorDeviceFontIndexedDbStore({ indexedDB });
      lease = { store: saveStore, ambiguous: false,
        readStore: () => createOfflineVectorDeviceFontIndexedDbStore({ indexedDB }),
        release() {
          if (lease.ambiguous) factoryLease.fenced = true;
          releaseOfflineVectorAdapter(indexedDB, factoryLease);
        } };
    } catch {
      if (factoryLease) releaseOfflineVectorAdapter(indexedDB, factoryLease);
      return result({ reason: "indexeddb-unavailable", stage: "confirmation" });
    }
  } else {
    try { lease = beginOfflineVectorFixtureAcceptance(store); }
    catch { return result({ reason: "fixture-store-unavailable", stage: "confirmation" }); }
    lease = { ...lease, readStore: () => lease.store };
  }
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
    catch (error) {
      if (safeError(error) === "OfflineVectorOutcomeUnknownError")
        lease.ambiguous = true;
      return result({ reason: "save-failed", stage: "save", errorName: safeError(error),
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
          session: acquired.session, nowMs, store: lease.readStore() }); }
    catch (error) {
      if (safeError(error) === "OfflineVectorOutcomeUnknownError")
        lease.ambiguous = true;
      return result({ reason: "read-back-failed", stage: "read-back", errorName: safeError(error), evidence }); }
    if (!verified.inventoryVerified || (deviceFont && !verified.readbackVerified) || verified.savedAt !== saved.savedAt)
      return result({ reason: verified.reason ?? "read-back-mismatch", stage: "read-back", evidence });
    if (renderAdapter === undefined)
      return result({ stored: true, stage: "read-back", evidence, inventoryVerified: true });
    // Offline connection: a fresh read-back inside the consumption
    // gate, resolving only local keys. A failure here does not undo
    // the verified save, so stored stays true while offlineConsumed
    // stays false and the reason says why; renderingVerified is
    // never claimed by this synthetic adapter step.
    let consumed;
    try { consumed = await consumeOfflineVectorDeviceFontStoredBundle({
      plan: canonical, resources: acquired.resources, entries: acquired.entries,
      session: acquired.session, nowMs, store: lease.readStore(),
      adapter: renderAdapter }); }
    catch (error) {
      if (safeError(error) === "OfflineVectorOutcomeUnknownError")
        lease.ambiguous = true;
      return result({ stored: true, reason: "offline-render-failed",
        stage: "offline-render", errorName: safeError(error), evidence,
        inventoryVerified: true }); }
    if (!consumed.consumed)
      return result({ stored: true, reason: consumed.reason ?? "offline-render-rejected",
        stage: "offline-render", evidence, inventoryVerified: true });
    return result({ stored: true, stage: "offline-render", evidence,
      inventoryVerified: true, offlineConsumed: true });
  } finally { lease.release(); }
}
