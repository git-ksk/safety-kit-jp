/** Non-distributed browser observation ledger for offline-map acceptance.
 *
 * This module does not fetch, store, or publish anything. A trusted
 * runner (see packages/pwa/qa/offline-map-browser-runner.mjs) feeds it
 * observations captured outside the page realm (CDP Network extra-info
 * events): the actually-sent Referer and the raw
 * Access-Control-Allow-Origin response header. Browser Fetch alone
 * cannot prove the raw header, and caller-supplied page values are not
 * accepted here: every observation is bound to one run, plan, resource
 * generation, origin, and the exact expected URL set. Any mismatch,
 * duplicate, unknown request, or missing resource fails closed and
 * seals the ledger so later observations cannot repair the run.
 */
import { classifyBrowserCors } from "./offline-map-vector-real-policy.mjs";

function isNonEmptyString(v) { return typeof v === "string" && v.length > 0 && v.length <= 512; }

export function createBrowserObservationLedger(options) {
  const { runId, planKey, generation, origin, expectedUrls } = options ?? {};
  let valid = isNonEmptyString(runId) && isNonEmptyString(planKey) &&
    isNonEmptyString(generation) && Array.isArray(expectedUrls) &&
    expectedUrls.length > 0 && expectedUrls.length <= 5000 &&
    expectedUrls.every(u => isNonEmptyString(u));
  let originUrl = null;
  try {
    originUrl = new URL(origin);
    if (originUrl.protocol !== "https:" || originUrl.origin !== origin) valid = false;
  } catch { valid = false; }
  const expected = new Set(expectedUrls ?? []);
  if (expected.size !== (expectedUrls ?? []).length) valid = false;
  for (const u of expected) {
    try { if (new URL(u).protocol !== "https:") valid = false; }
    catch { valid = false; }
  }
  const requests = new Map(); // requestId -> url
  const seenUrls = new Set();
  const completed = new Set();
  let sealed = !valid;
  let failure = valid ? null : "invalid-ledger-options";
  const fail = reason => { if (!failure) failure = reason; sealed = true; return false; };

  return Object.freeze({
    observeRequest(input) {
      if (sealed) return false;
      const { requestId, url, referer } = input ?? {};
      if (!isNonEmptyString(requestId) || requests.has(requestId))
        return fail("duplicate-or-invalid-request");
      if (!expected.has(url) || seenUrls.has(url))
        return fail("unexpected-or-duplicate-url");
      // Origin-only Referer: exactly "<origin>/" as sent by browsers
      // for referrerPolicy "origin"; anything else leaks or mismatches.
      if (referer !== origin + "/") return fail("referer-mismatch");
      requests.set(requestId, url);
      seenUrls.add(url);
      return true;
    },
    observeResponse(input) {
      if (sealed) return false;
      const { requestId, status, rawAcao, responseType } = input ?? {};
      const url = requests.get(requestId);
      if (!url || completed.has(url)) return fail("unknown-or-duplicate-response");
      if (!Number.isInteger(status) || status < 200 || status > 299)
        return fail("unexpected-status");
      // Raw header must be observed as exactly "*"; null (filtered /
      // invisible) is not proof and fails closed.
      if (classifyBrowserCors(responseType ?? "cors", rawAcao ?? null) !== "wildcard-observed")
        return fail("raw-cors-unverified");
      completed.add(url);
      return true;
    },
    finalize() {
      if (!failure && completed.size !== expected.size)
        fail("missing-resources");
      return Object.freeze({
        ok: !failure,
        reason: failure,
        runId: isNonEmptyString(runId) ? runId : null,
        planKey: isNonEmptyString(planKey) ? planKey : null,
        generation: isNonEmptyString(generation) ? generation : null,
        origin: originUrl?.origin ?? null,
        expectedCount: expected.size,
        observedRequests: requests.size,
        observedResponses: completed.size,
        rawCorsWildcardResponses: failure ? 0 : completed.size,
        // Evidence deliberately omits raw URLs and location.
      });
    },
  });
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  for (const [k, v] of Object.entries(headers))
    if (k.toLowerCase() === name) return typeof v === "string" ? v : null;
  return null;
}

/** Feed one CDP Network event into the ledger. Returns true when the
 * event was consumed as a valid observation, false when it was
 * unrelated or rejected (ledger seals itself on rejection). */
export function applyCdpNetworkEvent(ledger, event) {
  const method = event?.method;
  const params = event?.params ?? {};
  if (method === "Network.requestWillBeSentExtraInfo") {
    // URL is not present here; the runner pairs it with
    // requestWillBeSent via requestId before calling observeRequest.
    return false;
  }
  if (method === "Network.responseReceivedExtraInfo") {
    return ledger.observeResponse({
      requestId: params.requestId,
      status: params.statusCode,
      rawAcao: headerValue(params.headers, "access-control-allow-origin"),
      responseType: "cors",
    });
  }
  return false;
}

export function cdpRequestObservation(requestEvent, extraInfoEvent) {
  const url = requestEvent?.params?.request?.url;
  const requestId = requestEvent?.params?.requestId;
  if (!requestId || extraInfoEvent?.params?.requestId !== requestId) return null;
  return {
    requestId,
    url,
    referer: headerValue(extraInfoEvent.params.headers, "referer"),
  };
}
