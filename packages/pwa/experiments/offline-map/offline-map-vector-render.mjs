/**
 * Synthetic renderer-adapter gate for the offline vector
 * render plan (ROADMAP 2026-12-28, OpenFreeMap design,
 * slice 27). Not shipped in the PWA build; no fetch, URL
 * generation, real rendering, or real storage here.
 *
 * Success ("consumed": true) means only this: the plan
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
 * This does not prove a real renderer decodes or draws
 * anything offline, so renderingVerified remains false.
 * Real rendering acceptance and publication each need
 * their own approval.
 */

const LOCAL_KEY = /^(?!\/)(?!.*:\/\/)(?!.*\\)[^\u0000-\u001f\u007f]+$/;
const MAX_KEYS = 10000;

const isLocalKey = key =>
  typeof key === "string" && key.length > 0 && key.length <= 512 &&
  LOCAL_KEY.test(key);

const keyGroup = value => {
  if (!Array.isArray(value) || value.length === 0 ||
      value.length > MAX_KEYS) return null;
  const keys = [];
  for (const key of value) {
    if (!isLocalKey(key)) return null;
    keys.push(key);
  }
  return keys;
};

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
  networkRequests: 0,
  referencedKeys: Object.freeze([]),
  reason,
  label: "オフライン地図は未確認です。模式図・一覧も併用してください",
});

export async function consumeOfflineVectorRenderPlan(options) {
  const { renderPlan, adapter } = options ?? {};
  if (!adapter || typeof adapter !== "object" ||
      typeof adapter.renderLocal !== "function") {
    throw new TypeError("renderer adapter with renderLocal required");
  }
  if (!renderPlan || typeof renderPlan !== "object" ||
      renderPlan.networkRequired !== false) {
    return failure("network-required-plan");
  }
  const styleKey = isLocalKey(renderPlan.styleKey)
    ? renderPlan.styleKey : null;
  const spriteKeys = keyGroup(renderPlan.spriteKeys);
  const glyphKeys = keyGroup(renderPlan.glyphKeys);
  const tileKeys = keyGroup(renderPlan.tileKeys);
  if (styleKey === null || spriteKeys === null ||
      glyphKeys === null || tileKeys === null) {
    return failure("non-local-resource-reference");
  }
  const allKeys = [styleKey, ...spriteKeys, ...glyphKeys, ...tileKeys];
  if (new Set(allKeys).size !== allKeys.length ||
      renderPlan.resourceCount !== allKeys.length ||
      !Number.isSafeInteger(renderPlan.totalBytes) ||
      renderPlan.totalBytes <= 0 ||
      !validBounds(renderPlan.bounds) ||
      !Number.isInteger(renderPlan.minZoom) ||
      !Number.isInteger(renderPlan.maxZoom) ||
      renderPlan.minZoom < 0 || renderPlan.maxZoom > 22 ||
      renderPlan.minZoom > renderPlan.maxZoom ||
      typeof renderPlan.attribution !== "string" ||
      renderPlan.attribution.length === 0) {
    return failure("incomplete-render-plan");
  }
  const planCopy = Object.freeze({
    networkRequired: false,
    attribution: renderPlan.attribution,
    bounds: Object.freeze({ ...renderPlan.bounds }),
    minZoom: renderPlan.minZoom,
    maxZoom: renderPlan.maxZoom,
    styleKey,
    spriteKeys: Object.freeze(spriteKeys),
    glyphKeys: Object.freeze(glyphKeys),
    tileKeys: Object.freeze(tileKeys),
    resourceCount: allKeys.length,
    totalBytes: renderPlan.totalBytes,
  });
  const allowed = new Set(allKeys);
  const referenced = [];
  const resolveLocal = key => {
    if (!allowed.has(key)) {
      throw new Error(`non-local reference refused: ${String(key)}`);
    }
    referenced.push(key);
    return key;
  };
  try {
    await adapter.renderLocal(planCopy, resolveLocal);
  } catch {
    return failure("renderer-adapter-failed");
  }
  return Object.freeze({
    consumed: true,
    renderingVerified: false,
    networkRequests: 0,
    referencedKeys: Object.freeze([...new Set(referenced)]),
    reason: null,
    label: "保存資源だけを参照する描画計画（実表示未確認）。模式図・一覧も併用してください",
  });
}
