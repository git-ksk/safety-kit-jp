/**
 * Shared types for safety-kit-jp.
 *
 * Design rule (fail-closed): every fetch returns a discriminated Result.
 * On failure we return { ok: false, error } and never fabricate data.
 * On success we always carry source attribution + timestamps so callers
 * can show how fresh the data is.
 *
 * Attribution/disclaimer rule (unified across CLI, MCP and library
 * output paths): every Result carries `disclaimer` (GENERAL_DISCLAIMER),
 * and every Result that involved a data source carries `source` — on
 * success with the retrieval/publication timestamps, and on failure
 * with the source that was attempted and `retrievedAt` set to the
 * attempt time, so an error can never be mistaken for fresh data or
 * an all-clear. Pure usage errors (invalid input rejected before any
 * data was fetched/read) carry the disclaimer but no source.
 */

import { types as nodeTypes } from "node:util";

/**
 * General disclaimer attached to every Result and printed by every
 * CLI/MCP output path that presents disaster data (success, empty
 * result, or error). Domain-specific disclaimers (hazard coloring,
 * seismic probability, localized warnings) come in addition to this.
 */
export const GENERAL_DISCLAIMER =
  "本ツールは公式の緊急速報（緊急地震速報・Jアラート等）の代替ではありません。" +
  "緊急時は自治体・気象庁・報道機関の公式情報を確認してください。" +
  "避難所データは最新でない場合や未掲載の場合があります。" +
  "最新の指定状況は各市町村にご確認ください。出典（編集・加工した旨の明記を含む）と取得・発表時刻を併記してください。source.name だけでは加工明記が落ちる場合があるため、disclaimer や出典表記例の加工明記も併せて表示してください。";

export interface SourceInfo {
  /** Human-readable source name, e.g. "気象庁" */
  name: string;
  /** URL the data came from */
  url: string;
  /**
   * ISO 8601 timestamp of when we retrieved the data. On an error
   * Result this is the time the retrieval was attempted (the data
   * itself was NOT obtained); presenters must label it as such
   * (e.g. 取得試行時刻), never as a successful retrieval.
   */
  retrievedAt: string;
  /** ISO 8601 timestamp of when the source published the data, if known */
  publishedAt?: string;
}

export interface FetchError {
  kind: "network" | "http" | "parse" | "not-found" | "invalid-input" | "io";
  message: string;
  /**
   * Machine-readable sub-reason when `kind` alone conflates cases that
   * callers must handle differently (e.g. warnings "unknown-area" is a
   * configuration error, while "bulletin-missing" is an upstream
   * anomaly). Absent when kind is unambiguous.
   */
  code?: string;
}

export type Result<T> =
  | { ok: true; data: T; source: SourceInfo; disclaimer: string }
  | {
      ok: false;
      error: FetchError;
      /** Source that was attempted, when a data source was involved. */
      source?: SourceInfo;
      disclaimer: string;
    };

export function ok<T>(data: T, source: SourceInfo): Result<T> {
  return { ok: true, data, source, disclaimer: GENERAL_DISCLAIMER };
}

export function err<T>(
  kind: FetchError["kind"],
  message: string,
  source?: SourceInfo,
  code?: string,
): Result<T> {
  return {
    ok: false,
    error: { kind, message, ...(code ? { code } : {}) },
    ...(source ? { source } : {}),
    disclaimer: GENERAL_DISCLAIMER,
  };
}

/**
 * Attach source attribution to an error Result that does not carry a
 * usable one yet (e.g. a fetchText failure, which knows the URL but
 * not the human-readable source name). The attempt timestamp already
 * on the error is preserved; `name`/`url` come from the caller, who
 * knows the attribution and the query-free base URL (user input such
 * as an address or coordinate must not be echoed in a source URL).
 * Success results and errors that already carry a named source are
 * returned unchanged.
 */
export function withErrorSource<T>(
  res: Result<T>,
  name: string,
  url: string,
): Result<T> {
  if (res.ok || res.source?.name) return res;
  return {
    ...res,
    source: {
      name,
      url,
      retrievedAt: res.source?.retrievedAt || new Date().toISOString(),
      ...(res.source?.publishedAt
        ? { publishedAt: res.source.publishedAt }
        : {}),
    },
  };
}

/**
 * Disaster categories used by 指定緊急避難場所 (designated emergency
 * evacuation sites). Mapping to the source CSV columns of the GSI
 * (国土地理院) dataset:
 *   flood        -> 洪水
 *   landslide    -> 崖崩れ、土石流及び地滑り
 *   storm-surge  -> 高潮
 *   earthquake   -> 地震
 *   tsunami      -> 津波
 *   fire         -> 大規模な火事
 *   inland-flood -> 内水氾濫
 *   volcano      -> 火山現象
 */
export const DISASTER_TYPES = [
  "flood",
  "landslide",
  "storm-surge",
  "earthquake",
  "tsunami",
  "fire",
  "inland-flood",
  "volcano",
] as const;

export type DisasterType = (typeof DISASTER_TYPES)[number];

/** Bit positions in the bundled shelter dataset mask, same order as DISASTER_TYPES. */
export const DISASTER_TYPE_BIT: Record<DisasterType, number> = {
  flood: 1 << 0,
  landslide: 1 << 1,
  "storm-surge": 1 << 2,
  earthquake: 1 << 3,
  tsunami: 1 << 4,
  fire: 1 << 5,
  "inland-flood": 1 << 6,
  volcano: 1 << 7,
};

export function disasterTypesFromMask(mask: number): DisasterType[] {
  return DISASTER_TYPES.filter((t) => (mask & DISASTER_TYPE_BIT[t]) !== 0);
}

export type ShelterKind = "emergency" | "shelter";

/**
 * One designation-condition field from the official GSI shelter CSVs
 * （備考 / 受入対象者 / その他市町村長が必要と認める事項）.
 *
 * The four states must never be collapsed into each other:
 * - "stated": the source row carries this verbatim text (e.g. a floor
 *   restriction such as 「津波時3階以上」 or an accepted-persons limit
 *   for a designated welfare shelter). Presenters show it as plain
 *   text, uninterpreted: never auto-infer or widen a condition.
 * - "not-stated": the field exists for this designation kind but the
 *   source row left it blank （記載なし）. Blank does NOT mean "no
 *   condition", "anyone may enter" or "currently open".
 * - "not-applicable": the field does not exist for this designation
 *   kind in the official schema （受入対象者 and
 *   その他市町村長が必要と認める事項 are 指定避難所-only columns;
 *   指定緊急避難場所 rows have only 備考）.
 * - "not-collected": this dataset generation did not carry the field
 *   at all (legacy bundled rows), so whether a condition exists is
 *   unknown. Never present it as 記載なし.
 * None of the four states says the site is usable or currently open;
 * opening status is decided by the municipality at disaster time.
 */
export type ShelterConditionField =
  | { status: "stated"; text: string }
  | { status: "not-stated" }
  | { status: "not-applicable" }
  | { status: "not-collected" };

/** Designation conditions of one shelter designation (not a facility). */
export interface ShelterConditions {
  /** 備考 (both kinds) */
  remarks: ShelterConditionField;
  /** 受入対象者 （指定避難所 only; not-applicable for emergency sites) */
  acceptedPersons: ShelterConditionField;
  /** その他市町村長が必要と認める事項 （指定避難所 only) */
  mayorNotes: ShelterConditionField;
}

function isShelterConditionField(
  value: unknown,
  allowNotApplicable: boolean,
): value is ShelterConditionField {
  if (typeof value !== "object" || value === null) return false;
  const f = value as Record<string, unknown>;
  switch (f.status) {
    case "stated":
      // Control characters other than tab/LF/CR, and DEL, never appear
      // in the official condition text; a stated field carrying a raw
      // ESC is malformed, so it resolves to not-collected (unknown)
      // instead of reaching terminals verbatim (Q-09 slice 57).
      return typeof f.text === "string" && f.text.trim().length > 0 &&
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2065-\u206f\uffa0\ufff0-\ufffd\ufdd0-\ufdef\ufeff\ufffe\uffff\u{E0000}-\u{E007F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{1FFFE}\u{1FFFF}\u{2FFFE}\u{2FFFF}\u{3FFFE}\u{3FFFF}\u{4FFFE}\u{4FFFF}\u{5FFFE}\u{5FFFF}\u{6FFFE}\u{6FFFF}\u{7FFFE}\u{7FFFF}\u{8FFFE}\u{8FFFF}\u{9FFFE}\u{9FFFF}\u{AFFFE}\u{AFFFF}\u{BFFFE}\u{BFFFF}\u{CFFFE}\u{CFFFF}\u{DFFFE}\u{DFFFF}\u{EFFFE}\u{EFFFF}\u{FFFFE}\u{FFFFF}\u{10FFFE}\u{10FFFF}]/u.test(f.text);
    case "not-stated":
    case "not-collected":
      return f.text === undefined;
    case "not-applicable":
      return allowNotApplicable && f.text === undefined;
    default:
      return false;
  }
}

/**
 * Structural validity of a conditions object for a designation kind.
 * Entry points that accept conditions from outside (bundled-data
 * loader, injected records) reject invalid shapes instead of letting
 * a malformed field read as "no condition".
 */
export function isShelterConditions(
  value: unknown,
  kind: ShelterKind,
): value is ShelterConditions {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  const shelterOnlyApplicable = kind === "shelter";
  return (
    isShelterConditionField(c.remarks, false) &&
    isShelterConditionField(c.acceptedPersons, !shelterOnlyApplicable) &&
    isShelterConditionField(c.mayorNotes, !shelterOnlyApplicable) &&
    // A shelter row claiming the shelter-only fields are
    // not-applicable would hide real acceptance limits; an emergency
    // row claiming anything but not-applicable invents a field the
    // official schema does not have for that kind.
    (kind === "shelter"
      ? (c.acceptedPersons as ShelterConditionField).status !==
          "not-applicable" &&
        (c.mayorNotes as ShelterConditionField).status !== "not-applicable"
      : (c.acceptedPersons as ShelterConditionField).status ===
          "not-applicable" &&
        (c.mayorNotes as ShelterConditionField).status === "not-applicable")
  );
}

/**
 * Conditions for a designation whose source generation did not carry
 * them: applicable fields are "not-collected" (unknown, never
 * 記載なし）, schema-absent fields stay "not-applicable".
 */
export function notCollectedShelterConditions(
  kind: ShelterKind,
): ShelterConditions {
  return {
    remarks: { status: "not-collected" },
    acceptedPersons:
      kind === "shelter"
        ? { status: "not-collected" }
        : { status: "not-applicable" },
    mayorNotes:
      kind === "shelter"
        ? { status: "not-collected" }
        : { status: "not-applicable" },
  };
}

/**
 * The conditions to present for a record: a deep copy of its own
 * conditions when valid, otherwise the not-collected form. Absence
 * (legacy/injected records) and malformed shapes both resolve to
 * "unknown", never to 記載なし or an unconditional claim.
 */
export function resolveShelterConditions(record: {
  kind: ShelterKind;
  conditions?: ShelterConditions;
}): ShelterConditions {
  if (
    typeof record === "object" && record !== null &&
    (record.kind === "emergency" || record.kind === "shelter") &&
    isShelterConditions(record.conditions, record.kind)
  ) {
    const copy = (f: ShelterConditionField): ShelterConditionField =>
      f.status === "stated" ? { status: "stated", text: f.text } : { ...f };
    return {
      remarks: copy(record.conditions.remarks),
      acceptedPersons: copy(record.conditions.acceptedPersons),
      mayorNotes: copy(record.conditions.mayorNotes),
    };
  }
  return notCollectedShelterConditions(
    record?.kind === "shelter" ? "shelter" : "emergency",
  );
}

export interface ShelterRecord {
  kind: ShelterKind;
  name: string;
  address: string;
  lat: number;
  lon: number;
  /** Disaster types this site is designated for (emergency sites only; [] for shelters) */
  disasterTypes: DisasterType[];
  prefecture: string;
  municipality: string;
  /** 全国共通避難所・避難場所ID */
  commonId: string;
  /**
   * Designation conditions （備考・受入対象者・その他市町村長が
   * 必要と認める事項） for THIS designation. Optional for legacy /
   * injected records: absence means not-collected (unknown), never
   * 記載なし. Use resolveShelterConditions to present. Conditions
   * belong to a designation, not a facility: two designations at
   * one facility (or sharing a commonId) keep separate conditions
   * and must not be merged by commonId alone.
   */
  conditions?: ShelterConditions;
}

export type FetchFn = typeof fetch;

/**
 * Default per-request timeout. Disaster data is only useful while fresh,
 * and a hung upstream must never hang the caller: every fetch in this
 * package aborts after this long unless the caller overrides timeoutMs.
 */
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/**
 * User-Agent sent on every outbound fetch, so upstream operators
 * (JMA, GSI, P2P地震情報) can identify this client and reach the
 * project. Keep the repository URL complete — a truncated URL
 * identifies nobody.
 */
export const USER_AGENT =
  "safety-kit-jp/0.1 (+https://github.com/git-ksk/safety-kit-jp)";

/** True for a plain options object (not null, not an array, not a primitive). */
export function isOptionsObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a caller-supplied timeoutMs, applying the default. */
export function resolveTimeoutMs(timeoutMs?: number): Result<number> {
  // Only `undefined` means "omitted": an explicit null (a common JS
  // caller mistake) must not silently become the default.
  const value = timeoutMs === undefined ? DEFAULT_FETCH_TIMEOUT_MS : timeoutMs;
  if (!Number.isFinite(value) || value <= 0) {
    return err(
      "invalid-input",
      `timeoutMs must be a positive finite number, got ${timeoutMs}`,
    );
  }
  if (value > 2_147_483_647) {
    // Above the setTimeout ceiling (2^31-1 ms) Node's
    // AbortSignal.timeout may use a ~1ms delay or reject the
    // value (depending on its range), making a configuration
    // error look like an upstream outage.
    // Refuse it as the configuration error it is, matching the
    // watcher's fetchDeadlineMs guard. The ceiling itself and
    // ordinary values keep their existing meaning.
    return err(
      "invalid-input",
      `timeoutMs must be at most 2147483647, got ${timeoutMs}`,
    );
  }
  return ok(value, { name: "", url: "", retrievedAt: new Date().toISOString() });
}

/** True when an error came from AbortSignal.timeout firing. */
export function isTimeoutError(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Upper bound on a text response body (feed XML, bulletin XML, JSON).
 * Measured live 2026-12-09: the JMA feed is ~0.4MB and the aggregated
 * warnings bulletin ~1.1MB, so 16MiB leaves ample headroom for growth
 * while still bounding memory if an upstream (or a compromised /
 * misconfigured endpoint) streams an unbounded body at a long-lived
 * watcher/MCP process. Exceeding the bound is a fail-closed error,
 * never a truncated parse presented as complete data.
 */
export const MAX_TEXT_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Internal byte-limit failure; never inferred from exception text. */
export class ResponseByteLimitError extends Error {
  constructor(maxBytes: number, declaredBytes?: number) {
    super(
      declaredBytes === undefined
        ? `response body exceeded ${maxBytes} bytes`
        : `response body exceeded ${maxBytes} bytes (declared content-length ${declaredBytes})`,
    );
  }
}

/**
 * Read a response body with a hard byte cap, streaming so an oversized
 * body is rejected (and the stream cancelled) without first buffering
 * it whole. A declared Content-Length over the cap is rejected before
 * reading; the streamed byte count is authoritative (Content-Length
 * may be absent, compressed, or wrong). Throws on cap violation or
 * stream error; callers map that to their fail-closed error shape.
 * Internal helper, not part of the package public API.
 */
export async function readResponseBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelResponseBody(res);
    throw new ResponseByteLimitError(maxBytes, declared);
  }
  if (!res.body) {
    // No readable stream (e.g. a hand-built mock): fall back to
    // arrayBuffer(), still enforcing the cap on what arrived.
    const buffer = await res.arrayBuffer();
    if (!nodeTypes.isArrayBuffer(buffer)) {
      throw new Error("response body was not an ArrayBuffer");
    }
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) {
      throw new ResponseByteLimitError(maxBytes);
    }
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let eof = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        eof = true;
        break;
      }
      // Genuine bytes from another realm (and Node Buffers) are valid.
      // Do not coerce a non-byte chunk into a seemingly empty response.
      if (!nodeTypes.isUint8Array(value)) {
        throw new Error("response body chunk was not a Uint8Array");
      }
      total += value.byteLength;
      if (total > maxBytes) throw new ResponseByteLimitError(maxBytes);
      chunks.push(value);
    }
  } finally {
    if (!eof) {
      // Cleanup must not delay or replace an already determined error.
      try {
        void Promise.resolve(reader.cancel()).catch(() => undefined);
      } catch {
        // An injected reader may throw synchronously.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Best effort, including readers supplied by injected fetch.
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Best-effort cancellation of a response body that will not be read
 * (refused redirect, HTTP error): releases the connection promptly
 * instead of leaving an unread stream to the garbage collector in a
 * long-lived watcher/MCP process. Never throws, whatever an injected
 * fetchFn handed back.
 */
export function cancelResponseBody(res: Response): void {
  try {
    void Promise.resolve(res.body?.cancel()).catch(() => undefined);
  } catch {
    // A malformed body object must not mask the refusal itself.
  }
}

/**
 * Snapshot the fetch metadata these callers consume, once, before making
 * any decision. A lightweight injected response may omit redirected, but
 * it still needs a consistent HTTP status and success flag.
 * Internal helper, not public API.
 */
export function readFetchResponseMetadata(
  res: unknown,
): { ok: boolean; status: number; redirected: boolean } | undefined {
  if (typeof res !== "object" || res === null) return undefined;
  try {
    const { ok, status, redirected } = res as Partial<Response>;
    if (
      typeof ok !== "boolean" ||
      typeof status !== "number" ||
      !Number.isInteger(status) ||
      // Fetch's network/opaque response uses 0 with ok=false.
      (status !== 0 && (status < 100 || status > 599)) ||
      ok !== (status >= 200 && status < 300) ||
      (redirected !== undefined && typeof redirected !== "boolean")
    ) return undefined;
    return { ok, status, redirected: redirected ?? false };
  } catch {
    return undefined;
  }
}

export async function fetchText(
  url: string,
  fetchFn: FetchFn,
  timeoutMs?: number,
  /** Query-free attribution for a sensitive request; suppresses opaque error text. */
  safeDiagnosticUrl?: string,
  preserveLeadingBom = false,
): Promise<Result<string>> {
  const diagnosticUrl = safeDiagnosticUrl ?? url;
  const timeout = resolveTimeoutMs(timeoutMs);
  if (!timeout.ok) return timeout;
  // Attempt time: carried on error results so presenters can show
  // when retrieval was tried. The source name is filled in by the
  // caller via withErrorSource (fetchText only knows the URL).
  const attemptedAt = new Date().toISOString();
  const attemptSource = { name: "", url: diagnosticUrl, retrievedAt: attemptedAt };
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeout.data),
      // Never follow redirects: a 3xx from an upstream (or a
      // compromised/misconfigured endpoint) must not steer this
      // process to an arbitrary origin (e.g. link-local metadata
      // services), bypassing the same-origin checks callers apply to
      // URLs taken from feed content. A redirect is a network error.
      redirect: "error",
    });
  } catch (e) {
    if (isTimeoutError(e)) {
      return err(
        "network",
        `timed out after ${timeout.data}ms fetching ${diagnosticUrl}`,
        attemptSource,
      );
    }
    return err(
      "network",
      `failed to fetch ${diagnosticUrl}` +
        (safeDiagnosticUrl === undefined ? `: ${(e as Error)?.message}` : ""),
      attemptSource,
    );
  }
  const response = readFetchResponseMetadata(res);
  if (!response) {
    if (typeof res === "object" && res !== null) cancelResponseBody(res);
    return err(
      "network",
      `fetch returned a malformed response fetching ${diagnosticUrl}`,
      attemptSource,
    );
  }
  if (response.redirected) {
    // redirect:"error" above makes the real fetch reject; an
    // injected fetchFn that ignores it and follows a 3xx must not
    // pass another origin's body off under this URL's attribution.
    cancelResponseBody(res);
    return err(
      "network",
      `refused redirected response fetching ${diagnosticUrl}`,
      attemptSource,
    );
  }
  if (!response.ok) {
    cancelResponseBody(res);
    return err("http", `HTTP ${response.status} fetching ${diagnosticUrl}`, attemptSource);
  }
  try {
    const bytes = await readResponseBytes(res, MAX_TEXT_RESPONSE_BYTES);
    // XML parsers enforce the one-signature rule themselves. Leave the
    // default decoding (including JSON callers) unchanged.
    const text = new TextDecoder("utf-8", { ignoreBOM: preserveLeadingBom }).decode(bytes);
    return ok(text, {
      name: "",
      url: diagnosticUrl,
      retrievedAt: new Date().toISOString(),
    });
  } catch (e) {
    if (isTimeoutError(e)) {
      return err(
        "network",
        `timed out after ${timeout.data}ms reading body of ${diagnosticUrl}`,
        attemptSource,
      );
    }
    return err(
      "network",
      `failed to read body of ${diagnosticUrl}` +
        (e instanceof ResponseByteLimitError || safeDiagnosticUrl === undefined
          ? `: ${(e as Error)?.message}`
          : ""),
      attemptSource,
    );
  }
}

/** Preserve the original UTF-8 BOM for the XML parser's signature check. */
export function fetchXmlText(url: string, fetchFn: FetchFn, timeoutMs?: number): Promise<Result<string>> {
  return fetchText(url, fetchFn, timeoutMs, undefined, true);
}
