/** Non-distributed browser acceptance preflight. Operator review is input,
 * not independently authenticated evidence. The trusted runner must supply
 * truthful review and a genuine HTTPS browser realm; this is not a sandbox
 * against arbitrary JS already executing within that realm. */
import { readPlainRecord } from "./offline-map-plan.mjs";
import { OFM_FIXTURE, SPRITE_SUFFIXES, providerResourceUrl }
  from "./offline-map-vector-provider.mjs";
import { DEVICE_FONT_PROFILE_ID } from "./offline-map-vector-device-font-profile.mjs";

export function expectedRealUrls(plan) {
  const urls = [OFM_FIXTURE.styleUrl, OFM_FIXTURE.sourceUrl,
    ...SPRITE_SUFFIXES.map(s => providerResourceUrl("sprite", "ofm" + s)),
    ...plan.tiles.map(t => providerResourceUrl("tile", `${t.z}/${t.x}/${t.y}`))];
  return urls.some(u => !u) ? null : Object.freeze(urls.sort());
}

export function validateRealPreflight(input, plan, summary, origin, now) {
  try {
    const p = readPlainRecord(input, ["provider", "profileId", "planKey",
      "origin", "reviewedAt", "termsUrl", "termsConfirmed", "licensesConfirmed",
      "corsWildcardConfirmed", "webRefererConfirmed", "urls"]);
    const urls = expectedRealUrls(plan);
    if (!p || !urls || p.provider !== summary.destination ||
        p.profileId !== DEVICE_FONT_PROFILE_ID || p.planKey !== summary.planKey ||
        p.origin !== origin || new URL(origin).protocol !== "https:" ||
        new URL(origin).origin !== origin ||
        origin === new URL(OFM_FIXTURE.styleUrl).origin ||
        p.termsUrl !== "https://openfreemap.org/tos/" ||
        p.termsConfirmed !== true || p.licensesConfirmed !== true ||
        p.corsWildcardConfirmed !== true || p.webRefererConfirmed !== true ||
        typeof p.reviewedAt !== "string" || !Number.isFinite(now)) return false;
    const time = Date.parse(p.reviewedAt);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== p.reviewedAt ||
        time > now || now - time > 86_400_000) return false;
    if (!Array.isArray(p.urls) || p.urls.length !== urls.length ||
        Reflect.ownKeys(p.urls).length !== urls.length + 1) return false;
    const submitted = [];
    for (let i=0; i<urls.length; i++) {
      const d = Object.getOwnPropertyDescriptor(p.urls, String(i));
      if (!d?.enumerable || !Object.hasOwn(d, "value") ||
          typeof d.value !== "string") return false;
      submitted.push(d.value);
    }
    return submitted.sort().every((u,i) => u === urls[i]);
  } catch { return false; }
}

// Browser Fetch filters non-exposed ACAO even for successful CORS.
// null is not raw wildcard proof; visible non-wildcard and opaque
// responses fail closed. No custom User-Agent or referrer URL.
export function classifyBrowserCors(type, rawHeader) {
  if (type !== "cors" || (rawHeader !== null && rawHeader !== "*")) return "rejected";
  return rawHeader === "*" ? "wildcard-observed" : "cors-only";
}

export function captureBrowserTransport(indexedDB) {
  try {
    const w = globalThis;
    if (w.process?.versions?.node) return null;
    const nativeFactory = w.indexedDB, transport = w.fetch;
    if (w.window !== w || w.document?.defaultView !== w ||
        w.isSecureContext !== true || w.location?.protocol !== "https:" ||
        w.location.origin !== w.origin || typeof transport !== "function" ||
        !nativeFactory || indexedDB !== nativeFactory) return null;
    // Native IDBFactory method brand check, no storage or network I/O.
    if (Reflect.apply(w.IDBFactory.prototype.cmp, indexedDB, [0,0]) !== 0) return null;
    const type = Object.getOwnPropertyDescriptor(w.Response.prototype, "type").get;
    const headers = Object.getOwnPropertyDescriptor(w.Response.prototype, "headers").get;
    const get = w.Headers.prototype.get;
    return Object.freeze({ origin: w.location.origin, factory: indexedDB,
      transport: transport.bind(w), cors(response) {
        try {
          return classifyBrowserCors(Reflect.apply(type, response, []),
            Reflect.apply(get, Reflect.apply(headers, response, []), ["access-control-allow-origin"]));
        } catch { return "rejected"; }
      } });
  } catch { return null; }
}
