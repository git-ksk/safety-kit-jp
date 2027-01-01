/**
 * Offline-connection gate for the device-font profile
 * (ROADMAP 2026-12-31, device-font-6.23.1-v1). Not shipped in
 * the PWA build; no fetch, URL generation, real rendering, or
 * real storage here.
 *
 * Success ("consumed": true) means only this: one read-back of
 * the injected store verified the stored device-font bundle
 * (profile, ledger, every SHA-256, sprite, zero glyphs), and
 * the injected synthetic adapter then finished while resolving
 * resources only through resolveLocal, which serves private
 * copies of that same verified snapshot under local keys
 * (style:/sprite:/tile:), except that the style is a freshly
 * localized glyph-free candidate derived from those exact
 * verified source bytes. Raw provider style stays digest
 * evidence only. The resolver refuses anything else — a glyph
 * key, a URL, or any key outside the snapshot — even if the
 * adapter catches the refusal. The adapter must resolve the
 * style; resolving nothing is not an offline connection. A
 * bundle that fails read-back never reaches the adapter.
 * This is not a sandbox for arbitrary adapters and performs
 * no network observation, so networkRequests is null and
 * renderingVerified remains false: it does not prove a real
 * renderer decodes or draws anything offline. Real rendering
 * acceptance and publication each need their own approval.
 */
import {
  verifyOfflineVectorDeviceFontStoredBundle,
  takeOfflineVectorDeviceFontVerifiedSnapshot,
} from "./offline-map-vector-device-font-readback.mjs";
import {
  DEVICE_FONT_PROFILE_ID, prepareOfflineVectorDeviceFontProfile,
} from "./offline-map-vector-device-font-profile.mjs";
import { rederiveOfflineMapPlan } from "./offline-map-plan.mjs";

function samePlan(left, right) {
  if (!left || !right ||
      left.radiusMeters !== right.radiusMeters ||
      left.minZoom !== right.minZoom ||
      left.maxZoom !== right.maxZoom ||
      left.tileCount !== right.tileCount ||
      left.center?.lat !== right.center?.lat ||
      left.center?.lon !== right.center?.lon) return false;
  for (const key of ["north", "south", "east", "west"]) {
    if (left.bounds?.[key] !== right.bounds?.[key]) return false;
  }
  const leftZooms = Object.keys(left.perZoom ?? {});
  const rightZooms = Object.keys(right.perZoom ?? {});
  if (leftZooms.length !== rightZooms.length) return false;
  for (const key of leftZooms) {
    if (left.perZoom[key] !== right.perZoom?.[key]) return false;
  }
  if (!Array.isArray(left.tiles) || !Array.isArray(right.tiles) ||
      left.tiles.length !== right.tiles.length) return false;
  for (let i = 0; i < left.tiles.length; i += 1) {
    const a = left.tiles[i], b = right.tiles[i];
    if (!a || !b || a.z !== b.z || a.x !== b.x || a.y !== b.y) return false;
  }
  return true;
}

const LABEL =
  "保存資源だけを参照する描画接続（実表示未確認）。模式図・一覧も併用してください";

function failure(reason, readbackVerified = false) {
  return Object.freeze({
    consumed: false,
    readbackVerified,
    renderingVerified: false,
    networkRequests: null,
    profileId: DEVICE_FONT_PROFILE_ID,
    referencedKeys: Object.freeze([]),
    resourceCount: null,
    totalBytes: null,
    reason,
    label: LABEL,
  });
}

export async function consumeOfflineVectorDeviceFontStoredBundle(options) {
  const {
    plan, resources, entries, session, nowMs, store, adapter,
    operationTimeoutMs, renderTimeoutMs = 5000,
    expectedPlan: expectedPlanValue, expectedSavedAt,
    scope, storageScope,
  } = options ?? {};
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("renderer adapter with renderLocal required");
  }
  const method = Object.getOwnPropertyDescriptor(adapter, "renderLocal");
  if (!method || !Object.hasOwn(method, "value") ||
      typeof method.value !== "function") {
    throw new TypeError("renderer adapter with renderLocal required");
  }
  if (!Number.isSafeInteger(renderTimeoutMs) || renderTimeoutMs < 1 ||
      renderTimeoutMs > 30_000) return failure("invalid-render-timeout");
  // A storage-only bundle is never renderable (Issue #440
  // F5): naming the scope here is refused before any read,
  // and the strict read-back below also rejects the
  // storage-only meta shape, so the adapter is never called.
  if (scope !== undefined || storageScope !== undefined)
    return failure("storage-only-not-renderable");
  // Capture the expected canonical plan before the read await so
  // caller mutation cannot move what the renderer would be allowed to use.
  let expectedPlan = null;
  if (expectedPlanValue !== undefined) {
    try { expectedPlan = rederiveOfflineMapPlan(expectedPlanValue); }
    catch { return failure("invalid-expected-plan"); }
  }

  const readback = await verifyOfflineVectorDeviceFontStoredBundle({
    plan, resources, entries, session, nowMs, store, operationTimeoutMs,
  });
  if (!readback.readbackVerified) {
    return failure(readback.reason ?? "readback-not-verified");
  }
  const verified = takeOfflineVectorDeviceFontVerifiedSnapshot(readback);
  if (!verified) return failure("verified-snapshot-unavailable");
  if (expectedSavedAt !== undefined && verified.savedAt !== expectedSavedAt) {
    return failure("saved-at-mismatch");
  }
  if (expectedPlan !== null && !samePlan(verified.plan, expectedPlan)) {
    return failure("plan-mismatch");
  }

  const byKey = new Map();
  const groups = { style: [], sprite: [], tile: [] };
  for (const blob of verified.blobs) {
    if (!Object.hasOwn(groups, blob.kind)) {
      return failure("unexpected-resource-kind", true);
    }
    const key = `${blob.kind}:${blob.id}`;
    if (byKey.has(key)) return failure("duplicate-resource-key", true);
    byKey.set(key, blob.bytes);
    groups[blob.kind].push(key);
  }
  if (groups.style.length !== 1 || groups.sprite.length !== 4 ||
      groups.tile.length !== verified.plan.tileCount) {
    return failure("incomplete-render-resources", true);
  }
  // Read-back has verified the digest of the exact private source
  // bytes. Prepare from those bytes, not from an independent input,
  // and expose only the derived renderer candidate under styleKey.
  // Stored resourceCount/totalBytes remain raw-bundle evidence.
  const styleKey = groups.style[0];
  const prepared = prepareOfflineVectorDeviceFontProfile(byKey.get(styleKey));
  const style = prepared.localizedStyle;
  const source = style?.sources?.openmaptiles;
  if (!prepared.prepared || prepared.profileId !== DEVICE_FONT_PROFILE_ID ||
      !style || Object.hasOwn(style, "glyphs") ||
      Object.hasOwn(style, "font-faces") ||
      style.sprite !== "sprite:ofm" || !source ||
      Object.hasOwn(source, "url") || source.type !== "vector" ||
      source.minzoom !== 0 || source.maxzoom !== 14 ||
      source.tiles?.length !== 1 || source.tiles[0] !== "{z}/{x}/{y}" ||
      prepared.renderOptions?.localIdeographFontFamily !== false) {
    return failure("invalid-localized-style", true);
  }
  byKey.set(styleKey, new TextEncoder().encode(JSON.stringify(style)));

  const renderPlan = Object.freeze({
    profileId: DEVICE_FONT_PROFILE_ID,
    networkRequired: false,
    attribution:
      "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors",
    bounds: verified.plan.bounds,
    minZoom: verified.plan.minZoom,
    maxZoom: verified.plan.maxZoom,
    styleKey,
    renderOptions: prepared.renderOptions,
    spriteKeys: Object.freeze(groups.sprite),
    glyphKeys: Object.freeze([]),
    tileKeys: Object.freeze(groups.tile),
    resourceCount: verified.blobs.length,
    totalBytes: verified.totalBytes,
    savedAt: verified.savedAt,
  });

  const referenced = new Set();
  const maxCalls = verified.blobs.length * 4;
  let closed = false, refused = false, calls = 0, timer;
  const resolveLocal = key => {
    if (closed || ++calls > maxCalls || !byKey.has(key)) {
      refused = true;
      throw new Error("non-local or excess reference refused");
    }
    referenced.add(key);
    // A fresh copy per resolve: adapter-side mutation cannot
    // alter the verified snapshot or a later resolve.
    return byKey.get(key).slice();
  };
  try {
    await Promise.race([
      Promise.resolve().then(
        () => Reflect.apply(method.value, adapter, [renderPlan, resolveLocal])),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error()), renderTimeoutMs);
      }),
    ]);
  } catch {
    return failure("renderer-adapter-failed", true);
  } finally {
    closed = true;
    clearTimeout(timer);
  }
  if (refused) return failure("renderer-adapter-failed", true);
  if (!referenced.has(renderPlan.styleKey)) {
    return failure("renderer-did-not-resolve-style", true);
  }
  return Object.freeze({
    consumed: true,
    readbackVerified: true,
    renderingVerified: false,
    networkRequests: null,
    profileId: DEVICE_FONT_PROFILE_ID,
    referencedKeys: Object.freeze([...referenced]),
    resourceCount: verified.blobs.length,
    totalBytes: verified.totalBytes,
    reason: null,
    label: LABEL,
  });
}
