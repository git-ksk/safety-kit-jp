/**
 * Offline vector-map write/delete failure gate (ROADMAP
 * 2026-12-28, OpenFreeMap design, slice 20). Not shipped in
 * the PWA build; no fetch, URL generation, rendering, or
 * real storage here. Orchestration runs over an INJECTED
 * trusted fake/test adapter only. The caller exclusively owns one
 * adapter identity; its methods are own callable data properties.
 * The in-process lease is not durable or shared across wrappers.
 *
 * Success ("saved": true) means only this: the slice-17
 * bundle gate verified the synthetic resources on one
 * snapshot, the declared saved-at timestamp is canonical
 * UTC and not in the future against a separate trusted
 * clock, every verified resource copy was handed to the
 * adapter's staging area, and the adapter acknowledged
 * commit. An unverified bundle or invalid saved-at never
 * touches the adapter, so no partial or unverified map can
 * replace the previously committed state. A pre-commit
 * write failure discards staging and rethrows the original
 * error even when discard itself fails or never finishes;
 * a commit or delete failure may be post-effect and is
 * reported as outcome-unknown, never as rolled back.
 * Timeouts bound observation, never cancel an underlying
 * operation, so a timed-out adapter identity is fenced
 * permanently: no new save/delete and no conflicting
 * discard. This does not prove anything was stored
 * durably or that a map renders offline;
 * inventoryVerified and renderingVerified therefore
 * remain false after save alone. Real acquisition, persistent-storage
 * acceptance, and publication each need their own
 * approval.
 */
import { parseOfflineMapTimestamp } from "./offline-map-meta.mjs";
import { verifyOfflineVectorBundle } from "./offline-map-vector-bundle.mjs";
import { describeOfflineVectorBundleState } from "./offline-map-vector-state.mjs";
import { OFFLINE_VECTOR_LIMITS, verifyOfflineVectorLedger } from "./offline-map-vector-ledger.mjs";
import { readPlainRecord, rederiveOfflineMapPlan } from "./offline-map-plan.mjs";
import { localResourceKey } from "./offline-map-vector-render-keys.mjs";

export const OFFLINE_VECTOR_STORE_LIMITS = Object.freeze({
  defaultOperationTimeoutMs: 5000,
  defaultCleanupTimeoutMs: 5000,
  maxTimeoutMs: 30000,
  maxShelterPins: 500,
});
const owners = new WeakMap(); // same-process, exact adapter identity only
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(
  typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(
  typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(
  typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

class AdapterTimeout extends Error {
  constructor(label) {
    super(`${label} timed out; adapter fenced, outcome may be unknown`);
    this.name = "OfflineVectorAdapterTimeout";
  }
}
export class OfflineVectorOutcomeUnknownError extends Error {
  constructor(label, cause) {
    super(`${label} outcome unknown; adapter fenced, do not assume rollback`,
      { cause });
    this.name = "OfflineVectorOutcomeUnknownError";
  }
}
function checkTimeout(value) {
  if (!Number.isInteger(value) || value < 1 ||
      value > OFFLINE_VECTOR_STORE_LIMITS.maxTimeoutMs) {
    throw new RangeError("timeout outside 1..maxTimeoutMs");
  }
}
function acquire(store) {
  if (owners.has(store)) {
    throw new Error("adapter is busy or fenced; do not reuse");
  }
  const lease = { fenced: false };
  owners.set(store, lease);
  return lease;
}
function release(store, lease) {
  if (!lease.fenced && owners.get(store) === lease) owners.delete(store);
}
async function bounded(label, operation, ms, lease) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          lease.fenced = true;
          reject(new AdapterTimeout(label));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function discardAfterSettled(discard, timeout, lease) {
  // A timed-out in-flight write may still mutate staging:
  // never start discard or reuse its adapter as though
  // work had stopped. Discard failure fences the adapter
  // but must never mask the original write error.
  if (lease.fenced) return;
  try {
    await bounded("discard", discard, timeout, lease);
  } catch {
    lease.fenced = true;
  }
}

// Capture trusted injected adapter methods once, only while holding
// its identity lease and after the input gate passes. Accessors are
// not part of this fake-adapter contract.
function adapterMethods(store, names) {
  const methods = Object.create(null);
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(store, name);
    if (!descriptor || !Object.hasOwn(descriptor, "value") ||
        typeof descriptor.value !== "function") {
      throw new TypeError("adapter must have callable data properties");
    }
    methods[name] = descriptor.value;
  }
  return methods;
}

// Take each private copy synchronously when its validated byte
// length is charged; later descriptor traps cannot mutate an earlier
// source view and bypass the aggregate cap. Never retry an invalid
// caller-owned input in the bundle gate.
function snapshotBlobs(blobs) {
  try {
    if (!Array.isArray(blobs)) return { reason: "invalid-blobs" };
    const count = Object.getOwnPropertyDescriptor(blobs, "length")?.value;
    if (!Number.isSafeInteger(count) || count < 0 ||
        count > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(blobs).length !== count + 1) {
      return { reason: "invalid-blobs" };
    }
    const snapshot = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const d = Object.getOwnPropertyDescriptor(blobs, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) {
        return { reason: "invalid-blobs" };
      }
      const blob = d.value;
      if (!blob || typeof blob !== "object") return { reason: "invalid-blobs" };
      const proto = Object.getPrototypeOf(blob);
      if (proto !== Object.prototype && proto !== null) {
        return { reason: "invalid-blobs" };
      }
      const descriptors = Object.getOwnPropertyDescriptors(blob);
      if (Reflect.ownKeys(descriptors).length !== 3) {
        return { reason: "invalid-blobs" };
      }
      const record = Object.create(null);
      for (const key of ["kind", "id", "bytes"]) {
        const descriptor = descriptors[key];
        if (!descriptor || !descriptor.enumerable ||
            !Object.hasOwn(descriptor, "value")) return { reason: "invalid-blobs" };
        record[key] = descriptor.value;
      }
      if (typeof record.kind !== "string" || typeof record.id !== "string" ||
          typedArrayName.call(record.bytes) !== "Uint8Array") {
        return { reason: "invalid-blob" };
      }
      // SharedArrayBuffer-backed views fail here.
      arrayBufferLength.call(typedArrayBuffer.call(record.bytes));
      const size = typedArrayLength.call(record.bytes);
      if (size > OFFLINE_VECTOR_LIMITS.maxTotalBytes - total) {
        return { reason: "bundle-too-large" };
      }
      const copy = new Uint8Array(size);
      typedArraySet.call(copy, record.bytes);
      if (typedArrayLength.call(copy) !== size ||
          typedArrayLength.call(record.bytes) !== size) {
        return { reason: "invalid-blob" };
      }
      total += size;
      record.bytes = copy;
      snapshot.push(record);
    }
    return { snapshot };
  } catch {
    return { reason: "invalid-blob" };
  }
}

function result(fields) {
  return Object.freeze({
    saved: false,
    bundleVerified: false,
    inventoryVerified: false,
    renderingVerified: false,
    reason: null,
    savedAt: null,
    resourceCount: null,
    totalBytes: null,
    ...fields,
  });
}

/**
 * Stage and commit a synthetic vector bundle through an
 * injected adapter. Fail-closed: an unverified bundle or
 * invalid saved-at returns saved:false without touching
 * the adapter. Pre-commit write failures discard staging
 * and rethrow the original error; commit failures throw
 * OfflineVectorOutcomeUnknownError. A commit
 * acknowledgement in a mock does not prove real inventory.
 */
export async function saveOfflineVectorBundle(options) {
  const {
    plan, entries, session, blobs, savedAt, nowMs, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
    cleanupTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultCleanupTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("staging adapter required");
  }
  checkTimeout(operationTimeoutMs);
  checkTimeout(cleanupTimeoutMs);
  // Reserve identity synchronously before verification can await or
  // caller-owned descriptor traps can reenter. No method access yet.
  const lease = acquire(store);
  try {
    const { snapshot, reason } = snapshotBlobs(blobs);
    if (!snapshot) return result({ reason });
    const savedAtValid = parseOfflineMapTimestamp(savedAt, nowMs) !== null;
    const bundle = await verifyOfflineVectorBundle(plan, entries, session, snapshot);
    if (!bundle.bundleVerified) {
      return result({
        reason: bundle.reason ?? "bundle-not-verified",
        totalBytes: bundle.totalBytes,
      });
    }
    if (!savedAtValid) {
      return result({
        bundleVerified: true,
        reason: "invalid-saved-at",
        totalBytes: bundle.totalBytes,
      });
    }
    const methods = adapterMethods(store, ["writeResource", "commit", "discard"]);
    let meta, success;
    try {
      for (const record of snapshot) {
        // Stage a fresh copy so adapter-side mutation of a staged
        // buffer cannot reach the verified snapshot.
        const staged = new Uint8Array(record.bytes);
        await bounded("write",
          () => Reflect.apply(methods.writeResource, store,
            [record.kind, record.id, staged]), operationTimeoutMs, lease);
      }
      meta = Object.freeze({
        savedAt,
        resourceCount: snapshot.length,
        totalBytes: bundle.totalBytes,
      });
      success = result({
        saved: true,
        bundleVerified: true,
        savedAt,
        resourceCount: snapshot.length,
        totalBytes: bundle.totalBytes,
      });
    } catch (error) {
      await discardAfterSettled(
        () => Reflect.apply(methods.discard, store, []), cleanupTimeoutMs, lease);
      throw error;
    }
    try {
      await bounded("commit", () => Reflect.apply(methods.commit, store, [meta]),
        operationTimeoutMs, lease);
    } catch (error) {
      lease.fenced = true;
      throw new OfflineVectorOutcomeUnknownError("commit", error);
    }
    return success;
  } finally {
    release(store, lease);
  }
}

function snapshotStored(stored) {
  try {
    if (stored === null) return { empty: true };
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      return { reason: "invalid-stored-bundle" };
    }
    const proto = Object.getPrototypeOf(stored);
    if (proto !== Object.prototype && proto !== null) {
      return { reason: "invalid-stored-bundle" };
    }
    const descriptors = Object.getOwnPropertyDescriptors(stored);
    if (Reflect.ownKeys(descriptors).length !== 2) {
      return { reason: "invalid-stored-bundle" };
    }
    const record = Object.create(null);
    for (const key of ["meta", "blobs"]) {
      const descriptor = descriptors[key];
      if (!descriptor || !descriptor.enumerable ||
          !Object.hasOwn(descriptor, "value")) {
        return { reason: "invalid-stored-bundle" };
      }
      record[key] = descriptor.value;
    }
    const meta = record.meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      return { reason: "invalid-stored-bundle" };
    }
    const metaProto = Object.getPrototypeOf(meta);
    if (metaProto !== Object.prototype && metaProto !== null) {
      return { reason: "invalid-stored-bundle" };
    }
    const metaDescriptors = Object.getOwnPropertyDescriptors(meta);
    if (Reflect.ownKeys(metaDescriptors).length !== 3) {
      return { reason: "invalid-stored-bundle" };
    }
    const metaSnapshot = Object.create(null);
    for (const key of ["savedAt", "resourceCount", "totalBytes"]) {
      const descriptor = metaDescriptors[key];
      if (!descriptor || !descriptor.enumerable ||
          !Object.hasOwn(descriptor, "value")) {
        return { reason: "invalid-stored-bundle" };
      }
      metaSnapshot[key] = descriptor.value;
    }
    const { snapshot, reason } = snapshotBlobs(record.blobs);
    if (!snapshot) return { reason: reason ?? "invalid-stored-bundle" };
    return { meta: metaSnapshot, snapshot };
  } catch {
    return { reason: "invalid-stored-bundle" };
  }
}

// Capture the caller's expected canonical plan and bounded ledger
// under the adapter lease, before readSaved can run. Only validated,
// scalar records enter the private frozen context. Preserve an invalid
// context as a finite sentinel rather than consulting caller refs again.
function captureStoredExpectation(plan, entries, session) {
  let savedPlan;
  try {
    savedPlan = rederiveOfflineMapPlan(plan);
  } catch {
    return { reason: "invalid-plan" };
  }
  let savedEntries;
  try {
    if (!Array.isArray(entries)) return { reason: "invalid-entries" };
    const count = Object.getOwnPropertyDescriptor(entries, "length")?.value;
    if (!Number.isSafeInteger(count) || count < 0 ||
        count > OFFLINE_VECTOR_LIMITS.maxEntries ||
        Reflect.ownKeys(entries).length !== count + 1) {
      return { reason: "invalid-entries" };
    }
    savedEntries = [];
    for (let i = 0; i < count; i += 1) {
      const d = Object.getOwnPropertyDescriptor(entries, String(i));
      const entry = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, ["kind", "id", "byteCount", "sha256"])
        : null;
      if (!entry) return { reason: "invalid-entries" };
      savedEntries.push(Object.freeze(entry));
    }
    Object.freeze(savedEntries);
  } catch {
    return { reason: "invalid-entries" };
  }
  let savedSession;
  try {
    savedSession = readPlainRecord(session,
      ["tileFetchStarts", "maxConcurrency", "receivedBytes"]);
    if (!savedSession) return { reason: "invalid-session" };
    Object.freeze(savedSession);
  } catch {
    return { reason: "invalid-session" };
  }
  const ledger = verifyOfflineVectorLedger(savedPlan, savedEntries, savedSession);
  if (!ledger.ledgerVerified) {
    return { reason: ledger.reason ?? "bundle-not-verified", totalBytes: ledger.totalBytes };
  }
  return Object.freeze({ plan: savedPlan, entries: savedEntries, session: savedSession });
}

/**
 * Read back through the injected adapter and verify the
 * stored inventory (slice 21). Success
 * ("inventoryVerified": true) means only this: the
 * adapter returned a meta record and resource bytes, the
 * bytes pass the slice-17 bundle gate against the same
 * plan/entries/session on one private snapshot, and the
 * meta saved-at is canonical UTC, not in the future, and
 * its resource count and total bytes match the verified
 * read-back exactly. An absent bundle, a flipped byte, a
 * missing resource, or a meta mismatch never reports
 * verified inventory. A read failure propagates the
 * original error (it is not an empty store); a read
 * timeout fences the adapter. This proves nothing about
 * durable real storage or offline rendering;
 * renderingVerified remains false.
 */
export async function verifyOfflineVectorStoredBundle(options) {
  const {
    plan, entries, session, nowMs, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("read adapter required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    const expectation = captureStoredExpectation(plan, entries, session);
    const { outcome } = await readAndVerifyStored(
      { expectation, nowMs, store, operationTimeoutMs }, lease);
    return outcome;
  } finally {
    release(store, lease);
  }
}

async function readAndVerifyStored(
  { expectation, nowMs, store, operationTimeoutMs, describe = false, point = null }, lease,
) {
    const methods = adapterMethods(store, ["readSaved"]);
    const stored = await bounded("read",
      () => Reflect.apply(methods.readSaved, store, []),
      operationTimeoutMs, lease);
    // Snapshot meta and bytes synchronously before any
    // further await, so later adapter-side mutation of the
    // returned views cannot change what is verified.
    const { empty, meta, snapshot, reason } = snapshotStored(stored);
    if (empty) return { outcome: result({ reason: "no-saved-bundle" }) };
    if (!snapshot) return { outcome: result({ reason }) };
    if (expectation.reason) {
      return { outcome: result({
        reason: expectation.reason,
        totalBytes: expectation.totalBytes ?? null,
      }) };
    }
    const { plan, entries, session } = expectation;
    // The display-state gate already verifies the complete bundle;
    // reuse its verdict instead of repeating the SHA/glyph/sprite gate.
    const state = describe ? await describeOfflineVectorBundleState(
      plan, entries, session, snapshot, meta.savedAt, nowMs, point) : null;
    const bundle = state ?? await verifyOfflineVectorBundle(
      plan, entries, session, snapshot);
    if (!bundle.bundleVerified) {
      return { outcome: result({
        reason: bundle.reason ?? "bundle-not-verified",
        totalBytes: bundle.totalBytes,
      }) };
    }
    const metaMatches =
      parseOfflineMapTimestamp(meta.savedAt, nowMs) !== null &&
      meta.resourceCount === snapshot.length &&
      meta.totalBytes === bundle.totalBytes;
    if (!metaMatches) {
      return { outcome: result({
        bundleVerified: true,
        reason: "stored-meta-mismatch",
        totalBytes: bundle.totalBytes,
      }) };
    }
    return {
      outcome: result({
        bundleVerified: true,
        inventoryVerified: true,
        savedAt: meta.savedAt,
        resourceCount: snapshot.length,
        totalBytes: bundle.totalBytes,
      }),
      state,
    };
}

// Capture the caller's point with the same strict shape the
// state gate requires, synchronously before the read await.
function capturePoint(point) {
  if (point === null) return null;
  const invalid = Object.freeze({ lat: Number.NaN, lon: Number.NaN });
  try {
    if (!point || typeof point !== "object") return invalid;
    const proto = Object.getPrototypeOf(point);
    if (proto !== Object.prototype && proto !== null) return invalid;
    const descriptors = Object.getOwnPropertyDescriptors(point);
    const withAccuracy = Object.hasOwn(descriptors, "accuracyMeters");
    const keys = withAccuracy ? ["lat", "lon", "accuracyMeters"] : ["lat", "lon"];
    if (Reflect.ownKeys(descriptors).length !== keys.length) return invalid;
    const record = {};
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!descriptor || !descriptor.enumerable ||
          !Object.hasOwn(descriptor, "value")) return invalid;
      record[key] = descriptor.value;
    }
    return Object.freeze(record);
  } catch {
    return invalid;
  }
}

/**
 * Display state of the stored bundle (slice 21). The
 * slice-18/19 state verdict is computed only from the
 * read-back snapshot under the same adapter
 * lease, so a bundle that was never saved, or whose
 * stored bytes no longer verify, can never become a
 * display candidate. A stale or out-of-range stored
 * bundle keeps inventoryVerified true (the inventory did
 * verify) while its state stays stale/out-of-range, never
 * current or safe. renderingVerified remains false; real
 * storage and offline rendering are unproven.
 */
export async function describeOfflineVectorStoredState(options) {
  const {
    plan, entries, session, nowMs, point = null, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("read adapter required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    const expectation = captureStoredExpectation(plan, entries, session);
    const capturedPoint = capturePoint(point);
    const { outcome, state } = await readAndVerifyStored(
      { expectation, nowMs, store, operationTimeoutMs,
        describe: true, point: capturedPoint }, lease);
    if (!outcome.inventoryVerified) {
      return Object.freeze({
        state: "unavailable",
        bundleVerified: outcome.bundleVerified,
        inventoryVerified: false,
        renderingVerified: false,
        reason: outcome.reason,
        savedDate: null,
        ageDays: null,
        stale: false,
        insidePlannedBounds: null,
        accuracyMeters: null,
        totalBytes: outcome.totalBytes,
        label: "オフライン地図は未確認です。模式図・一覧も併用してください",
      });
    }
    return Object.freeze({
      ...state,
      inventoryVerified: state.bundleVerified,
      label: state.label.replace("保存日時の候補（未検証）",
        "保存日時（読み戻し照合済み・実表示未確認）"),
    });
  } finally {
    release(store, lease);
  }
}

// Snapshot caller-owned shelter records synchronously, before
// any await. Strict shape only: an accessor, duplicate id,
// malformed coordinate, or over-cap list invalidates the whole
// pin set (fail-closed) rather than silently dropping entries,
// so a partial pin layer is never presented as complete.
// An empty list is the permitted exception and stays valid.
function captureShelterPins(shelters) {
  try {
    if (!Array.isArray(shelters)) return null;
    const length = Object.getOwnPropertyDescriptor(shelters, "length");
    const count = length?.value;
    if (!length || !Object.hasOwn(length, "value") ||
        !Number.isSafeInteger(count) || count < 0 ||
        count > OFFLINE_VECTOR_STORE_LIMITS.maxShelterPins) return null;
    const keys = new Set(Reflect.ownKeys(shelters));
    if (keys.size !== count + 1 || !keys.has("length")) return null;
    const seen = new Set();
    const pins = [];
    for (let i = 0; i < count; i++) {
      const key = String(i);
      if (!keys.has(key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(shelters, key);
      if (!descriptor || !descriptor.enumerable ||
          !Object.hasOwn(descriptor, "value")) return null;
      const record = readPlainRecord(descriptor.value,
        ["id", "name", "lat", "lon"]);
      if (!record || typeof record.id !== "string" ||
          record.id.length === 0 || record.id.length > 128 ||
          typeof record.name !== "string" ||
          record.name.length === 0 || record.name.length > 256 ||
          !Number.isFinite(record.lat) || record.lat < -90 ||
          record.lat > 90 || !Number.isFinite(record.lon) ||
          record.lon < -180 || record.lon > 180 ||
          seen.has(record.id)) return null;
      seen.add(record.id);
      pins.push(Object.freeze({ id: record.id, name: record.name,
        lat: record.lat, lon: record.lon }));
    }
    return Object.freeze(pins);
  } catch {
    return null;
  }
}

/**
 * Shelter pins for the stored bundle (slice 22). Success
 * means only this: the read-back inventory verified, the
 * display state is "candidate", and every supplied shelter
 * record was well-formed; then exactly the shelters inside
 * the recomputed planned bounds are returned as pins and
 * the rest are counted as outside, never pinned. A stale,
 * out-of-range, uncertain, or unverified bundle yields no
 * pins at all, and a malformed shelter list yields no pins
 * rather than a partial layer; the schematic/list fallback
 * remains. This proves nothing about real rendering;
 * renderingVerified remains false.
 */
export async function describeOfflineVectorStoredShelterPins(options) {
  const {
    plan, entries, session, nowMs, point = null, shelters, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("read adapter required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    const expectation = captureStoredExpectation(plan, entries, session);
    const capturedPoint = capturePoint(point);
    const capturedPins = captureShelterPins(shelters);
    // Only the canonical plan already captured for inventory verification
    // may authorize the pin bounds. Never revisit the caller's plan.
    const bounds = expectation.plan?.bounds ?? null;
    const { outcome, state } = await readAndVerifyStored(
      { expectation, nowMs, store, operationTimeoutMs,
        describe: true, point: capturedPoint }, lease);
    const noPins = (base, pinsReason) => Object.freeze({
      ...base, pins: Object.freeze([]), pinCount: 0,
      outsideCount: 0, pinsReason,
    });
    if (!outcome.inventoryVerified || !state) {
      return noPins({
        state: "unavailable",
        bundleVerified: outcome.bundleVerified,
        inventoryVerified: false,
        renderingVerified: false,
        reason: outcome.reason,
        totalBytes: outcome.totalBytes,
        label: "オフライン地図は未確認です。模式図・一覧も併用してください",
      }, outcome.reason ?? "unavailable");
    }
    const base = {
      ...state,
      inventoryVerified: state.bundleVerified,
      label: state.label.replace("保存日時の候補（未検証）",
        "保存日時（読み戻し照合済み・実表示未確認）"),
    };
    if (state.state !== "candidate" || bounds === null) {
      return noPins(base, state.reason ?? state.state);
    }
    if (capturedPins === null) {
      return noPins(base, "invalid-shelter-pins");
    }
    const pins = [];
    let outsideCount = 0;
    for (const pin of capturedPins) {
      if (pin.lat >= bounds.south && pin.lat <= bounds.north &&
          pin.lon >= bounds.west && pin.lon <= bounds.east) {
        pins.push(pin);
      } else {
        outsideCount++;
      }
    }
    return Object.freeze({
      ...base, pins: Object.freeze(pins), pinCount: pins.length,
      outsideCount, pinsReason: null,
    });
  } finally {
    release(store, lease);
  }
}


// Only plans derived from the verified inventory may reach the synthetic
// renderer. This receipt is in-process, not durable/storage authority.
const renderPlans = new WeakSet();
export function isVerifiedStoredRenderPlan(plan) { return renderPlans.has(plan); }

function buildRenderPlan(expectation, totalBytes) {
  const groups = { tile: [], style: [], sprite: [], glyph: [] };
  for (const entry of expectation.entries) {
    const key = localResourceKey(entry.kind, entry.id);
    if (!Object.hasOwn(groups, entry.kind) || key === null) {
      return { renderPlan: null, reason: "non-local-resource-reference" };
    }
    groups[entry.kind].push(key);
  }
  if (groups.style.length !== 1 || groups.sprite.length < 1 ||
      groups.glyph.length < 1 ||
      groups.tile.length !== expectation.plan.tileCount) {
    return { renderPlan: null, reason: "incomplete-render-resources" };
  }
  const renderPlan = Object.freeze({
      networkRequired: false,
      attribution:
        "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors",
      bounds: Object.freeze({ ...expectation.plan.bounds }),
      minZoom: expectation.plan.minZoom,
      maxZoom: expectation.plan.maxZoom,
      styleKey: groups.style[0],
      spriteKeys: Object.freeze(groups.sprite),
      glyphKeys: Object.freeze(groups.glyph),
      tileKeys: Object.freeze(groups.tile),
      resourceCount: expectation.entries.length,
      totalBytes,
  });
  renderPlans.add(renderPlan);
  return { reason: null, renderPlan };
}

/**
 * Local-only render plan for the stored bundle (slice 23).
 * Success means only this: the read-back inventory verified,
 * the display state is "candidate" (a missing point, e.g.
 * location permission denied, stays a candidate with
 * insidePlannedBounds null and never claims current-position
 * coverage), and every resource in the captured ledger is
 * referenced by a local identifier only -- no URL, absolute
 * path, or backslash reference -- with exactly one style and
 * at least one sprite and glyph resource. The plan then
 * names only those stored resources, the recomputed bounds,
 * and the fixed attribution, with networkRequired false.
 * A stale, out-of-range, uncertain, unverified, or
 * non-locally-referenced bundle yields no plan at all; the
 * schematic/list fallback remains. This is a plan over
 * synthetic resources only: it does not prove a renderer
 * decodes or draws anything offline, so renderingVerified
 * remains false. Real rendering acceptance and publication
 * each need their own approval.
 */
export async function describeOfflineVectorStoredRenderPlan(options) {
  const {
    plan, entries, session, nowMs, point = null, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("read adapter required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    const expectation = captureStoredExpectation(plan, entries, session);
    const capturedPoint = capturePoint(point);
    const { outcome, state } = await readAndVerifyStored(
      { expectation, nowMs, store, operationTimeoutMs,
        describe: true, point: capturedPoint }, lease);
    const noPlan = (base, renderPlanReason) => Object.freeze({
      ...base, renderPlan: null, renderPlanReason,
    });
    if (!outcome.inventoryVerified || !state) {
      return noPlan({
        state: "unavailable",
        bundleVerified: outcome.bundleVerified,
        inventoryVerified: false,
        renderingVerified: false,
        reason: outcome.reason,
        totalBytes: outcome.totalBytes,
        label: "オフライン地図は未確認です。模式図・一覧も併用してください",
      }, outcome.reason ?? "unavailable");
    }
    const base = {
      ...state,
      inventoryVerified: state.bundleVerified,
      label: state.label.replace("保存日時の候補（未検証）",
        "保存日時（読み戻し照合済み・実表示未確認）"),
    };
    if (state.state !== "candidate") {
      return noPlan(base, state.reason ?? state.state);
    }
    const built = buildRenderPlan(expectation, outcome.totalBytes);
    if (!built.renderPlan) return noPlan(base, built.reason);
    return Object.freeze({
      ...base, renderPlan: built.renderPlan, renderPlanReason: null,
    });
  } finally {
    release(store, lease);
  }
}


/**
 * Combined offline display verdict (slice 24): display
 * state, shelter pins, and the local-only render plan from
 * ONE read-back snapshot under one adapter lease, so pins
 * and plan can never come from different stored bundles
 * (e.g. a delete or replacement between two reads). Pins
 * follow slice 22 and the plan follows slice 23; either
 * part failing yields that part empty/null with its own
 * reason while the verified state stays visible, and a
 * non-candidate state yields neither. Synthetic resources
 * only; renderingVerified remains false and real rendering,
 * storage acceptance, and publication stay separately gated.
 */
export async function describeOfflineVectorStoredDisplay(options) {
  const {
    plan, entries, session, nowMs, point = null, shelters, store,
    operationTimeoutMs =
      OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
  } = options ?? {};
  if (!store || typeof store !== "object") {
    throw new TypeError("read adapter required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    const expectation = captureStoredExpectation(plan, entries, session);
    const capturedPoint = capturePoint(point);
    const capturedPins = captureShelterPins(shelters);
    const bounds = expectation.plan?.bounds ?? null;
    const { outcome, state } = await readAndVerifyStored(
      { expectation, nowMs, store, operationTimeoutMs,
        describe: true, point: capturedPoint }, lease);
    const empty = (base, reason) => Object.freeze({
      ...base,
      pins: Object.freeze([]), pinCount: 0, outsideCount: 0,
      pinsReason: reason, renderPlan: null, renderPlanReason: reason,
    });
    if (!outcome.inventoryVerified || !state) {
      return empty({
        state: "unavailable",
        bundleVerified: outcome.bundleVerified,
        inventoryVerified: false,
        renderingVerified: false,
        reason: outcome.reason,
        totalBytes: outcome.totalBytes,
        label: "オフライン地図は未確認です。模式図・一覧も併用してください",
      }, outcome.reason ?? "unavailable");
    }
    const base = {
      ...state,
      inventoryVerified: state.bundleVerified,
      label: state.label.replace("保存日時の候補（未検証）",
        "保存日時（読み戻し照合済み・実表示未確認）"),
    };
    if (state.state !== "candidate" || bounds === null) {
      return empty(base, state.reason ?? state.state);
    }
    let pins = [], outsideCount = 0, pinsReason = null;
    if (capturedPins === null) {
      pinsReason = "invalid-shelter-pins";
    } else {
      for (const pin of capturedPins) {
        if (pin.lat >= bounds.south && pin.lat <= bounds.north &&
            pin.lon >= bounds.west && pin.lon <= bounds.east) {
          pins.push(pin);
        } else {
          outsideCount++;
        }
      }
    }
    const built = buildRenderPlan(expectation, outcome.totalBytes);
    return Object.freeze({
      ...base,
      pins: Object.freeze(pins), pinCount: pins.length, outsideCount,
      pinsReason,
      renderPlan: built.renderPlan, renderPlanReason: built.reason,
    });
  } finally {
    release(store, lease);
  }
}

/** Mock adapter acknowledgement only. On ambiguous failure fence it. */
export async function deleteOfflineVectorBundle(
  store,
  operationTimeoutMs =
    OFFLINE_VECTOR_STORE_LIMITS.defaultOperationTimeoutMs,
) {
  if (!store || typeof store !== "object") {
    throw new TypeError("store adapter with deleteSaved required");
  }
  checkTimeout(operationTimeoutMs);
  const lease = acquire(store);
  try {
    const methods = adapterMethods(store, ["deleteSaved"]);
    try {
      await bounded("delete", () => Reflect.apply(methods.deleteSaved, store, []),
        operationTimeoutMs, lease);
    } catch (error) {
      lease.fenced = true;
      throw new OfflineVectorOutcomeUnknownError("delete", error);
    }
    return true;
  } finally {
    release(store, lease);
  }
}
