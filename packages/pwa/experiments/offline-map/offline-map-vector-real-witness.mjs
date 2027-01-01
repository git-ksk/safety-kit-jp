/** External witness gate for the real acceptance route (Issue #440).
 * Not shipped. Browsers do not expose the raw
 * Access-Control-Allow-Origin response header to page JS, so the
 * in-page CORS classification alone can never prove the raw wildcard.
 * The trusted, non-distributed runner observes each request/response
 * outside the page realm (CDP Network extra-info: actually-sent
 * Referer and raw ACAO) and answers verdicts through the callback
 * supplied here. This module serializes fetch starts through the
 * header verdict (body streaming may then overlap up to the
 * acquisition worker cap of 4), gates every
 * fetch start and every response on that external verdict before the
 * response reaches the acquisition code, and requires a final
 * confirm verdict (observation close over the exact response count)
 * before anything is saved.
 *
 * Trust boundary (F2): a bare caller callback grants nothing. The
 * runner first creates a branded witness session bound to one run,
 * plan, generation, and exact expected response set (URL + count);
 * only that session, bound once by the acceptance gate to the same
 * plan/generation/response set, can gate fetches, upgrade a CORS
 * classification, or confirm the completed observation that save
 * authority binds to. The verdict channel inside the session is the
 * runner's external observation (CDP binding), not a general API
 * callback. This is an API-misuse boundary, not isolation against
 * code controlling the browser realm, and it never asserts formal
 * acceptance. Absent or failing verdicts fail closed: no subsequent
 * fetch starts and nothing is saved.
 */
import { OFM_FIXTURE } from "./offline-map-vector-provider.mjs";

const PROVIDER_ORIGIN = `https://${OFM_FIXTURE.host}`;

function verdictOk(verdict) {
  try {
    return Boolean(verdict) && typeof verdict === "object" &&
      verdict.ok === true &&
      (verdict.reason === undefined || verdict.reason === null ||
        (typeof verdict.reason === "string" && verdict.reason.length <= 128));
  } catch { return false; }
}
function verdictReason(verdict, fallback) {
  try {
    const reason = verdict?.reason;
    return typeof reason === "string" && reason.length > 0 &&
      reason.length <= 128 ? reason : fallback;
  } catch { return fallback; }
}

const sessions = new WeakMap(); // session -> bound state (single bind)

function validBinding(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}
function normalizeExpected(expectedUrls, expectedCounts) {
  if (!Array.isArray(expectedUrls) || expectedUrls.length === 0 ||
      expectedUrls.length > 5000) return null;
  const expected = new Set(expectedUrls);
  if (expected.size !== expectedUrls.length ||
      ![...expected].every(u => validBinding(u))) return null;
  const counts = new Map();
  for (const u of expected) {
    const n = expectedCounts?.[u] ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > 10) return null;
    counts.set(u, n);
  }
  if (expectedCounts &&
      Object.keys(expectedCounts).some(u => !expected.has(u))) return null;
  return { expected, counts,
    total: [...counts.values()].reduce((a, b) => a + b, 0) };
}

/** Create the runner-owned witness session for one run/plan/
 * generation/response set. The returned object is opaque and
 * branded; a plain object or bare callback is never accepted. */
export function createRealWitnessSession(options) {
  const { runId, planKey, generation, expectedUrls, expectedCounts,
    verdictChannel, timeoutMs = 5000 } = options ?? {};
  const norm = normalizeExpected(expectedUrls, expectedCounts);
  if (!validBinding(runId) || !validBinding(planKey) ||
      !validBinding(generation) || !norm ||
      typeof verdictChannel !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
    throw new TypeError("real witness session requires run/plan/generation/response set");
  const session = Object.freeze({ runId, planKey, generation,
    expectedCount: norm.total });
  sessions.set(session, { runId, planKey, generation, ...norm,
    witness: verdictChannel, timeoutMs, bound: false });
  return session;
}

/** Bind a session once to the acceptance gate's transport. Returns
 * null (no authority) for a bare callback, a forged/plain object,
 * a plan/generation/response-set mismatch, or a replayed session. */
export function bindRealWitnessSession(session, options) {
  const state = (session && typeof session === "object")
    ? sessions.get(session) : null;
  const { transport, cors, planKey, generation, expectedUrls,
    expectedCounts } = options ?? {};
  const norm = normalizeExpected(expectedUrls, expectedCounts);
  if (!state || state.bound || typeof transport !== "function" ||
      typeof cors !== "function" || !norm ||
      state.planKey !== planKey || state.generation !== generation ||
      norm.total !== state.total ||
      [...norm.expected].some(u => !state.expected.has(u) ||
        norm.counts.get(u) !== state.counts.get(u)))
    return null;
  state.bound = true;
  const witness = state.witness;
  const timeoutMs = state.timeoutMs;
  let seq = 0;
  let starts = 0;
  const startedByUrl = new Map();
  let completed = 0;
  let failure = null;
  let closed = false;
  let queue = Promise.resolve();
  const witnessed = new WeakMap(); // response -> {url,status,consumed}

  const ask = async (event, signal) => {
    let timer;
    let onAbort;
    try {
      const verdict = await Promise.race([
        Promise.resolve().then(() => witness(Object.freeze({ ...event }))),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("witness-timeout")), timeoutMs);
        }),
        ...(signal ? [new Promise((_, reject) => {
          if (signal.aborted) reject(new Error("witness-aborted"));
          else {
            onAbort = () => reject(new Error("witness-aborted"));
            signal.addEventListener("abort", onAbort, { once: true });
          }
        })] : []),
      ]);
      return verdict;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  };
  const fail = reason => { if (!failure) failure = reason; return failure; };

  const gatedTransport = (url, init) => {
    const task = queue.then(async () => {
      if (closed) throw new Error(fail("witness-closed"));
      if (failure) throw new Error(failure);
      let parsed;
      try { parsed = new URL(url); } catch { throw new Error(fail("witness-url-rejected")); }
      if (parsed.origin !== PROVIDER_ORIGIN || parsed.protocol !== "https:" ||
          !state.expected.has(url))
        throw new Error(fail("witness-url-rejected"));
      if ((startedByUrl.get(url) ?? 0) >= state.counts.get(url))
        throw new Error(fail("witness-duplicate-url"));
      const mySeq = ++seq;
      const signal = init?.signal ?? null;
      if (signal?.aborted) throw new Error(fail("witness-aborted"));
      let startVerdict;
      try { startVerdict = await ask({ phase: "start", seq: mySeq, url }, signal); }
      catch (error) { throw new Error(fail(error?.message ?? "witness-unavailable")); }
      if (!verdictOk(startVerdict))
        throw new Error(fail(verdictReason(startVerdict, "witness-start-rejected")));
      if (failure || closed) throw new Error(failure ?? fail("witness-closed"));
      starts += 1;
      startedByUrl.set(url, (startedByUrl.get(url) ?? 0) + 1);
      let response;
      try {
        response = await transport(url, init);
      } catch (error) {
        // Inform the external observer so its ledger stops too; the
        // original transport error is what the caller sees.
        await ask({ phase: "response", seq: mySeq, url, readable: false,
          status: null, responseType: null,
          errorName: typeof error?.name === "string" &&
            error.name.length <= 64 ? error.name : "Error" }, null)
          .catch(() => {});
        fail("transport-failed");
        throw error;
      }
      let status = null;
      let responseType = null;
      try { status = response?.status ?? null; responseType = response?.type ?? null; }
      catch { /* classified as rejected below */ }
      let verdict;
      try {
        verdict = await ask({ phase: "response", seq: mySeq, url,
          readable: true, status, responseType }, signal);
      } catch (error) {
        try { await response?.body?.cancel?.(); } catch { /* already failing */ }
        throw new Error(fail(error?.message ?? "witness-unavailable"));
      }
      if (!verdictOk(verdict)) {
        try { await response?.body?.cancel?.(); } catch { /* already failing */ }
        throw new Error(fail(verdictReason(verdict, "raw-cors-witness-rejected")));
      }
      // Bind the mark to this exact response/URL/status; a visible
      // non-wildcard raw header contradicts the external verdict.
      let responseUrl = null;
      try { responseUrl = response?.url ?? null; } catch { /* rejected below */ }
      if (responseUrl !== url || cors(response) === "rejected") {
        try { await response?.body?.cancel?.(); } catch { /* already failing */ }
        throw new Error(fail("witness-response-mismatch"));
      }
      if (response && typeof response === "object")
        witnessed.set(response, { url, status, consumed: false });
      completed += 1;
      return response;
    });
    queue = task.catch(() => {});
    return task;
  };

  const gatedCors = response => {
    const base = cors(response);
    if (base === "rejected") return base;
    try {
      const mark = response && typeof response === "object"
        ? witnessed.get(response) : null;
      if (mark && !mark.consumed && response.url === mark.url &&
          response.status === mark.status) {
        mark.consumed = true; // single-use
        return "wildcard-observed";
      }
    } catch { return "rejected"; }
    return base;
  };

  const confirm = async expectedCount => {
    if (closed) return Object.freeze({ ok: false, reason: "witness-closed" });
    if (failure) return Object.freeze({ ok: false, reason: failure });
    if (!Number.isSafeInteger(expectedCount) ||
        expectedCount !== state.total ||
        starts !== expectedCount || completed !== expectedCount)
      return Object.freeze({ ok: false, reason: "witness-count-mismatch" });
    let verdict;
    try {
      verdict = await ask({ phase: "confirm", expectedCount,
        observedResponses: completed }, null);
    } catch (error) {
      return Object.freeze({ ok: false,
        reason: fail(error?.message ?? "witness-unavailable") });
    }
    if (!verdictOk(verdict))
      return Object.freeze({ ok: false,
        reason: fail(verdictReason(verdict, "witness-confirm-rejected")) });
    closed = true;
    // Save authority binds to this completed observation of the
    // same run/plan/generation/response set, nothing else.
    return Object.freeze({ ok: true, reason: null,
      runId: state.runId, planKey: state.planKey,
      generation: state.generation, expectedCount: state.total,
      observedResponses: completed });
  };

  return Object.freeze({
    transport: gatedTransport,
    cors: gatedCors,
    confirm,
    stats: () => Object.freeze({ starts, completed,
      failure, closed }),
  });
}
