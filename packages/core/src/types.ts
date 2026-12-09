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
    await res.body?.cancel().catch(() => undefined);
    throw new Error(
      `response body exceeded ${maxBytes} bytes (declared content-length ${declared})`,
    );
  }
  if (!res.body) {
    // No readable stream (e.g. a hand-built mock): fall back to
    // arrayBuffer(), still enforcing the cap on what arrived.
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`response body exceeded ${maxBytes} bytes`);
    }
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`response body exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function fetchText(
  url: string,
  fetchFn: FetchFn,
  timeoutMs?: number,
): Promise<Result<string>> {
  const timeout = resolveTimeoutMs(timeoutMs);
  if (!timeout.ok) return timeout;
  // Attempt time: carried on error results so presenters can show
  // when retrieval was tried. The source name is filled in by the
  // caller via withErrorSource (fetchText only knows the URL).
  const attemptedAt = new Date().toISOString();
  const attemptSource = { name: "", url, retrievedAt: attemptedAt };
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
        `timed out after ${timeout.data}ms fetching ${url}`,
        attemptSource,
      );
    }
    return err(
      "network",
      `failed to fetch ${url}: ${(e as Error).message}`,
      attemptSource,
    );
  }
  if (!res.ok) {
    return err("http", `HTTP ${res.status} fetching ${url}`, attemptSource);
  }
  try {
    const bytes = await readResponseBytes(res, MAX_TEXT_RESPONSE_BYTES);
    const text = new TextDecoder().decode(bytes);
    return ok(text, {
      name: "",
      url,
      retrievedAt: new Date().toISOString(),
    });
  } catch (e) {
    if (isTimeoutError(e)) {
      return err(
        "network",
        `timed out after ${timeout.data}ms reading body of ${url}`,
        attemptSource,
      );
    }
    return err(
      "network",
      `failed to read body of ${url}: ${(e as Error).message}`,
      attemptSource,
    );
  }
}
