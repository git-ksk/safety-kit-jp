/** Acquire/save/readback acceptance; not shipped. The synthetic
 * route is the default. The real acceptance route (owner-approved
 * 2026-12-30/31) additionally requires the device-font profile,
 * the trusted HTTPS browser IndexedDB route and platform fetch
 * (origin-only referrer and CORS, no custom User-Agent); it never enables publication. The same
 * canonical confirmation plan and an exclusive session are held through
 * all awaits. With an explicitly injected IndexedDB factory (device-font
 * profile only) the save goes through the real IndexedDB adapter and the
 * read-back / offline-render consumption use separate adapter instances
 * over the same factory, under one in-process factory lease; that lease
 * is not a cross-tab lock and proves no browser durability. Real
 * rendering or publication is not authorized here. Evidence
 * deliberately omits location/raw identifiers.
 */
import { captureBrowserTransport, expectedRealUrls, validateRealPreflight }
  from "./offline-map-vector-real-policy.mjs";
import { bindRealWitnessSession }
  from "./offline-map-vector-real-witness.mjs";
import { OFM_FIXTURE } from "./offline-map-vector-provider.mjs";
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
import {
  createOfflineVectorDeviceFontIndexedDbStore,
  consumeOfflineVectorDeviceFontSaveAbort,
} from "./offline-map-vector-device-font-idb.mjs";
import { consumeOfflineVectorDeviceFontStoredBundle }
  from "./offline-map-vector-device-font-render.mjs";
import { acquireOfflineVectorAdapter, releaseOfflineVectorAdapter }
  from "./offline-map-vector-adapter-lease.mjs";

// Only this module creates authority, after confirmation, preflight
// and factory lease. The lower-level functions may consume once in order;
// no public API can mint or replay this object. This is an API-misuse
// boundary, not isolation against code controlling the browser realm.
const realRuns = new WeakMap();
export function consumeOfflineVectorRealPhase(token, phase, planKey, estimatedBytes) {
  const run = realRuns.get(token);
  if (!run || run.phase !== phase || run.planKey !== planKey ||
      run.estimatedBytes !== estimatedBytes) return null;
  run.phase = phase === "acquire" ? "fetch" : "consumed";
  return run.browser;
}
function evidenceOf(plan, acquired, confirmed = null, profileId = null, acquisitionTimeoutMs = null) {
  return Object.freeze({ radiusMeters: plan.radiusMeters, minZoom: plan.minZoom,
    maxZoom: plan.maxZoom, tileCount: plan.tileCount, resourceCount: acquired.entries.length,
    preliminaryRequests: acquired.preliminaryRequests, resourceRequests: acquired.resourceRequests,
    tileFetchStarts: acquired.session.tileFetchStarts, maxConcurrency: acquired.session.maxConcurrency,
    receivedBytes: acquired.session.receivedBytes,
    acquisitionTimeoutMs,
    storedBytes: confirmed ? confirmed.storedBytes : null,
    candidateStoredBytes: acquired.totalBytes,
    fontstackCount: acquired.fontstacks.length, sourceMaxZoom: acquired.sourceMaxZoom,
    savedAt: confirmed ? confirmed.savedAt : null, profileId,
    realAcceptance: false, // formal, externally witnessed acceptance not asserted
    realRoute: acquired.realRoute === true,
    browserCorsAcceptedResponses: acquired.browserCorsAcceptedResponses ?? 0,
    corsWildcardObservedResponses: acquired.corsWildcardObservedResponses ?? 0,
    corsExactObserved: acquired.corsExactObserved === true,
    attribution: LIMITS.attribution });
}
function result(fields) {
  return Object.freeze({ stored: false, reason: null, stage: null, errorName: null,
    evidence: null, inventoryVerified: false, renderingVerified: false,
    offlineConsumed: false,
    attribution: LIMITS.attribution, ...fields });
}
function errorOutcome(error, store) {
  try {
    if (consumeOfflineVectorDeviceFontSaveAbort(error, store))
      return { name: "OfflineVectorDeviceFontIdbAbortError", acknowledgedAbort: true };
    if (error instanceof OfflineVectorOutcomeUnknownError)
      return { name: "OfflineVectorOutcomeUnknownError", acknowledgedAbort: false };
  } catch {}
  return { name: "Error", acknowledgedAbort: false }; // never copy arbitrary name/message
}
function rendererShapeValid(adapter) {
  try {
    if (!adapter || typeof adapter !== "object") return false;
    const method = Object.getOwnPropertyDescriptor(adapter, "renderLocal");
    return Boolean(method && Object.hasOwn(method, "value") &&
      typeof method.value === "function");
  } catch {
    return false;
  }
}
function renderTimeoutValid(value) {
  return value === undefined ||
    (Number.isSafeInteger(value) && value >= 1 && value <= 30_000);
}
export async function acquireAndStoreOfflineVectorBundle(options) {
  const { plan, estimatedBytes, destination, confirmation, fetchImpl,
    store, indexedDB, renderAdapter, savedAt, nowMs, maxTotalBytes,
    syntheticOnly = false, timeoutMs, profileId, realAcceptance = false,
    operationTimeoutMs, renderTimeoutMs, realPreflight, realWitness,
    realWitnessSession } = options ?? {};
  const gate = describeOfflineVectorSaveConfirmation({ plan, estimatedBytes, destination, confirmation });
  if (!gate.saveCandidate) return result({ reason: gate.reason, stage: "confirmation" });
  const real = realAcceptance === true;
  if (realAcceptance !== undefined && typeof realAcceptance !== "boolean")
    return result({ reason: "real-acquisition-unapproved", stage: "confirmation" });
  if (!real && (syntheticOnly !== true || fetchImpl === globalThis.fetch))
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
  // Real acceptance must land in real persistent storage in the same
  // flow: device-font profile, IndexedDB route, platform fetch only.
  // Anything else is refused before any request or storage access.
  if (real && (!deviceFont || indexedDB === undefined ||
      store !== undefined || fetchImpl !== undefined ||
      syntheticOnly !== false || renderAdapter !== undefined ||
      renderTimeoutMs !== undefined))
    return result({ reason: "real-acceptance-requires-device-font-idb",
      stage: "confirmation" });
  if (!real && (realWitness !== undefined || realWitnessSession !== undefined))
    return result({ reason: "real-witness-unapproved", stage: "confirmation" });
  const captured = real ? captureBrowserTransport(indexedDB) : null;
  if (real && (!captured || !validateRealPreflight(realPreflight,
      gate.canonicalPlan, gate.summary, captured.origin, Date.now())))
    return result({ reason: "real-browser-preflight-unverified", stage: "confirmation" });
  // Raw ACAO is not exposed to page JS, so the real route additionally
  // requires the trusted runner's external observation (Issue #440,
  // F2). A bare caller callback (realWitness) grants nothing: only a
  // branded runner witness session bound to this exact plan,
  // generation, and expected response set is accepted, and it binds
  // once. Without it, refuse before any request starts.
  let witnessGate = null;
  let browser = captured;
  const generation = OFM_FIXTURE.tileBase.split("/").at(-1);
  if (real) {
    if (realWitness !== undefined)
      return result({ reason: "raw-cors-witness-unavailable", stage: "confirmation" });
    witnessGate = bindRealWitnessSession(realWitnessSession, {
      transport: captured.transport, cors: captured.cors,
      planKey: gate.summary.planKey, generation,
      expectedUrls: expectedRealUrls(gate.canonicalPlan) ?? [],
      expectedCounts: { [OFM_FIXTURE.styleUrl]: 2 },
    });
    if (!witnessGate)
      return result({ reason: "raw-cors-witness-unavailable", stage: "confirmation" });
    browser = Object.freeze({ ...captured,
      transport: witnessGate.transport, cors: witnessGate.cors });
  }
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
  const profileTag = deviceFont ? DEVICE_FONT_PROFILE_ID : null;
  const unconfirmedEvidence = acquired =>
    evidenceOf(canonical, acquired, null, profileTag, timeoutMs ?? LIMITS.maxTimeoutMs);
  const token = real ? Object.freeze({}) : null;
  if (real) realRuns.set(token, { phase: "acquire", browser,
    planKey: bound.planKey, estimatedBytes: bound.estimatedBytes });
  try {
    const acquired = await acquireOfflineVectorBundle({ plan: canonical, estimatedBytes: bound.estimatedBytes,
      destination: dest, confirmation: bound, maxTotalBytes, timeoutMs, profileId,
      ...(real ? { realAcceptance: true, realAuthority: token }
        : { fetchImpl, syntheticOnly: true }) });
    if (!acquired.acquired) return result({ reason: acquired.reason, stage: acquired.stage,
      evidence: real && (acquired.preliminaryRequests || acquired.resourceRequests)
        ? unconfirmedEvidence(acquired) : null });
    if (real && !acquired.corsExactObserved)
      return result({ reason: "raw-cors-witness-unavailable", stage: "fetch",
        evidence: unconfirmedEvidence(acquired) });
    if (real) {
      // Observation close: the external witness must confirm the exact
      // response count before the save binds to the observed snapshot.
      const confirmed = await witnessGate.confirm(
        acquired.preliminaryRequests + acquired.resourceRequests);
      if (!confirmed.ok || confirmed.planKey !== bound.planKey ||
          confirmed.generation !== generation ||
          confirmed.observedResponses !==
            acquired.preliminaryRequests + acquired.resourceRequests ||
          confirmed.expectedCount !== confirmed.observedResponses)
        return result({ reason: "raw-cors-witness-unavailable", stage: "fetch",
          evidence: unconfirmedEvidence(acquired) });
    }
    // Do not echo unvalidated caller-controlled timestamps or location in a
    // failed result. Existing save/readback validates the actual timestamp.
    let saved;
    try { saved = deviceFont
      ? await saveOfflineVectorDeviceFontBundle({ plan: canonical, resources: acquired.resources,
          entries: acquired.entries, session: acquired.session, blobs: acquired.blobs,
          savedAt, nowMs, store: lease.store, operationTimeoutMs })
      : await saveOfflineVectorBundle({ plan: canonical, entries: acquired.entries,
          session: acquired.session, blobs: acquired.blobs, savedAt, nowMs, store: lease.store,
          operationTimeoutMs }); }
    catch (error) {
      const outcome = errorOutcome(error, lease.store);
      if (!outcome.acknowledgedAbort) lease.ambiguous = true;
      return result({ reason: "save-failed", stage: "save", errorName: outcome.name,
        evidence: unconfirmedEvidence(acquired) }); }
    if (!saved.saved) return result({ reason: saved.reason ?? "save-rejected", stage: "save",
      evidence: unconfirmedEvidence(acquired) });
    const confirmed = Object.freeze({
      storedBytes: saved.totalBytes, savedAt: saved.savedAt,
    });
    const confirmedEvidence = acquired =>
      evidenceOf(canonical, acquired, confirmed, profileTag, timeoutMs ?? LIMITS.maxTimeoutMs);
    let verified;
    try { verified = deviceFont
      ? await verifyOfflineVectorDeviceFontStoredBundle({ plan: canonical,
          resources: acquired.resources, entries: acquired.entries,
          session: acquired.session, nowMs, operationTimeoutMs,
          store: lease.readStore() })
      : await verifyOfflineVectorStoredBundle({ plan: canonical, entries: acquired.entries,
          session: acquired.session, nowMs, operationTimeoutMs,
          store: lease.readStore() }); }
    catch (error) {
      lease.ambiguous = true;
      return result({ reason: "read-back-failed", stage: "read-back",
        errorName: errorOutcome(error).name, evidence: unconfirmedEvidence(acquired) }); }
    if (!verified.inventoryVerified || (deviceFont && !verified.readbackVerified) ||
        verified.savedAt !== saved.savedAt) {
      lease.ambiguous = true;
      return result({ reason: verified.reason ?? "read-back-mismatch", stage: "read-back",
        evidence: unconfirmedEvidence(acquired) });
    }
    if (renderAdapter === undefined)
      return result({ stored: true, stage: "read-back",
        evidence: confirmedEvidence(acquired), inventoryVerified: true });
    // Invalid renderer setup is not storage uncertainty. Prevalidate it
    // before consuming so it is distinguishable from a read-back error.
    if (!rendererShapeValid(renderAdapter))
      return result({ stored: true, reason: "invalid-renderer-adapter",
        stage: "offline-render", evidence: confirmedEvidence(acquired),
        inventoryVerified: true });
    if (!renderTimeoutValid(renderTimeoutMs))
      return result({ stored: true, reason: "invalid-render-timeout",
        stage: "offline-render", evidence: confirmedEvidence(acquired),
        inventoryVerified: true });
    // Offline connection: a fresh read-back inside the consumption
    // gate, resolving only local keys through the same canonical plan,
    // ledger and verified snapshot. A read-back failure there is also
    // storage uncertainty and fails closed (fencing the factory); only a
    // renderer rejection after matching verification preserves the save.
    let consumed;
    try { consumed = await consumeOfflineVectorDeviceFontStoredBundle({
      plan: canonical, expectedPlan: canonical, expectedSavedAt: saved.savedAt,
      resources: acquired.resources, entries: acquired.entries,
      session: acquired.session, nowMs, store: lease.readStore(),
      adapter: renderAdapter, operationTimeoutMs, renderTimeoutMs }); }
    catch (error) {
      lease.ambiguous = true;
      return result({ reason: "read-back-failed", stage: "read-back",
        errorName: errorOutcome(error).name, evidence: unconfirmedEvidence(acquired) }); }
    if (!consumed.readbackVerified) {
      lease.ambiguous = true;
      return result({ reason: consumed.reason ?? "read-back-mismatch",
        stage: "read-back", evidence: unconfirmedEvidence(acquired) });
    }
    if (!consumed.consumed)
      return result({ stored: true, reason: consumed.reason ?? "offline-render-rejected",
        stage: "offline-render", evidence: confirmedEvidence(acquired),
        inventoryVerified: true });
    return result({ stored: true, stage: "offline-render",
      evidence: confirmedEvidence(acquired), inventoryVerified: true,
      offlineConsumed: true });
  } finally { if (real) realRuns.delete(token); lease.release(); }
}
