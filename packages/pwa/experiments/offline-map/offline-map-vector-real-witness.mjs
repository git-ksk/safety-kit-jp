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
 * Trust boundary: the verdict callback is operator-supplied input,
 * like the preflight review record; it is not authenticated evidence
 * and this module never asserts formal acceptance. A caller that
 * supplies a permissive callback can only save public provider
 * resources into its own browser storage; the formal acceptance
 * evidence is the runner's external observation ledger, not this
 * in-page result. Absent or failing verdicts fail closed: no
 * subsequent fetch starts and nothing is saved.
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

export function createRealWitnessTransport(options) {
  const { transport, cors, witness, timeoutMs = 5000 } = options ?? {};
  if (typeof transport !== "function" || typeof cors !== "function" ||
      typeof witness !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
    throw new TypeError("real witness transport requires transport/cors/witness");
  let seq = 0;
  let starts = 0;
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
      if (parsed.origin !== PROVIDER_ORIGIN || parsed.protocol !== "https:")
        throw new Error(fail("witness-url-rejected"));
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
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 1 ||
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
    return Object.freeze({ ok: true, reason: null });
  };

  return Object.freeze({
    transport: gatedTransport,
    cors: gatedCors,
    confirm,
    stats: () => Object.freeze({ starts, completed,
      failure, closed }),
  });
}
