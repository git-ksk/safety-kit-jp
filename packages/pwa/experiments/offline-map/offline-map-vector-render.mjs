/**
 * Synthetic renderer-adapter gate for the offline vector
 * render plan (ROADMAP 2026-12-28, OpenFreeMap design,
 * slice 27). Not shipped in the PWA build; no fetch, URL
 * generation, real rendering, or real storage here.
 *
 * Success ("consumed": true) means only this: an exact in-process
 * verified stored-inventory plan
 * declares networkRequired false, every resource key it
 * names is a local identifier (no URL, absolute path,
 * backslash, or control character), the key groups are
 * complete and duplicate-free with a matching resource
 * count, and the injected synthetic adapter finished while
 * resolving references only through resolveLocal, which
 * refuses anything outside the plan. A plan naming a
 * non-local reference never reaches the adapter, and an
 * adapter that reaches for an outside reference fails the
 * consumption instead of silently going to the network.
 * The resolver refuses further calls on timeout/completion, and
 * a caught forbidden call still fails the synthetic verdict.
 * networkRequests is null: no network observation is performed.
 * This is not a sandbox for arbitrary adapters.
 * This does not prove a real renderer decodes or draws
 * anything offline, so renderingVerified remains false.
 * Real rendering acceptance and publication each need
 * their own approval.
 */

import { validLocalResourceKey } from "./offline-map-vector-render-keys.mjs";
import { isVerifiedStoredRenderPlan } from "./offline-map-vector-store.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";
const MAX_KEYS = OFFLINE_VECTOR_LIMITS.maxEntries;
const MAX_CALLBACKS = MAX_KEYS * 4;
const validBounds = bounds => {
  if (!bounds || typeof bounds !== "object") return false;
  const { south, north, west, east } = bounds;
  return [south, north, west, east].every(
    v => typeof v === "number" && Number.isFinite(v)) &&
    south >= -90 && north <= 90 && south <= north &&
    west >= -180 && east <= 180 && west <= east;
};

const failure = reason => Object.freeze({
  consumed: false,
  renderingVerified: false,
  networkRequests: null,
  referencedKeys: Object.freeze([]),
  reason,
  label: "オフライン地図は未確認です。模式図・一覧も併用してください",
});

export async function consumeOfflineVectorRenderPlan(options) {
  const { renderPlan, adapter, operationTimeoutMs = 5000 } = options ?? {};
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("renderer adapter with renderLocal required");
  }
  if (!Number.isSafeInteger(operationTimeoutMs) || operationTimeoutMs < 1 ||
      operationTimeoutMs > 30_000) return failure("invalid-render-timeout");
  if (!renderPlan || typeof renderPlan !== "object")
    return failure("network-required-plan");
  // Untrusted fabricated plans never reach the adapter. Only inspect
  // own data to retain the existing explicit unsafe-reference reason.
  if (!isVerifiedStoredRenderPlan(renderPlan)) {
    const d = Object.getOwnPropertyDescriptor;
    try {
      if (d(renderPlan, "networkRequired")?.value !== false)
        return failure("network-required-plan");
      if (!validLocalResourceKey("style", d(renderPlan, "styleKey")?.value))
        return failure("non-local-resource-reference");
    } catch { return failure("unverified-render-plan"); }
    return failure("unverified-render-plan");
  }
  const planCopy = renderPlan; // exact frozen verified inventory plan
  const { styleKey, spriteKeys, glyphKeys, tileKeys } = planCopy;
  const allKeys = [styleKey, ...spriteKeys, ...glyphKeys, ...tileKeys];
  if (!validLocalResourceKey("style", styleKey) ||
      !spriteKeys.every(k => validLocalResourceKey("sprite", k)) ||
      !glyphKeys.every(k => validLocalResourceKey("glyph", k)) ||
      !tileKeys.every(k => validLocalResourceKey("tile", k))) {
    return failure("non-local-resource-reference");
  }
  if (allKeys.length > MAX_KEYS || new Set(allKeys).size !== allKeys.length ||
      planCopy.resourceCount !== allKeys.length ||
      !Number.isSafeInteger(planCopy.totalBytes) || planCopy.totalBytes <= 0 ||
      planCopy.totalBytes > OFFLINE_VECTOR_LIMITS.maxTotalBytes ||
      !validBounds(planCopy.bounds)) return failure("incomplete-render-plan");
  const method = Object.getOwnPropertyDescriptor(adapter, "renderLocal");
  if (!method || !Object.hasOwn(method, "value") || typeof method.value !== "function")
    throw new TypeError("renderer adapter with renderLocal required");
  const allowed = new Set(allKeys);
  const referenced = new Set();
  let closed = false, refused = false, calls = 0, timer;
  const resolveLocal = key => {
    if (closed || ++calls > MAX_CALLBACKS || !allowed.has(key)) {
      refused = true;
      throw new Error("non-local or excess reference refused");
    }
    referenced.add(key);
    return key;
  };
  try {
    await Promise.race([
      Promise.resolve().then(() => Reflect.apply(method.value, adapter, [planCopy, resolveLocal])),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error()), operationTimeoutMs); }),
    ]);
    if (refused) return failure("renderer-adapter-failed");
  } catch {
    return failure("renderer-adapter-failed");
  } finally {
    closed = true;
    clearTimeout(timer);
  }
  return Object.freeze({
    consumed: true,
    renderingVerified: false,
    networkRequests: null,
    referencedKeys: Object.freeze([...referenced]),
    reason: null,
    label: "保存資源だけを参照する描画計画（実表示未確認）。模式図・一覧も併用してください",
  });
}
