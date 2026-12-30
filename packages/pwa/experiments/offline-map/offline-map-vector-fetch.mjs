/**
 * Bounded real-fetch core for offline vector-map saving
 * (ROADMAP 2026-12-30, provider terms rechecked the same
 * day). Not shipped in the PWA build.
 *
 * Provider terms (OpenFreeMap TOS, last updated
 * 2026-12-19; Privacy Policy, last updated 2026-12-17):
 * user-started offline downloads are allowed up to 3,000
 * tiles and 50 MB with at most 4 parallel requests; web
 * apps identify themselves by the browser Referer, other
 * clients by a unique User-Agent. This module stays inside
 * the stricter adopted caps (800 tile fetch starts,
 * 50,000,000 received bytes, 4 concurrent) and sends
 * referrerPolicy "origin" so only the origin is disclosed.
 * Style, sprite, glyph, and tile resources were confirmed
 * on the single host tiles.openfreemap.org (delivered via
 * Cloudflare); any other host is refused before fetching.
 * Attribution to OpenFreeMap, OpenMapTiles, and
 * OpenStreetMap is carried in every result.
 *
 * Success ("fetched": true) means only this: the slice-28
 * confirmation gate passed for this exact plan, the
 * resource list covered the planned tiles exactly once
 * plus at least one style, sprite, and glyph resource on
 * the adopted host, and every resource was fetched once
 * (no retries) within the caps, yielding ledger entries
 * and byte blobs the existing bundle gates can verify.
 * Any failure, missing resource, or cap breach returns
 * fetched false with no entries or blobs, so a partial
 * download can never be saved as complete; the session
 * counters still report starts, observed concurrency, and
 * received bytes. CORS behaviour of the real host and
 * persistent storage remain unverified here, and
 * inventoryVerified / renderingVerified stay false.
 * Publication needs its own approval.
 */
import { rederiveOfflineMapPlan, readPlainRecord } from "./offline-map-plan.mjs";
import { describeOfflineVectorSaveConfirmation } from "./offline-map-vector-confirm.mjs";
import { OFFLINE_VECTOR_LIMITS } from "./offline-map-vector-ledger.mjs";

export const OFFLINE_VECTOR_FETCH_LIMITS = Object.freeze({
  maxTileFetchStarts: OFFLINE_VECTOR_LIMITS.maxTileFetchStarts,
  maxTotalBytes: OFFLINE_VECTOR_LIMITS.maxTotalBytes,
  maxConcurrency: OFFLINE_VECTOR_LIMITS.maxConcurrency,
  host: "tiles.openfreemap.org",
  styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  attribution:
    "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors",
});

const KINDS = new Set(["tile", "style", "sprite", "glyph"]);

function result(fields) {
  return Object.freeze({
    fetched: false, reason: null, entries: Object.freeze([]),
    blobs: Object.freeze([]),
    session: Object.freeze({
      tileFetchStarts: 0, maxConcurrency: 0, receivedBytes: 0,
    }),
    attribution: OFFLINE_VECTOR_FETCH_LIMITS.attribution,
    inventoryVerified: false, renderingVerified: false,
    ...fields,
  });
}

function validResourceUrl(resource) {
  let url;
  try {
    url = new URL(resource.url);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" ||
      url.hostname !== OFFLINE_VECTOR_FETCH_LIMITS.host ||
      url.username !== "" || url.password !== "" ||
      url.port !== "" || url.search !== "" || url.hash !== "") {
    return false;
  }
  if (resource.kind === "tile") {
    return url.pathname.endsWith(`/${resource.id}.pbf`);
  }
  return url.pathname.length > 1;
}

function snapshotResources(plan, resources) {
  if (!Array.isArray(resources)) return null;
  const count = Object.getOwnPropertyDescriptor(resources, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 1 ||
      count > OFFLINE_VECTOR_LIMITS.maxEntries ||
      Reflect.ownKeys(resources).length !== count + 1) return null;
  const planned = new Set(plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`));
  const seen = new Set();
  const kinds = { style: 0, sprite: 0, glyph: 0 };
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(resources, String(i));
    const resource = d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, ["kind", "id", "url"]) : null;
    if (!resource || !KINDS.has(resource.kind) ||
        typeof resource.id !== "string" ||
        resource.id.length < 1 || resource.id.length > 128 ||
        typeof resource.url !== "string" ||
        !validResourceUrl(resource)) return null;
    const key = `${resource.kind}:${resource.id}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (resource.kind === "tile") {
      if (!planned.has(resource.id)) return null;
    } else {
      kinds[resource.kind] += 1;
    }
    snapshot.push(Object.freeze({ ...resource }));
  }
  const tileCount = snapshot.filter(r => r.kind === "tile").length;
  if (tileCount !== plan.tileCount ||
      kinds.style < 1 || kinds.sprite < 1 || kinds.glyph < 1) {
    return null;
  }
  return snapshot;
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") return null;
  const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Fetch the confirmed plan's resources exactly once each.
 * `fetchImpl` is injected so tests never touch the network;
 * production callers pass the platform fetch. `maxTotalBytes`
 * may only tighten the adopted cap, never raise it.
 */
export async function fetchOfflineVectorResources(options) {
  const {
    plan, estimatedBytes, destination, confirmation,
    resources, fetchImpl, maxTotalBytes,
  } = options ?? {};
  const gate = describeOfflineVectorSaveConfirmation({
    plan, estimatedBytes, destination, confirmation,
  });
  if (!gate.saveCandidate) return result({ reason: gate.reason });
  const byteCap = maxTotalBytes === undefined
    ? OFFLINE_VECTOR_FETCH_LIMITS.maxTotalBytes : maxTotalBytes;
  if (!Number.isSafeInteger(byteCap) || byteCap < 1 ||
      byteCap > OFFLINE_VECTOR_FETCH_LIMITS.maxTotalBytes) {
    return result({ reason: "invalid-byte-cap" });
  }
  if (typeof fetchImpl !== "function") {
    return result({ reason: "invalid-fetch" });
  }
  const canonical = rederiveOfflineMapPlan(plan);
  const snapshot = snapshotResources(canonical, resources);
  if (!snapshot) return result({ reason: "invalid-resources" });

  const session = { tileFetchStarts: 0, maxConcurrency: 0, receivedBytes: 0 };
  const fetchedBytes = new Array(snapshot.length).fill(null);
  let next = 0;
  let inFlight = 0;
  let failure = null;

  async function worker() {
    while (!failure && next < snapshot.length) {
      const index = next;
      next += 1;
      const resource = snapshot[index];
      if (resource.kind === "tile") {
        if (session.tileFetchStarts >=
            OFFLINE_VECTOR_FETCH_LIMITS.maxTileFetchStarts) {
          failure = "fetch-start-cap-exceeded";
          return;
        }
        session.tileFetchStarts += 1;
      }
      inFlight += 1;
      session.maxConcurrency = Math.max(session.maxConcurrency, inFlight);
      try {
        const response = await fetchImpl(resource.url, {
          method: "GET",
          credentials: "omit",
          referrerPolicy: "origin",
          redirect: "error",
          cache: "no-store",
        });
        if (!response || response.ok !== true ||
            response.status !== 200 ||
            typeof response.arrayBuffer !== "function" ||
            (typeof response.url === "string" && response.url !== "" &&
             !validResourceUrl({ ...resource, url: response.url }))) {
          failure ??= "fetch-failed";
        } else {
          const buffer = await response.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          session.receivedBytes += bytes.byteLength;
          if (bytes.byteLength < 1) {
            failure ??= "empty-resource";
          } else if (session.receivedBytes > byteCap) {
            failure ??= "byte-cap-exceeded";
          } else {
            fetchedBytes[index] = new Uint8Array(bytes);
          }
        }
      } catch {
        failure ??= "fetch-failed";
      } finally {
        inFlight -= 1;
      }
    }
  }

  const workers = Math.min(
    OFFLINE_VECTOR_FETCH_LIMITS.maxConcurrency, snapshot.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const frozenSession = Object.freeze({ ...session });
  if (failure || fetchedBytes.some(bytes => bytes === null)) {
    return result({
      reason: failure ?? "fetch-failed", session: frozenSession,
    });
  }
  const entries = [];
  const blobs = [];
  for (let i = 0; i < snapshot.length; i += 1) {
    const sha256 = await sha256Hex(fetchedBytes[i]);
    if (sha256 === null) {
      return result({ reason: "digest-unavailable", session: frozenSession });
    }
    entries.push(Object.freeze({
      kind: snapshot[i].kind, id: snapshot[i].id,
      byteCount: fetchedBytes[i].byteLength, sha256,
    }));
    blobs.push(Object.freeze({
      kind: snapshot[i].kind, id: snapshot[i].id,
      bytes: fetchedBytes[i],
    }));
  }
  return result({
    fetched: true,
    entries: Object.freeze(entries),
    blobs: Object.freeze(blobs),
    session: frozenSession,
  });
}
