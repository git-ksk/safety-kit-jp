import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DISASTER_TYPES,
  err,
  notCollectedShelterConditions,
  ok,
  parseJsonStrict,
  type DisasterType,
  type Result,
  type ShelterConditionField,
  type ShelterConditions,
  type ShelterKind,
  type SourceInfo,
} from "@safety-kit-jp/core";

/**
 * Bundled shelter dataset (offline-first).
 * Data files live in ../data/<JIS prefecture code>.json and are generated
 * by scripts/update-data.mjs from the official GSI datasets.
 * See manifest.json for source, retrieval date and record counts.
 */

/**
 * The 47 prefectures in JIS code order. Frozen (array and elements)
 * and readonly-typed: this is shared module state, and a caller
 * mutating it (push, rename) would poison every later lookup in the
 * process, e.g. loadPrefectureRows' code validation.
 */
export const PREFECTURES: readonly Readonly<{ code: string; name: string }>[] =
  Object.freeze(
    [
      "北海道","青森県","岩手県","宮城県","秋田県","山形県","福島県","茨城県","栃木県","群馬県",
      "埼玉県","千葉県","東京都","神奈川県","新潟県","富山県","石川県","福井県","山梨県","長野県",
      "岐阜県","静岡県","愛知県","三重県","滋賀県","京都府","大阪府","兵庫県","奈良県","和歌山県",
      "鳥取県","島根県","岡山県","広島県","山口県","徳島県","香川県","愛媛県","高知県","福岡県",
      "佐賀県","長崎県","熊本県","大分県","宮崎県","鹿児島県","沖縄県",
    ].map((name, i) =>
      Object.freeze({ code: String(i + 1).padStart(2, "0"), name }),
    ),
  );

/**
 * Bundled shelter row, versioned by length. The first 8 columns keep
 * their legacy meaning in every version, so older readers that only
 * know v1 keep working on v2 files (they ignore the tail):
 *   v1 (8):  [kind, name, address, lat, lon, disasterMask, municipality, commonId]
 *   v2 (11): v1 + [remarks, acceptedPersons, mayorNotes]
 * kind: 0 = 指定緊急避難場所 (emergency), 1 = 指定避難所 (shelter).
 *
 * The three v2 condition columns carry the official CSV fields
 * 備考 / 受入対象者 / その他市町村長が必要と認める事項 verbatim:
 * a non-blank string is the stated text, "" is a blank source field
 * （記載なし）, and null is not-applicable (the column does not exist
 * for that designation kind: acceptedPersons/mayorNotes are
 * 指定避難所-only, so emergency rows carry null there). A v1 row has
 * no condition columns at all: its conditions are not-collected
 * (unknown), never 記載なし. See shelterConditionsFromRow.
 */
export type ShelterRowV1 = [number, string, string, number, number, number, string, string];
export type ShelterRowV2 = [
  number, string, string, number, number, number, string, string,
  string, string | null, string | null,
];
export type ShelterRow = ShelterRowV1 | ShelterRowV2;

/** Row-format version of a row: 1 = legacy 8 columns, 2 = + conditions. */
export function shelterRowFormatVersion(row: ShelterRow): 1 | 2 {
  return row.length === 11 ? 2 : 1;
}

function conditionFieldFromColumn(
  value: string | null,
): ShelterConditionField {
  if (value === null) return { status: "not-applicable" };
  if (value.trim().length === 0) return { status: "not-stated" };
  // Verbatim: presenters must not trim, interpret or widen the text.
  return { status: "stated", text: value };
}

/**
 * Designation conditions carried by one bundled row. Legacy v1 rows
 * yield not-collected for every applicable field (schema-absent
 * fields stay not-applicable); v2 rows distinguish stated text,
 * blank （記載なし） and not-applicable per column. Conditions belong
 * to this designation row alone: never merge rows by commonId.
 */
export function shelterConditionsFromRow(row: ShelterRow): ShelterConditions {
  const kind: ShelterKind = row[0] === 1 ? "shelter" : "emergency";
  if (row.length !== 11) return notCollectedShelterConditions(kind);
  return {
    remarks: conditionFieldFromColumn(row[8]),
    acceptedPersons: conditionFieldFromColumn(row[9]),
    mayorNotes: conditionFieldFromColumn(row[10]),
  };
}

export interface DataManifest {
  source: {
    name: string;
    publicPageUrl: string;
    emergencyCsvUrl: string;
    shelterCsvUrl: string;
    attribution: string;
    licenseNote: string;
  };
  retrievedAt: string;
  counts: {
    emergency: number;
    shelter: number;
    skippedEmergency: number;
    skippedShelter: number;
  };
  prefectureCounts: Record<string, number>;
  /**
   * Bundled row-format version (1 = legacy 8 columns without
   * designation conditions, 2 = 11 columns with verbatim condition
   * fields). Absent in legacy manifests and means 1. A prefecture
   * file whose rows disagree with the manifest version is a
   * generation mismatch and fails closed in loadPrefectureRows.
   */
  rowFormatVersion?: number;
  /**
   * Record of an update check saved with this bundle (Q-04), separate from
   * `retrievedAt`: a check that finds no diff must not rewrite the
   * bundled data's retrieval date, and a failed or never-run check
   * must not read as a successful one. Absent in legacy manifests;
   * absence means "unknown" (never-run and pre-record bundles are
   * indistinguishable), never "never-run". Read it through
   * `dataUpdateCheck`, which fails closed to unknown on any
   * malformed record. The loader omits malformed records rather
   * than returning them to JSON/structured output consumers. A
   * separate `update-check.json` record file bound to this
   * manifest's `retrievedAt` (Q-04 slice 8) is merged here by the
   * loader when it is valid and newer than the manifest record,
   * so a no-diff or failed weekly check can be shown without
   * rewriting the bundled manifest or its retrieval date.
   */
  updateCheck?: DataUpdateCheckRecord;
  rowFormat: string;
  disasterMaskOrder: string[];
}

/** Attribution for the bundled shelter dataset, also on error results. */
export const SHELTER_DATA_SOURCE_NAME =
  "国土地理院 指定緊急避難場所・指定避難所データ";

function bundledSource(url: string): SourceInfo {
  return {
    name: SHELTER_DATA_SOURCE_NAME,
    url,
    // Attempt time: the bundled data itself was not read on an error
    // path, so this must not be presented as the data's retrieval date.
    retrievedAt: new Date().toISOString(),
  };
}


/**
 * Size caps for bundled JSON reads. Current files are far below these
 * (manifest ~3 KiB, largest prefecture ~1.8 MiB, pet-status ~0.25 MiB);
 * the caps only refuse a corrupt or substituted file before it is read
 * whole into memory and parsed. Reading goes through one open file
 * descriptor and counts bytes as they arrive, so a file that grows
 * between the size check and the read is still refused.
 */
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_UPDATE_CHECK_BYTES = 64 * 1024;
const MAX_PREFECTURE_BYTES = 16 * 1024 * 1024;
const MAX_PET_STATUS_BYTES = 4 * 1024 * 1024;

function readTextFileCapped(path: string, maxBytes: number): string {
  const fd = openSync(path, "r");
  try {
    if (fstatSync(fd).size > maxBytes) {
      throw new Error(`file exceeds ${maxBytes} bytes: ${path}`);
    }
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) {
        throw new Error(`file exceeds ${maxBytes} bytes: ${path}`);
      }
      parts.push(chunk.subarray(0, read));
    }
    return Buffer.concat(parts, total).toString("utf8");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // A close exception must not replace bytes already read or a
      // cap refusal. This cannot make a synchronous close non-blocking.
    }
  }
}

export function getDataDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "data");
}

/**
 * C0 control characters other than tab/LF/CR, DEL, and C1 controls
 * (slice 62). They never
 * appear in the official CSVs or the generated manifest; a crafted
 * bundle must not smuggle a raw ESC in a facility name, condition
 * column, overlay text, or manifest attribution to terminals
 * (Q-09 slices 53-56).
 */
const DISALLOWED_TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
function hasDisallowedTextControl(v: unknown): boolean {
  return typeof v === "string" && DISALLOWED_TEXT_CONTROL.test(v);
}

function invalidOptionalManifestText(v: unknown): boolean {
  return v !== undefined && (typeof v !== "string" || hasDisallowedTextControl(v));
}

export function loadManifest(dataDir: string = getDataDir()): Result<DataManifest> {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    return err("invalid-input", "dataDir must be a non-empty string");
  }
  const path = join(dataDir, "manifest.json");
  if (!existsSync(path)) {
    return err(
      "not-found",
      `bundled shelter data not found at ${path}. Run update-data first.`,
      bundledSource(path),
    );
  }
  try {
    const manifest = parseJsonStrict(readTextFileCapped(path, MAX_MANIFEST_BYTES)) as DataManifest;
    // Minimal shape check: attribution and the data retrieval date are
    // part of the public contract, so a manifest without them is a
    // parse error, never an ok with an empty retrievedAt. Optional
    // source text fields stay optional (legacy manifests), but when
    // present they must be strings without disallowed control characters:
    // attribution is printed to terminals (Q-09 slice 56).
    if (
      typeof manifest !== "object" || manifest === null ||
      typeof manifest.source?.name !== "string" || !manifest.source.name ||
      typeof manifest.source?.publicPageUrl !== "string" ||
      !manifest.source.publicPageUrl ||
      hasDisallowedTextControl(manifest.source?.name) ||
      hasDisallowedTextControl(manifest.source?.publicPageUrl) ||
      invalidOptionalManifestText(manifest.source?.attribution) ||
      invalidOptionalManifestText(manifest.source?.emergencyCsvUrl) ||
      invalidOptionalManifestText(manifest.source?.shelterCsvUrl) ||
      invalidOptionalManifestText(manifest.source?.licenseNote) ||
      hasDisallowedTextControl(manifest.retrievedAt) ||
      invalidOptionalManifestText(manifest.rowFormat) ||
      typeof manifest.retrievedAt !== "string" ||
      Number.isNaN(Date.parse(manifest.retrievedAt)) ||
      (manifest.rowFormatVersion !== undefined &&
        manifest.rowFormatVersion !== 1 &&
        manifest.rowFormatVersion !== 2)
    ) {
      return err(
        "parse",
        `manifest at ${path} lacks source.name, source.publicPageUrl, ` +
          `a valid retrievedAt date, or declares an unknown ` +
          `rowFormatVersion (expected 1 or 2) or invalid manifest text`,
        bundledSource(path),
      );
    }
    if (manifest.updateCheck !== undefined) {
      const check = dataUpdateCheck(manifest);
      if (check.status === "unknown") delete manifest.updateCheck;
      else manifest.updateCheck = check;
    }
    const separate = loadSeparateUpdateCheck(dataDir, manifest);
    if (separate !== null) manifest.updateCheck = separate;
    return ok(manifest, {
      name: manifest.source.name,
      url: manifest.source.publicPageUrl,
      retrievedAt: manifest.retrievedAt,
    });
  } catch (e) {
    return err(
      "io",
      `failed to read manifest: ${(e as Error).message}`,
      bundledSource(path),
    );
  }
}

/**
 * Read the separate update-check record file (`update-check.json`,
 * version 1 envelope written by scripts/update-check-record.mjs)
 * sitting next to the manifest. It is adopted only when it is bound
 * to this manifest's exact `retrievedAt`, passes the same
 * fail-closed validation as a manifest record, and does not replace
 * a tied or newer attempt or overlap a known success. On a newer
 * failure, retain the newest known success of this exact generation.
 * Absence, malformed content, a generation mismatch, or an older attempt leaves the manifest
 * exactly as before: a broken separate record must neither invent a
 * success nor erase a valid bundled one, and it never changes
 * `retrievedAt` or the freshness judgement derived from it.
 */
function loadSeparateUpdateCheck(
  dataDir: string,
  manifest: DataManifest,
): DataUpdateCheckRecord | null {
  const path = join(dataDir, "update-check.json");
  let envelope: unknown;
  try {
    if (!existsSync(path)) return null;
    envelope = parseJsonStrict(
      readTextFileCapped(path, MAX_UPDATE_CHECK_BYTES),
    );
  } catch {
    return null;
  }
  if (
    typeof envelope !== "object" || envelope === null ||
    Array.isArray(envelope)
  ) {
    return null;
  }
  const e = envelope as Record<string, unknown>;
  if (
    !hasExactKeys(e, ["version", "bundledRetrievedAt", "record"]) ||
    e.version !== 1 ||
    e.bundledRetrievedAt !== manifest.retrievedAt
  ) {
    return null;
  }
  const now = new Date();
  const retrievedMs = parseDataRetrievalTime(manifest.retrievedAt);
  // The writer requires an actual, non-future generation for every
  // sidecar status, including never-run. Legacy manifest-only reading
  // remains unchanged.
  if (retrievedMs === null || retrievedMs > now.getTime()) return null;
  const check = dataUpdateCheck({
    retrievedAt: manifest.retrievedAt,
    updateCheck: e.record as DataUpdateCheckRecord,
  }, now);
  if (check.status === "unknown") return null;
  if (check.status === "failed") {
    // The writer binds a failure to its generation: neither the
    // attempt nor the preserved success may predate the bundle.
    if (
      Date.parse(check.attemptedAt) < retrievedMs ||
      (check.lastSucceededAt !== null &&
        Date.parse(check.lastSucceededAt) < retrievedMs)
    ) {
      return null;
    }
  }
  const current = manifest.updateCheck;
  if (current === undefined) return check;
  if (check.status === "never-run" || current.status === "never-run") {
    return current.status === "never-run" && check.status !== "never-run"
      ? check
      : null;
  }
  // The sidecar writer rejects older, repeated, and overlapping
  // attempts. Apply that rule across the manifest and sidecar too.
  // On a tie retain the manifest (even an identical record needs no replacement).
  const attemptedMs = Date.parse(check.attemptedAt);
  if (attemptedMs <= Date.parse(current.attemptedAt)) return null;
  const currentSuccess = current.status === "succeeded"
    ? current.checkedAt : current.lastSucceededAt;
  if (currentSuccess !== null && attemptedMs < Date.parse(currentSuccess)) return null;

  if (check.status === "failed" && currentSuccess !== null) {
    // A missing prior sidecar can legitimately produce a null lastSucceededAt.
    // The bundled record may still establish a successful check of this exact
    // generation. Retain the newest valid success, without changing the failure.
    if (Date.parse(currentSuccess) >= retrievedMs &&
        (check.lastSucceededAt === null ||
          Date.parse(currentSuccess) > Date.parse(check.lastSucceededAt))) {
      return { ...check, lastSucceededAt: currentSuccess };
    }
  }
  return check;
}

/**
 * Bundled data older than this is flagged stale in user-facing output.
 * The weekly data-update workflow should refresh it far more often;
 * 30 days means several missed updates, so the designation data may
 * no longer match the municipality's current list.
 */
export const DATA_STALE_AFTER_DAYS = 30;

export interface DataFreshness {
  retrievedAt: string;
  /** Whole days between retrievedAt and `now` (never negative). */
  ageDays: number;
  stale: boolean;
  staleAfterDays: number;
}

/**
 * Freshness of the bundled dataset, for display next to its retrieval
 * date. Returns null when freshness cannot be determined (missing or
 * unparseable retrievedAt, invalid `now`): callers must show the date
 * as unknown, never as fresh. A future retrievedAt is likewise
 * indeterminate (null): clamping it to age 0 would show corrupt or
 * mis-dated data as fresh forever and suppress the stale warning.
 */
export function dataFreshness(
  manifest: Pick<DataManifest, "retrievedAt"> | null | undefined,
  now: Date = new Date(),
): DataFreshness | null {
  const retrievedAt = manifest?.retrievedAt;
  if (typeof retrievedAt !== "string" || retrievedAt === "") return null;
  const retrievedMs = Date.parse(retrievedAt);
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (Number.isNaN(retrievedMs) || Number.isNaN(nowMs)) return null;
  if (retrievedMs > nowMs) return null;
  const ageDays = Math.floor((nowMs - retrievedMs) / 86_400_000);
  return {
    retrievedAt,
    ageDays,
    stale: ageDays > DATA_STALE_AFTER_DAYS,
    staleAfterDays: DATA_STALE_AFTER_DAYS,
  };
}

/**
 * Stored record of one update check against the official source.
 * `attemptedAt` is when that attempt began, `checkedAt` when
 * that comparison succeeded (with or without a diff), and
 * `lastSucceededAt` preserves the previous success across a failure.
 * None of these is the bundled data's `retrievedAt`. Timestamps use
 * the four-digit-year UTC format from Date.toISOString(), including
 * milliseconds (YYYY-MM-DDTHH:mm:ss.sssZ).
 */
export type DataUpdateCheckRecord =
  | { status: "never-run" }
  | {
      status: "succeeded";
      attemptedAt: string;
      checkedAt: string;
      changed: boolean;
    }
  | {
      status: "failed";
      attemptedAt: string;
      lastSucceededAt: string | null;
    };

/**
 * Update-check state for display. `unknown` covers a missing record
 * (legacy bundle: never-run cannot be told apart from a check that
 * predates recording) and any malformed record; it must never be
 * shown as a successful or never-run check.
 */
export type DataUpdateCheck = { status: "unknown" } | DataUpdateCheckRecord;

function updateCheckTimestamp(v: unknown, nowMs: number): number | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v)) return null;
  const ms = Date.parse(v);
  // Round-trip the stored format to reject calendar normalization
  // (e.g. a nonexistent date becoming a date in the next month).
  if (!Number.isFinite(ms) || ms > nowMs || new Date(ms).toISOString() !== v) return null;
  return ms;
}

/**
 * Parse a bundled-data retrieval timestamp without normalizing impossible
 * calendar dates. Accept canonical UTC and older zoned ISO timestamps.
 */
export function parseDataRetrievalTime(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(v);
  if (!match || match[0] !== v) return null;
  const day = Date.parse(match[1] + "T00:00:00.000Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function updateCheckRetrievalTime(v: unknown, changed: boolean, nowMs: number): number | null {
  // New changed generations must use the canonical stored format.
  if (changed) return updateCheckTimestamp(v, nowMs);
  const ms = parseDataRetrievalTime(v);
  return ms !== null && ms <= nowMs ? ms : null;
}

function hasExactKeys(v: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(v).sort();
  return (
    actual.length === keys.length &&
    actual.every((k, i) => k === [...keys].sort()[i])
  );
}

/**
 * Read the manifest's update-check record, failing closed to
 * `unknown` on absence, malformed shapes, inconsistent timestamps
 * (a success before its attempt, a last success after a failure),
 * timestamps in the future, or a success inconsistent with the
 * bundled retrieval time when present. A legacy manifest without the field
 * stays readable exactly as before, as `unknown`.
 */
export function dataUpdateCheck(
  manifest: (Pick<DataManifest, "updateCheck"> &
    Partial<Pick<DataManifest, "retrievedAt">>) | null | undefined,
  now: Date = new Date(),
): DataUpdateCheck {
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  const rec: unknown = manifest?.updateCheck;
  if (Number.isNaN(nowMs) || typeof rec !== "object" || rec === null) {
    return { status: "unknown" };
  }
  const r = rec as Record<string, unknown>;
  if (r.status === "never-run" && hasExactKeys(r, ["status"])) {
    return { status: "never-run" };
  }
  if (
    r.status === "succeeded" &&
    hasExactKeys(r, ["status", "attemptedAt", "checkedAt", "changed"]) &&
    typeof r.changed === "boolean"
  ) {
    const attemptedMs = updateCheckTimestamp(r.attemptedAt, nowMs);
    const checkedMs = updateCheckTimestamp(r.checkedAt, nowMs);
    // Keep record-only callers compatible. A full manifest binds
    // success to its bundled generation.
    const hasGeneration = manifest != null && Object.hasOwn(manifest, "retrievedAt");
    const retrievedMs = updateCheckRetrievalTime(manifest?.retrievedAt, r.changed, nowMs);
    if (
      attemptedMs !== null && checkedMs !== null && checkedMs >= attemptedMs &&
      (!hasGeneration ||
        (retrievedMs !== null && retrievedMs <= checkedMs &&
          (!r.changed || attemptedMs <= retrievedMs)))
    ) {
      return {
        status: "succeeded",
        attemptedAt: r.attemptedAt as string,
        checkedAt: r.checkedAt as string,
        changed: r.changed,
      };
    }
    return { status: "unknown" };
  }
  if (
    r.status === "failed" &&
    hasExactKeys(r, ["status", "attemptedAt", "lastSucceededAt"])
  ) {
    const attemptedMs = updateCheckTimestamp(r.attemptedAt, nowMs);
    const lastMs =
      r.lastSucceededAt === null
        ? null
        : updateCheckTimestamp(r.lastSucceededAt, nowMs);
    if (
      attemptedMs !== null &&
      (r.lastSucceededAt === null ||
        (lastMs !== null && lastMs <= attemptedMs))
    ) {
      return {
        status: "failed",
        attemptedAt: r.attemptedAt as string,
        lastSucceededAt: r.lastSucceededAt as string | null,
      };
    }
    return { status: "unknown" };
  }
  return { status: "unknown" };
}

/** One-line Japanese label distinguishing the four check states. */
export function dataUpdateCheckLabel(check: DataUpdateCheck): string {
  switch (check.status) {
    case "never-run":
      return "未実行";
    case "succeeded":
      return (
        `最終照合成功: ${check.checkedAt}` +
        (check.changed ? "（差分あり）" : "（差分なし）") +
        `／最終更新試行: ${check.attemptedAt}`
      );
    case "failed":
      return (
        `最終更新試行: ${check.attemptedAt} に失敗` +
        `（最終照合成功: ${check.lastSucceededAt ?? "記録なし"}）`
      );
    default:
      return "照合記録なし（未実行か旧記録か判定不能）";
  }
}

export function loadPrefectureRows(
  code: string,
  dataDir: string = getDataDir(),
): Result<{ prefecture: string; rows: ShelterRow[] }> {
  // Validate BEFORE any filesystem access: `code` becomes a file name,
  // so an unchecked value (e.g. "../../x") would escape dataDir.
  const pref = PREFECTURES.find((p) => p.code === code);
  if (!pref) {
    return err(
      "invalid-input",
      `unknown prefecture code: ${JSON.stringify(code)} ` +
        `(expected a JIS code "01".."47")`,
    );
  }
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    return err("invalid-input", "dataDir must be a non-empty string");
  }
  const path = join(dataDir, `${pref.code}.json`);
  if (!existsSync(path)) {
    return err(
      "not-found",
      `prefecture data file not found: ${path}`,
      bundledSource(path),
    );
  }
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(readTextFileCapped(path, MAX_PREFECTURE_BYTES));
  } catch (e) {
    return err(
      "io",
      `failed to read ${path}: ${(e as Error).message}`,
      bundledSource(path),
    );
  }
  // Minimal shape validation instead of a blind cast: a malformed file
  // is a parse error here, not a crash (or silent wrong data) later.
  const bad = (msg: string) =>
    err<{ prefecture: string; rows: ShelterRow[] }>(
      "parse",
      `${path}: ${msg}`,
      bundledSource(path),
    );
  if (typeof parsed !== "object" || parsed === null) {
    return bad("not an object");
  }
  const o = parsed as Record<string, unknown>;
  if (o.prefecture !== pref.name) {
    return bad(
      `prefecture must be ${JSON.stringify(pref.name)} for code ${pref.code}, ` +
        `got ${JSON.stringify(o.prefecture)}`,
    );
  }
  if (o.code !== pref.code) {
    return bad(`embedded prefecture code must be ${JSON.stringify(pref.code)}`);
  }
  if (!Array.isArray(o.rows)) return bad("rows must be an array");
  if (o.rows.length === 0) return bad("rows must not be empty");
  // Row format is versioned by length (8 = v1 legacy, 11 = v2 with
  // verbatim condition columns). Any other length is an unknown
  // version: fail closed instead of guessing which columns mean
  // what. One file is one generation, so lengths must be uniform.
  let rowVersion: 1 | 2 | null = null;
  for (const [i, row] of o.rows.entries()) {
    // Control characters other than tab/LF/CR never appear in the
    // official CSVs (the generator and verifier reject them); a
    // crafted bundle must not smuggle a raw ESC in a facility name
    // or condition column to terminals (Q-09 slice 54).
    const hasControl = hasDisallowedTextControl;
    if (
      !Array.isArray(row) || (row.length !== 8 && row.length !== 11) ||
      row.some(hasControl) ||
      (row[0] !== 0 && row[0] !== 1) ||
      typeof row[1] !== "string" || typeof row[2] !== "string" ||
      typeof row[3] !== "number" || !Number.isFinite(row[3]) ||
      row[3] < -90 || row[3] > 90 ||
      typeof row[4] !== "number" || !Number.isFinite(row[4]) ||
      row[4] < -180 || row[4] > 180 ||
      // Mask bits are the 8 disaster types (0..255, as verify-data
      // enforces). An unknown bit is an unknown designation:
      // dropping it silently could hide a designation the reader
      // does not understand, so the file fails closed instead.
      !Number.isInteger(row[5]) || (row[5] as number) < 0 ||
      (row[5] as number) > 255 ||
      typeof row[6] !== "string" || typeof row[7] !== "string"
    ) {
      return bad(`rows[${i}] is not a valid shelter row`);
    }
    // 指定避難所 rows are not designated per disaster type, so
    // their mask is always 0 in the source generation (verify-data
    // enforces the same). A nonzero mask on a shelter row would
    // present it as designated for those types; fail closed.
    if (row[0] === 1 && row[5] !== 0) {
      return bad(`rows[${i}] is a shelter row carrying a disaster mask`);
    }
    const version = row.length === 11 ? 2 : 1;
    if (rowVersion === null) rowVersion = version;
    if (version !== rowVersion) {
      return bad(
        `rows mix row-format versions (v${rowVersion} and v${version}); ` +
          `one prefecture file must be one generation`,
      );
    }
    if (version === 2) {
      // Condition columns: remarks is always a string ("" = blank);
      // acceptedPersons/mayorNotes exist only for 指定避難所 rows, so
      // emergency rows must carry null (not-applicable) there and
      // shelter rows must carry strings. A null where the field
      // applies would silently hide an acceptance limit.
      const [remarks, acceptedPersons, mayorNotes] = row.slice(8) as unknown[];
      const conditionOk =
        typeof remarks === "string" &&
        (row[0] === 0
          ? acceptedPersons === null && mayorNotes === null
          : typeof acceptedPersons === "string" &&
            typeof mayorNotes === "string");
      if (!conditionOk) {
        return bad(`rows[${i}] has invalid condition columns for its kind`);
      }
    }
  }
  // A declared file version must match the rows it contains; an
  // unknown declared version is never guessed at.
  if (
    Object.hasOwn(o, "rowFormatVersion") &&
    o.rowFormatVersion !== rowVersion
  ) {
    return bad(
      `rowFormatVersion ${JSON.stringify(o.rowFormatVersion)} does not ` +
        `match the rows (v${rowVersion})`,
    );
  }
  // Freshness attribution comes from the manifest: its retrievedAt is
  // when the bundled data was retrieved from GSI. Without a readable
  // manifest we cannot state that date honestly, so fail closed
  // instead of returning rows with an empty/fabricated retrievedAt.
  const manifestRes = loadManifest(dataDir);
  if (!manifestRes.ok) return manifestRes;
  const expectedCount = manifestRes.data.prefectureCounts?.[pref.name];
  if (!Number.isSafeInteger(expectedCount) || expectedCount <= 0) {
    return bad("manifest does not contain a valid positive prefecture count");
  }
  if (o.rows.length !== expectedCount) {
    return bad(`row count does not match manifest (expected ${expectedCount}, got ${o.rows.length})`);
  }
  // Date-less files from the original bundle are still readable.
  // If a generation is declared, never label it with another's date.
  if (
    Object.hasOwn(o, "retrievedAt") &&
    (typeof o.retrievedAt !== "string" ||
      Date.parse(o.retrievedAt) !== Date.parse(manifestRes.data.retrievedAt))
  ) {
    return bad("retrievedAt must match the manifest generation");
  }
  // Same-generation check for the row format: v2 rows under a legacy
  // (or v1) manifest, or v1 rows under a v2 manifest, mean a partial
  // update mixed generations. Reading either as-is could present
  // not-collected conditions as 記載なし or drop stated ones.
  const manifestVersion = manifestRes.data.rowFormatVersion ?? 1;
  if (rowVersion !== manifestVersion) {
    return bad(
      `row format v${rowVersion} does not match the manifest ` +
        `generation (v${manifestVersion})`,
    );
  }
  return ok(
    { prefecture: pref.name, rows: o.rows as ShelterRow[] },
    manifestRes.source,
  );
}

/**
 * Pet-accompaniment （ペット同行避難） overlay.
 *
 * There is no official unified national dataset of per-shelter pet
 * acceptance (checked 2026-12-09): the GSI shelter CSVs bundled here have
 * no pet field, the Ministry of the Environment guideline
 * （人とペットの災害対策ガイドライン） is guidance, not data, and the
 * Digital Agency GIF data model defines a ペットの同行避難可否 field but
 * no populated national dataset was found. Acceptance is decided and
 * published municipality by municipality, so this overlay
 * (data/pet-status.json) collects sourced records one by one.
 *
 * Fail-closed rules:
 * - Only "allowed" / "not-allowed" records backed by an official source
 *   (name + URL + retrieval date) are stored. "unknown" is never stored;
 *   it is the derived status of every shelter with no matching record.
 *   Unknown must never be presented as allowed OR as not-allowed.
 * - Matching prefers the 全国共通避難所・避難場所ID (commonId). Without
 *   it, a record matches only on exact name + coordinates within 0.5 km.
 * - If matching records disagree, the status is "unknown", not a guess.
 * - Scope is structured, not just prose in `note`: `disasterTypes`
 *   limits the status to those disaster types, `notAllowedDisasterTypes`
 *   records disaster types the source explicitly says are NOT allowed
 *   (e.g. 地震時○・風水害時×), and `appliesTo` limits it to designated
 *   shelters vs emergency sites. Resolution cross-checks the query's
 *   disaster type and the row kind; outside the stated scope the
 *   status is "unknown" (or the sourced "not-allowed"), never an
 *   unconditional "allowed". Absent scope fields mean the source
 *   stated no such restriction (backwards compatible with overlays
 *   written before these fields existed).
 * - A malformed overlay file is an error, never silently treated as
 *   "no data" (a missing file, e.g. a custom dataDir, is empty/unknown).
 */
export type PetAccompanimentStatus = "allowed" | "not-allowed" | "unknown";

export interface PetStatusSource {
  /** Official source name, e.g. 松戸市「風水害時の避難所開設基準について」 */
  name: string;
  url: string;
  /**
   * Date the source page/document was last updated, if stated.
   * YYYY-MM-DD, or YYYY-MM when the source only states a month
   * (e.g. 令和7年11月現在） — never fabricate a day of month.
   */
  updatedAt?: string;
  /** Date we verified the record against the source (YYYY-MM-DD) */
  retrievedAt: string;
}

export interface PetStatusRecord {
  /** 全国共通避難所・避難場所ID of the bundled shelter row (preferred key) */
  commonId?: string;
  /** Facility name as in the bundled dataset */
  name: string;
  prefecture?: string;
  municipality?: string;
  lat?: number;
  lon?: number;
  status: "allowed" | "not-allowed";
  /**
   * Disaster types this status applies to, when the source limits it
   * （風水害時のみ等）. Absent = the source stated no disaster-type
   * restriction. A query for a disaster type outside this list
   * resolves to "unknown" (or "not-allowed" when that type is in
   * `notAllowedDisasterTypes`), never to this status.
   */
  disasterTypes?: DisasterType[];
  /**
   * Disaster types the source explicitly says pets are NOT allowed
   * for, on an otherwise "allowed" record （地震時○・風水害時×）.
   * Only valid with status "allowed"; disjoint from `disasterTypes`.
   */
  notAllowedDisasterTypes?: DisasterType[];
  /**
   * Which designation the status applies to: "shelter" （指定避難所）,
   * "emergency" （指定緊急避難場所） or "both" （兼用施設の一覧等）.
   * Absent = "both" (source stated no kind restriction). A record
   * whose scope excludes the row's kind resolves to "unknown".
   */
  appliesTo?: ShelterKind | "both";
  /** Scope/conditions exactly as the source states them （風水害時のみ等） */
  note?: string;
  source: PetStatusSource;
}

export interface PetStatusOverlay {
  version: 1;
  records: PetStatusRecord[];
}

export interface PetAccompaniment {
  status: PetAccompanimentStatus;
  /** Present only when status is sourced (allowed / not-allowed) */
  source?: PetStatusSource;
  note?: string;
  /**
   * Scope of a sourced status, copied from the record so presenters
   * can show it as conditional （地震時のみ可等） instead of an
   * unconditional 可/不可. See PetStatusRecord for semantics. When
   * the query named a disaster type, `status` is already resolved
   * for that type; the scope fields still describe the full record.
   */
  disasterTypes?: DisasterType[];
  notAllowedDisasterTypes?: DisasterType[];
  appliesTo?: ShelterKind | "both";
}

// Fresh object per call: a shared singleton would let a caller
// mutating one result (status = "allowed") poison every later
// unknown lookup in the process with an unsourced claim.
function petUnknown(): PetAccompaniment {
  return { status: "unknown" };
}

function isNonEmptyString(v: unknown): v is string {
  // Control characters other than tab/LF/CR never appear in sourced
  // overlay text; a crafted record must not smuggle a raw ESC in a
  // name, note, or source label to terminals (Q-09 slice 55).
  return typeof v === "string" && v.trim().length > 0 &&
    !hasDisallowedTextControl(v);
}

/** True for a real calendar date in YYYY-MM-DD form (2026-02-30 is not). */
function isRealDateString(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * True for YYYY-MM-DD (real date) or YYYY-MM (real month). Sources
 * often state only a month （令和7年11月現在）; that precision must be
 * kept as YYYY-MM instead of fabricating the 1st of the month.
 */
function isRealMonthOrDateString(v: unknown): v is string {
  if (isRealDateString(v)) return true;
  if (typeof v !== "string" || !/^\d{4}-\d{2}$/.test(v)) return false;
  const month = Number(v.slice(5, 7));
  return month >= 1 && month <= 12;
}

function isDisasterTypeList(v: unknown): v is DisasterType[] {
  return (
    Array.isArray(v) && v.length > 0 &&
    v.every((t) => (DISASTER_TYPES as readonly string[]).includes(t)) &&
    new Set(v).size === v.length
  );
}

function isValidPetScope(r: {
  status?: unknown;
  disasterTypes?: unknown;
  notAllowedDisasterTypes?: unknown;
  appliesTo?: unknown;
}): boolean {
  if (r.disasterTypes !== undefined && !isDisasterTypeList(r.disasterTypes)) {
    return false;
  }
  if (
    r.notAllowedDisasterTypes !== undefined &&
    (!isDisasterTypeList(r.notAllowedDisasterTypes) ||
      r.status !== "allowed" ||
      (Array.isArray(r.disasterTypes) &&
        r.notAllowedDisasterTypes.some((t) =>
          (r.disasterTypes as unknown[]).includes(t),
        )))
  ) {
    return false;
  }
  if (
    r.appliesTo !== undefined &&
    r.appliesTo !== "shelter" && r.appliesTo !== "emergency" &&
    r.appliesTo !== "both"
  ) {
    return false;
  }
  return true;
}

/** Validate a parsed pet-status.json. Any defect is a parse error. */
export function parsePetStatusOverlay(parsed: unknown): Result<PetStatusOverlay> {
  const bad = (msg: string) => err<PetStatusOverlay>("parse", `pet-status.json: ${msg}`);
  if (typeof parsed !== "object" || parsed === null) return bad("not an object");
  const o = parsed as Record<string, unknown>;
  if (o.version !== 1) return bad(`unsupported version: ${String(o.version)}`);
  if (!Array.isArray(o.records)) return bad("records must be an array");
  const seenCommonIds = new Set<string>();
  for (const [i, raw] of o.records.entries()) {
    const at = `records[${i}]`;
    if (typeof raw !== "object" || raw === null) return bad(`${at} is not an object`);
    const r = raw as Record<string, unknown>;
    if (!isNonEmptyString(r.name)) return bad(`${at}.name must be a non-empty string`);
    for (const key of ["commonId", "prefecture", "municipality", "note"] as const) {
      if (r[key] !== undefined && !isNonEmptyString(r[key])) {
        return bad(`${at}.${key} must be a non-empty string when present`);
      }
    }
    if (r.status !== "allowed" && r.status !== "not-allowed") {
      return bad(`${at}.status must be "allowed" or "not-allowed" (unknown is derived, never stored)`);
    }
    const hasId = isNonEmptyString(r.commonId);
    const hasCoords =
      typeof r.lat === "number" && Number.isFinite(r.lat) && r.lat >= -90 && r.lat <= 90 &&
      typeof r.lon === "number" && Number.isFinite(r.lon) && r.lon >= -180 && r.lon <= 180;
    if (!hasId && !hasCoords) {
      return bad(`${at} needs a commonId or valid lat/lon to match a shelter`);
    }
    if (hasId) {
      if (seenCommonIds.has(r.commonId as string)) {
        return bad(`duplicate commonId: ${r.commonId as string}`);
      }
      seenCommonIds.add(r.commonId as string);
    }
    if (!isValidPetScope(r)) {
      return bad(
        `${at} scope is invalid: disasterTypes / notAllowedDisasterTypes ` +
          `must be non-empty lists of known disaster types without ` +
          `duplicates or overlap (notAllowedDisasterTypes only on an ` +
          `"allowed" record), appliesTo must be "shelter" | "emergency" | "both"`,
      );
    }
    const src = r.source as Record<string, unknown> | undefined;
    if (
      typeof src !== "object" || src === null ||
      !isNonEmptyString(src.name) ||
      !isNonEmptyString(src.url) || !/^https?:\/\//.test(src.url) ||
      !isRealDateString(src.retrievedAt)
    ) {
      return bad(
        `${at}.source needs name, http(s) url and a real retrievedAt ` +
          `calendar date (YYYY-MM-DD)`,
      );
    }
    if (src.updatedAt !== undefined && !isRealMonthOrDateString(src.updatedAt)) {
      return bad(
        `${at}.source.updatedAt must be a real date (YYYY-MM-DD) or ` +
          `month (YYYY-MM) when present; do not fabricate a day`,
      );
    }
  }
  // Copy, never alias the caller's input: mutating the parsed-from
  // object afterwards (or the returned records) must not rewrite
  // the other side, including nested source/scope arrays.
  const records = (o.records as PetStatusRecord[]).map((r) => ({
    ...r,
    ...(r.disasterTypes ? { disasterTypes: [...r.disasterTypes] } : {}),
    ...(r.notAllowedDisasterTypes
      ? { notAllowedDisasterTypes: [...r.notAllowedDisasterTypes] }
      : {}),
    source: { ...r.source },
  }));
  return ok(
    { version: 1, records },
    {
      name: records.length ? "ペット同行可否オーバーレイ" : "ペット同行可否オーバーレイ（未収録）",
      url: "pet-status.json",
      // Latest per-record source verification date. An empty overlay
      // has no data date: retrievedAt is then the check time and the
      // name says so (未収録); consumers must not present it as a
      // data date (shelters returns petSource=null when empty).
      retrievedAt:
        records.map((r) => r.source.retrievedAt).sort().at(-1) ??
        new Date().toISOString(),
    },
  );
}

export function loadPetStatus(
  dataDir: string = getDataDir(),
): Result<PetStatusOverlay> {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    return err("invalid-input", "dataDir must be a non-empty string");
  }
  const path = join(dataDir, "pet-status.json");
  if (!existsSync(path)) {
    // No overlay bundled (e.g. custom dataDir): every shelter is unknown.
    return ok(
      { version: 1, records: [] },
      {
        name: "ペット同行可否オーバーレイ（未収録）",
        url: "pet-status.json",
        // Check time: there is no overlay data to date.
        retrievedAt: new Date().toISOString(),
      },
    );
  }
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(readTextFileCapped(path, MAX_PET_STATUS_BYTES));
  } catch (e) {
    return err("parse", `failed to parse pet-status.json: ${(e as Error).message}`, {
      name: "ペット同行可否オーバーレイ",
      url: "pet-status.json",
      retrievedAt: new Date().toISOString(),
    });
  }
  const res = parsePetStatusOverlay(parsed);
  if (!res.ok) {
    return {
      ...res,
      source: {
        name: "ペット同行可否オーバーレイ",
        url: "pet-status.json",
        retrievedAt: new Date().toISOString(),
      },
    };
  }
  return ok(res.data, res.source);
}

/**
 * Resolve one shelter's pet-accompaniment status from overlay records.
 * No match, disagreeing matches, or a match whose stated scope
 * (`disasterTypes` / `appliesTo`) excludes the query yields explicit
 * "unknown" — except a disaster type the source explicitly marks
 * not-allowed, which yields the sourced "not-allowed".
 *
 * `shelter.kind` and `context.disasterType` are the scope inputs:
 * search surfaces pass the row kind and the query's disaster type so
 * e.g. an earthquake-only （風水害時×） facility never resolves to
 * "allowed" in a flood search. Without a disaster type, a scoped
 * record resolves to its stored status with the scope fields copied
 * onto the result, so presenters must show it as conditional.
 */
export function petStatusForShelter(
  shelter: {
    commonId: string;
    name: string;
    lat: number;
    lon: number;
    kind?: ShelterKind;
  },
  records: PetStatusRecord[],
  context?: { disasterType?: DisasterType },
): PetAccompaniment {
  // Pure function with no Result channel: a wrong-typed JS caller (or a
  // hand-built record that bypassed parsePetStatusOverlay) must yield
  // explicit "unknown" -- never a crash, and never an unsourced
  // "allowed"/"not-allowed" misreport.
  if (
    typeof shelter !== "object" || shelter === null ||
    typeof shelter.name !== "string" ||
    (shelter.commonId !== undefined && typeof shelter.commonId !== "string") ||
    (shelter.kind !== undefined &&
      shelter.kind !== "emergency" && shelter.kind !== "shelter") ||
    !Array.isArray(records) ||
    (context !== undefined &&
      (typeof context !== "object" || context === null ||
        (context.disasterType !== undefined &&
          !(DISASTER_TYPES as readonly string[]).includes(
            context.disasterType,
          ))))
  ) {
    return petUnknown();
  }
  const usable = records.filter(
    (r) =>
      typeof r === "object" && r !== null &&
      isNonEmptyString(r.name) &&
      (r.commonId === undefined || isNonEmptyString(r.commonId)) &&
      (r.prefecture === undefined || isNonEmptyString(r.prefecture)) &&
      (r.municipality === undefined || isNonEmptyString(r.municipality)) &&
      (r.note === undefined || isNonEmptyString(r.note)) &&
      (r.status === "allowed" || r.status === "not-allowed") &&
      isValidPetScope(r) &&
      typeof r.source === "object" && r.source !== null &&
      isNonEmptyString(r.source.name) &&
      isNonEmptyString(r.source.url) &&
      isNonEmptyString(r.source.retrievedAt) &&
      (r.source.updatedAt === undefined || isNonEmptyString(r.source.updatedAt)),
  );
  // A malformed record that would have matched poisons the answer to
  // "unknown" rather than being silently dropped in favour of another.
  if (usable.length !== records.length) {
    const usableSet = new Set(usable);
    const malformedMatches = records.some(
      (r) =>
        !usableSet.has(r) &&
        typeof r === "object" && r !== null &&
        ((shelter.commonId && r.commonId === shelter.commonId) ||
          r.name === shelter.name),
    );
    if (malformedMatches) return petUnknown();
  }
  let matches = shelter.commonId
    ? usable.filter((r) => r.commonId === shelter.commonId)
    : [];
  if (matches.length === 0) {
    if (!Number.isFinite(shelter.lat) || !Number.isFinite(shelter.lon)) {
      return petUnknown();
    }
    matches = usable.filter((r) => {
      if (r.commonId || r.name !== shelter.name) return false;
      if (typeof r.lat !== "number" || typeof r.lon !== "number") return false;
      const dKm = Math.hypot(
        (r.lat - shelter.lat) * 111.0,
        (r.lon - shelter.lon) * 91.0,
      );
      return dKm <= 0.5;
    });
  }
  // Scope cross-check: kind first, then the query's disaster type.
  const disasterType = context?.disasterType;
  const resolved: { record: PetStatusRecord; status: "allowed" | "not-allowed" }[] = [];
  for (const m of matches) {
    if (m.appliesTo !== undefined && m.appliesTo !== "both") {
      // A kind-restricted record cannot confirm a row of the other
      // kind — nor a row whose kind the caller did not state.
      if (shelter.kind !== m.appliesTo) continue;
    }
    if (disasterType !== undefined) {
      if (m.notAllowedDisasterTypes?.includes(disasterType)) {
        resolved.push({ record: m, status: "not-allowed" });
        continue;
      }
      if (m.disasterTypes !== undefined && !m.disasterTypes.includes(disasterType)) {
        continue; // outside the stated scope: unknown, not this status
      }
    }
    resolved.push({ record: m, status: m.status });
  }
  if (resolved.length === 0) return petUnknown();
  if (new Set(resolved.map((r) => r.status)).size > 1) return petUnknown();
  // Agreeing statuses with different scopes still cannot be merged
  // into one claim (dropping a scope would widen it): unknown.
  const scopeKey = (r: PetStatusRecord) =>
    JSON.stringify([
      r.disasterTypes ?? null,
      r.notAllowedDisasterTypes ?? null,
      r.appliesTo ?? null,
    ]);
  if (new Set(resolved.map((r) => scopeKey(r.record))).size > 1) {
    return petUnknown();
  }
  const m = resolved[0].record;
  // Copy source/scope: sharing them would let caller mutation
  // rewrite the overlay record (and later lookups) in place.
  return {
    status: resolved[0].status,
    source: { ...m.source },
    note: m.note,
    ...(m.disasterTypes ? { disasterTypes: [...m.disasterTypes] } : {}),
    ...(m.notAllowedDisasterTypes
      ? { notAllowedDisasterTypes: [...m.notAllowedDisasterTypes] }
      : {}),
    ...(m.appliesTo ? { appliesTo: m.appliesTo } : {}),
  };
}
